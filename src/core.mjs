// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// The harness core: syncs element sets into a rolling cache, loads them into the propagator's epoch store and
// propagates. It moves bytes and schedules work. Which sets are kept, their expiry and de-duplication run in the
// element-sync module; per-series selection, the handover blend and propagation run in the SDN-AP module
// (load_epochs, propagate_epochs). FFM, the third propagator, flies a state you give it (ffm.mjs, loaded on first use).
// Runtime entries (node.mjs, browser.mjs) supply the module hosts, the cache and the transport.
//
// Two catalog lanes (one record type per theory lane): SGP4 sets travel as the $OMM received, SGP4XP and AP sets as $OCM. The
// element-sync module keeps both; the $OMM lane enters flight through SDN-AP's ingest_omm, and every flight call
// (load_epochs, propagate_epochs) carries $OCM frames and at most one $PCF. The $OCM ingested from a foreign $OMM is derived
// at each load, never cached.
import * as flatbuffers from "flatbuffers";
import { OEM } from "spacedatastandards.org/lib/js/OEM/OEM.js";
import { OCM } from "spacedatastandards.org/lib/js/OCM/OCM.js";
import { OMM } from "spacedatastandards.org/lib/js/OMM/OMM.js";
import { PCF } from "spacedatastandards.org/lib/js/PCF/PCF.js";
import { PCFOutputT } from "spacedatastandards.org/lib/js/PCF/PCFOutput.js";
import { pcfOutputFrame } from "spacedatastandards.org/lib/js/PCF/pcfOutputFrame.js";
import { qrpStatus } from "spacedatastandards.org/lib/js/QRP/qrpStatus.js";
import { buildConfiguration, readConfiguration } from "./config.mjs";
import { DAY_MS, concat, frameChunks, isoOf, readQrp, sizePrefix, sizePrefixed, windowRequest } from "./frames.mjs";
import { gatewayTransport } from "./gateway.mjs";
import { check, received, sameBytes, sendPort } from "./invoke.mjs";
import { CALLS, MODULES } from "./modules.mjs";
import { POOL_THREADS, createPositions } from "./positions.mjs";
import { noticeStandard } from "./publication.mjs";
import { composePpeIntoOcm } from "./rows.mjs";

const MAX_NOTICES = 16;
const LANES = Object.freeze(["OMM", "OCM"]);
const identifierAt = (bytes, at) => (bytes.length >= at + 4 ? String.fromCharCode(...bytes.subarray(at, at + 4)) : "");
/// A port's payloads as one size-prefixed stream: a payload is one plain record (its identifier at byte 4) or a stream.
const stream = (payloads, id) => concat(payloads.map((p) => (identifierAt(p, 4) === id ? sizePrefix([p]) : p)));

/// The element-sync module holds its whole input and both copies of its output (the window, and the sets to store) in one
/// 32-bit memory of at most 2 GiB, about ten times the bytes it is given: one call cannot merge a full catalog of a few
/// hundred MB, and a cached window beside a pulled one doubles that. Its key starts with NORAD_CAT_ID, and with no cap it
/// keeps, de-duplicates and expires each object's sets on their own; so a larger window merges in consecutive NORAD_CAT_ID
/// ranges of at most MERGE_BYTES of input, and the outputs joined in range order are those of one call. A capped window
/// (limit > 0) ranks sets across objects and merges in one call.
export const MERGE_BYTES = 32 * 1024 * 1024;
/// The host packs a module call into a buffer that cannot pass 1 GiB, and SDN-AP has at most 2 GiB of memory for a call's bytes and
/// its store. Several days of the full catalog are more than that, so the window enters in calls of at most LOAD_BYTES (the
/// module's load in parts: the same store, SPEC 14.1.1) and flies in calls of at most FLIGHT_BYTES.
export const LOAD_BYTES = 16 * 1024 * 1024;
export const FLIGHT_BYTES = 512 * 1024 * 1024;
const MERGE_PORTS = Object.freeze([["cached", "OMM"], ["cached_ocm", "OCM"], ["pulled", "OMM"], ["pulled_ocm", "OCM"]]);
// The catalog number the merge sorts by first (an $OCM's METADATA; 0 without one, as the module reads it). It only schedules
// the calls: a record the module finds malformed is dropped by the module in whichever range it lands.
const noradOf = {
  OMM: (record) => OMM.getRootAsOMM(new flatbuffers.ByteBuffer(record)).NORAD_CAT_ID(),
  OCM: (record) => OCM.getRootAsOCM(new flatbuffers.ByteBuffer(record)).METADATA()?.NORAD_CAT_ID() ?? 0,
};

/// The merge's input ports cut into consecutive NORAD_CAT_ID ranges of at most `budget` bytes (one object's sets are never
/// split, so one object alone may exceed it), or null when the input fits one call or a port holds anything but a
/// size-prefixed stream of its lane's records: one call then answers it, a refusal included, as before.
export function mergeRanges(ports, budget = MERGE_BYTES) {
  const total = MERGE_PORTS.reduce((n, [port]) => n + (ports[port]?.length ?? 0), 0);
  if (total <= budget) return null;
  const records = {};
  const bytesOf = new Map();
  try {
    for (const [port, code] of MERGE_PORTS) {
      const bytes = ports[port];
      if (!bytes) continue;
      if (bytes.length < 8 || identifierAt(bytes, 4) === `$${code}`) return null;   // empty, or one record and not a stream
      const list = (records[port] = []);
      for (const record of sizePrefixed(bytes)) {
        if (identifierAt(record, 4) !== `$${code}`) return null;
        const norad = noradOf[code](record);
        list.push([norad, record]);
        bytesOf.set(norad, (bytesOf.get(norad) ?? 0) + 4 + record.length);
      }
    }
  } catch { return null; }
  const starts = [];   // the first NORAD_CAT_ID of each range after the first
  let size = 0;
  for (const norad of [...bytesOf.keys()].sort((a, b) => a - b)) {
    if (size > 0 && size + bytesOf.get(norad) > budget) { starts.push(norad); size = 0; }
    size += bytesOf.get(norad);
  }
  if (!starts.length) return null;
  const rangeOf = (norad) => {
    let lo = 0, hi = starts.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (starts[mid] <= norad) lo = mid + 1; else hi = mid; }
    return lo;
  };
  const ranges = Array.from({ length: starts.length + 1 }, () => ({}));
  for (const [port, list] of Object.entries(records)) {
    const parts = ranges.map(() => []);
    for (const [norad, record] of list) parts[rangeOf(norad)].push(record);
    parts.forEach((part, i) => { if (part.length) ranges[i][port] = sizePrefix(part); });
  }
  return ranges;
}

/// The $OCM stream of each propagate_epochs call: the whole window, or consecutive NORAD_CAT_ID ranges of about equal size. The
/// module answers in NORAD_CAT_ID order and flies each object from its own sets, so the answers joined in range order are those
/// of one call. CACHE_DAYS counts back from the newest set of a call, here of the range.
function flightRanges(ocm, budget) {
  const calls = Math.ceil(ocm.length / budget);
  return (calls > 1 && mergeRanges({ cached_ocm: ocm }, Math.ceil(1.02 * ocm.length / calls))?.map((r) => r.cached_ocm)) || [ocm];
}

/// One lane's summary over the range calls: the counts summed, the flags joined, and the counts in its message summed in the
/// module's own words.
function joinSummaries(list) {
  if (list.length === 1) return list[0];
  const sum = (key) => list.reduce((n, q) => n + q[key], typeof list[0][key] === "bigint" ? 0n : 0);
  const counts = new Map();
  for (const q of list) for (const [, key, value] of String(q.MESSAGE ?? "").matchAll(/([a-z-]+)=(\d+)/g)) counts.set(key, (counts.get(key) ?? 0) + Number(value));
  return Object.assign(list[0], {
    RECORD_COUNT: sum("RECORD_COUNT"), TOTAL_COUNT: sum("TOTAL_COUNT"), SCANNED: sum("SCANNED"), STORED: sum("STORED"),
    PARTIAL: list.some((q) => q.PARTIAL), TRUNCATED: list.some((q) => q.TRUNCATED),
    STATUS: list.some((q) => q.STATUS === qrpStatus.Partial) ? qrpStatus.Partial : list[0].STATUS,
    MESSAGE: [...counts].map(([key, value]) => `${key}=${value}`).join(" "),
  });
}

/// One transport for the catalog lanes (`omm`, `ocm`) and the optional rolling polynomial-row lane (`ppe`).
/// `omm` and `ocm` share one daily catalog generation; a failure on either invalidates the pull. `ppe` rolls on each
/// 48-minute window turn and accelerates hot start: when absent or unavailable, catalog sync still succeeds and falls back
/// cleanly to local prepare().
export function catalogLanes({ omm, ocm, ppe } = {}) {
  return {
    kind: "lanes",
    async pull(context) {
      const coreLanes = [["omm", omm], ["ocm", ocm]].filter(([, t]) => t);
      const [coreResults, ppeResult] = await Promise.all([
        Promise.allSettled(coreLanes.map(([, t]) => t.pull(context))),
        ppe ? ppe.pull(context).then((value) => ({ status: "fulfilled", value }), (reason) => ({ status: "rejected", reason })) : Promise.resolve({ status: "fulfilled", value: null }),
      ]);
      const failure = coreResults.find((r) => r.status === "rejected");
      if (failure) throw failure.reason;
      const got = Object.fromEntries(coreLanes.map(([lane], i) => [lane, coreResults[i].value]));
      const ppeGot = ppeResult.status === "fulfilled" ? ppeResult.value : null;
      const ppeError = ppeResult.status === "rejected" ? String(ppeResult.reason?.message ?? ppeResult.reason) : null;
      if (!got.omm && !got.ocm) return null;
      if (coreLanes.some(([lane]) => got[lane] && !got[lane].notice)) throw new Error("missing catalog lane notice");
      if (got.omm && got.ocm && (got.omm.peerId !== got.ocm.peerId || got.omm.issued !== got.ocm.issued))
        throw new Error("inconsistent catalog publisher or generation");
      const peerId = got.omm?.peerId ?? got.ocm?.peerId ?? null;
      let validPpe = null;
      if (ppeGot && ppeGot.notice && (!peerId || ppeGot.peerId === peerId)) validPpe = ppeGot;
      const unavailable = coreLanes.filter(([lane]) => !got[lane]).map(([lane]) => lane);
      const notices = [];
      for (const n of [got.omm?.notice, got.ocm?.notice]) if (n && !notices.some((k) => sameBytes(k, n))) notices.push(n);
      // a gateway transport names its records `omm` whatever its standard; a lane transport may name them by lane
      const records = (lane) => got[lane]?.[lane] ?? got[lane]?.omm ?? null;
      return {
        omm: records("omm"),
        ocm: records("ocm"),
        ppe: validPpe?.ppe ?? null,
        notices,
        ppeNotice: validPpe?.notice ?? null,
        ppeIssued: validPpe?.issued ?? null,
        ppeError: ppeError ?? (ppeGot && !validPpe ? "inconsistent polynomial-row publisher" : null),
        peerId,
        issued: got.omm?.issued ?? got.ocm?.issued,
        unavailable,
        seed: got.omm?.seed,
      };
    },
  };
}

/// ingest_omm on `host` (an SDN-AP harness): a size-prefixed $OMM stream in, the size-prefixed $OCM stream of the same sets out.
/// The module reads one record a frame, so each record goes as its own frame, at most the port's 65535 frames and `loadBytes` a call.
export const INGEST_FRAMES = 65535;
export async function ingestOmm(host, omm, loadBytes = LOAD_BYTES) {
  const call = CALLS.ap.ingestOmm, parts = [];
  for (const bytes of frameChunks(omm, loadBytes)) {
    const records = [...sizePrefixed(bytes)];
    for (let at = 0; at < records.length; at += INGEST_FRAMES) {
      const inputs = records.slice(at, at + INGEST_FRAMES).map((r) => sendPort(call, "omm", r));
      parts.push(stream(received(check(await host.invoke({ methodId: call.methodId, inputs }), "SDN-AP ingest_omm"), call, "ocm"), "$OCM"));
    }
  }
  return concat(parts);
}

/// The default transport of both entries: an SDN gateway read for each catalog lane (`$OMM`, `$OCM`) plus the rolling
/// polynomial-row lane (`$PPE`) when published (GET /api/v1/peers/<peer>/<standard>/latest).
export const laneTransport = (gateways, publisher) => catalogLanes({
  omm: gatewayTransport({ gateways, publisher, standard: "omm" }),
  ocm: gatewayTransport({ gateways, publisher, standard: "ocm" }),
  ppe: gatewayTransport({ gateways, publisher, standard: "ppe" }),
});

/// The $PCF of a propagate_epochs call: `configuration` with OUTPUT naming the times, START_TIME to STOP_TIME (UTC) at
/// STEP_SECONDS in FRAME; its other tables as given.
export function withOutputTimes(configuration, { startMs, stopMs, stepSeconds, frame }) {
  const c = PCF.getRootAsPCF(new flatbuffers.ByteBuffer(configuration)).unpack();
  const output = c.OUTPUT ?? new PCFOutputT();
  if (!(frame in pcfOutputFrame)) throw new Error(`unknown frame ${frame}`);
  Object.assign(output, { FRAME: pcfOutputFrame[frame], STEP_SECONDS: stepSeconds, EPOCHS: [], START_TIME: isoOf(startMs), STOP_TIME: isoOf(stopMs) });
  c.OUTPUT = output;
  const b = new flatbuffers.Builder(512);
  PCF.finishPCFBuffer(b, c.pack(b));
  return b.asUint8Array();
}

/// SPEC 20 emits one OEM per series, including empty OEMs with a bounded
/// status note for refused series. Consume that single response in order.
/// The module owns history grouping, theory selection and the state budget.
function catalogResult(result) {
  const what = "SDN-AP propagate_epochs";
  const { statusCode, errorCode, errorMessage } = result;
  const rejected = statusCode === 3 && /^(propagation-failed$|weather-rows-short:|decayed:|lunar-domain:)/.test(errorCode);
  if (!rejected) check(result, what);
  const outputs = received(result, CALLS.ap.propagateEpochs, "ephemeris");
  if (!rejected) return { ephemerides: outputs, refusals: [], firstError: null };

  const ephemerides = [], refusals = [];
  for (const [seriesIndex, bytes] of outputs.entries()) {
    const oem = OEM.getRootAsOEM(new flatbuffers.ByteBuffer(bytes));
    const block = oem.EPHEMERIS_DATA_BLOCK(0);
    if (block.ephemerisDataLinesLength()) {
      ephemerides.push(bytes);
      continue;
    }
    const comment = block.COMMENT();
    const note = /status=refused; refused=([1-9]\d*); request-status=(.+)/.exec(comment);
    // A shared resource or frame failure can follow the first series error.
    // Reject such a call even if the module's first error was object-specific.
    if (!note || /out-of-memory|frame-refused/.test(note[2])) check(result, what);
    const object = block.OBJECT();
    refusals.push({
      seriesIndex, norad: object?.NORAD_CAT_ID() ?? 0, objectId: object?.OBJECT_ID() ?? null,
      originator: oem.ORIGINATOR(), rejectedEpochs: Number(note[1]), comment, ephemeris: bytes,
    });
  }
  // Never convert a failed call without a series refusal into an empty success.
  if (!refusals.length) check(result, what);
  return { ephemerides, refusals, firstError: { statusCode, errorCode, errorMessage } };
}

/// The range calls' catalog results as one, in range order.
function joinCatalogResults(results) {
  const joined = { ephemerides: [], refusals: [], firstError: null };
  for (const { ephemerides, refusals, firstError } of results.map(catalogResult)) {
    const before = joined.ephemerides.length + joined.refusals.length;
    for (const bytes of ephemerides) joined.ephemerides.push(bytes);
    for (const refusal of refusals) joined.refusals.push({ ...refusal, seriesIndex: before + refusal.seriesIndex });
    joined.firstError ??= firstError;
  }
  return joined;
}

/// options: hosts { sync, ap } (module harnesses), cache, transport (or null: cache only), configuration (a $PCF; its
/// EPOCH_STORE table sets the cache days, the selection and the blend, its THEORY and OUTPUT the propagation; default:
/// buildConfiguration()), limit (cap on kept sets, 0 = none), mergeBytes (input bytes per element-sync call; MERGE_BYTES), loadBytes and
/// flightBytes (bytes of sets per SDN-AP call: LOAD_BYTES, FLIGHT_BYTES), intervalMs (30 min), horizonHours (24: how far past the
/// start propagate() samples), now, environment (FFM's kernel, earthOrientation and spaceWeather; see ffm.mjs). hosts.ffm is a
/// function that opens FFM's module host when propagateFfm first needs it. threads (0): SDN-AP's own thread pool for prepare(),
/// started at its first call; the results are the same bytes at any count. hosts.flight opens another SDN-AP host, with a
/// pool of the same size, for propagate() once the pool runs or the window takes more than one call (without it, propagate()
/// runs on hosts.ap).
export function createSdnApCore({ hosts, cache, transport, configuration = buildConfiguration(), limit = 0, mergeBytes = MERGE_BYTES, loadBytes = LOAD_BYTES, flightBytes = FLIGHT_BYTES, intervalMs = 30 * 60_000, horizonHours = 24, now = Date.now, environment = {}, threads = 0 }) {
  const settings = readConfiguration(configuration);
  const cacheDays = settings.cacheDays;
  if (!(cacheDays > 0)) throw new Error("EPOCH_STORE.CACHE_DAYS must be positive");
  // load_epochs sends no $PCF when the settings are the defaults
  const loadConfiguration = sameBytes(configuration, buildConfiguration()) ? null : configuration;
  let held = { omm: null, ocm: null, ppe: null, notices: [] };
  // SDN-AP's own pool (sdnap_threads, at most POOL_THREADS): started once, while the module is idle, by the first prepare(). A
  // host that runs the module outside this process keeps its own threads. The pool cannot be stopped and every later call of
  // that instance uses it. A propagate() of a whole catalog holds up to 1.3 GiB of the module's memory on 16 threads (SDN-AP
  // 0.7.25 measured all 32,951 published AP objects at 1,321 MiB), and an instance has 2 GiB, which the frame store already
  // shares: propagate() then runs on a second instance with a pool of its own, started when that instance opens.
  let pooled = null, flightHost = null;
  const startPool = (host) => {
    const start = host.instance?.exports?.sdnap_threads;
    const started = threads > 0 && typeof start === "function" ? start(Math.min(threads, POOL_THREADS)) : 0;
    return started > 0 ? started : 0;
  };
  const pool = () => {
    if (pooled === null) pooled = startPool(hosts.ap);
    return pooled;
  };
  const openFlight = async () => { const host = await hosts.flight(); startPool(host); return host; };
  const fast = createPositions(hosts.ap, MODULES.ap.canonical, { pool }); // null where the host runs the module outside this process
  // a host that runs the module outside this process starts it anew for every call: it takes few, large ones
  const partBytes = fast ? loadBytes : flightBytes;
  let flight = null;   // the $OCM stream the epoch store holds: the $OMM lane ingested, then the $OCM lane
  let loadedFrom = null;
  let lastRows = null;
  let seedBatch = null;
  let timer = null;
  let last = null;
  let running = null;
  let ffm = null;

  // a stream reaches a port as frames of whole records (the port takes at most 4 MiB a frame)
  const frames = (call, port, bytes) => (bytes ? [...frameChunks(bytes)].map((payload) => sendPort(call, port, payload)) : []);

  /// The window as SDN-AP flies it: the $OMM lane through ingest_omm (SPEC 14), then the $OCM lane (composed with published
  /// $PPE polynomial rows when available for instant hot start).
  async function ingest(window) {
    const sgp4Ocm = window.omm ? await ingestOmm(hosts.ap, window.omm, partBytes) : null;
    let apOcm = window.ocm ?? null;
    let rows = { offered: 0, accepted: 0, rejected: 0, matched: 0, composed: 0, composeMs: 0, loadMs: 0 };
    if (apOcm && window.ppe && fast) {
      const composed = composePpeIntoOcm({ ocm: apOcm, ppe: window.ppe, host: hosts.ap });
      apOcm = composed.ocm;
      rows = { ...rows, ...composed };
      delete rows.ocm;
    }
    const flightParts = [];
    if (sgp4Ocm) flightParts.push(sgp4Ocm);
    if (window.ocm) flightParts.push(window.ocm);
    const loadParts = [];
    if (sgp4Ocm) loadParts.push(sgp4Ocm);
    if (apOcm) loadParts.push(apOcm);
    const plain = concat(flightParts);
    const loadOcm = concat(loadParts);
    return { plain: plain.length ? plain : null, loadOcm: loadOcm.length ? loadOcm : null, rows };
  }

  /// Replaces the SDN-AP epoch store with the window under the $PCF (SPEC 14 load_epochs).
  async function loadEpochs(window = held) {
    const key = concat([
      window.omm ?? new Uint8Array(0),
      new Uint8Array([0]),
      window.ocm ?? new Uint8Array(0),
      new Uint8Array([0]),
      window.ppe ?? new Uint8Array(0),
    ]);
    if (loadedFrom && sameBytes(loadedFrom, key)) return;
    const { plain, loadOcm, rows } = await ingest(window);
    if (loadOcm) {
      const { loadEpochs: whole, loadEpochsOpen: open, loadEpochsPart: part, loadEpochsClose: close } = CALLS.ap;
      const run = async (call, inputs) => check(await hosts.ap.invoke({ methodId: call.methodId, inputs }), `SDN-AP ${call.methodId}`);
      const settingsOf = (call) => (loadConfiguration ? [sendPort(call, "configuration", loadConfiguration)] : []);
      fast?.bind(loadConfiguration);
      const loadStart = performance.now();
      const parts = [...frameChunks(loadOcm, partBytes)];
      if (parts.length === 1 || !fast) {
        // without a store kept between calls, a load of its own checks each part
        for (const bytes of parts) await run(whole, [...settingsOf(whole), ...frames(whole, "ocm", bytes)]);
      } else {
        await run(open, settingsOf(open));
        for (const bytes of parts) await run(part, frames(part, "ocm", bytes));
        await run(close, []);
      }
      rows.loadMs = performance.now() - loadStart;
      fast?.release();
    }
    flight = plain;
    loadedFrom = key;
    lastRows = rows;
  }

  /// One element-sync call: the window, the lanes' ports and the notices in; each lane's stream, its summary and expire
  /// frames, and the notices the module accepted out.
  async function mergeOnce(window, ports, notices) {
    const call = CALLS.sync.merge;
    const inputs = [sendPort(call, "window", window)];
    for (const [port] of MERGE_PORTS) if (ports[port]) inputs.push(sendPort(call, port, ports[port]));
    for (const n of notices) inputs.push(sendPort(call, "notice", n));
    const result = check(await hosts.sync.invoke({ methodId: call.methodId, inputs }), "element-sync merge");
    // one summary and one expire frame per lane, $OMM first
    const summaries = received(result, call, "summary").map(readQrp);
    const expires = received(result, call, "expire").map(readQrp);
    for (const [what, list] of [["summary", summaries], ["expire", expires]]) {
      if (list.map((q) => q.SCHEMA_NAME).join() !== LANES.join()) throw new Error(`element-sync merge: ${what} frames ${list.map((q) => q.SCHEMA_NAME).join(", ")}; expected one per lane, ${LANES.join(", ")}`);
    }
    return { omm: stream(received(result, call, "omm"), "$OMM"), ocm: stream(received(result, call, "ocm"), "$OCM"), summaries, expires, accepted: received(result, call, "notice") };
  }

  /// The merge of `ports` under `window`: one call, or one call per NORAD_CAT_ID range (mergeRanges) in range order. The
  /// pulled notices go with every range that holds pulled sets (with the first when none does), as one call sees them.
  async function merge(window, ports, notices) {
    const ranges = limit > 0 ? null : mergeRanges(ports, mergeBytes);
    if (!ranges) return mergeOnce(window, ports, notices);
    const pulledIn = (r) => Boolean(r.pulled || r.pulled_ocm);
    const anyPulled = ranges.some(pulledIn);
    const parts = [];
    // one call at a time: each holds a module memory of its own
    for (const [i, r] of ranges.entries()) parts.push(await mergeOnce(window, r, pulledIn(r) || (!anyPulled && i === 0) ? notices : []));
    const accepted = [];
    for (const part of parts) for (const n of part.accepted) if (!accepted.some((k) => sameBytes(k, n))) accepted.push(n);
    return {
      omm: concat(parts.map((part) => part.omm)), ocm: concat(parts.map((part) => part.ocm)),
      summaries: LANES.map((_, lane) => joinSummaries(parts.map((part) => part.summaries[lane]))),
      expires: parts[0].expires, accepted,
    };
  }

  async function syncOnce() {
    const cached = await cache.read();
    let pulled = null;
    let offline = null;
    if (transport) {
      try {
        const candidate = await transport.pull({ now, cacheDays, cached: cached.notices });
        if (candidate?.unavailable?.some(lane => cached[lane]))
          throw new Error("incomplete replacement of a cached catalog");
        pulled = candidate;
      } catch (error) { offline = error; }
    }
    const nowMs = now();
    const ports = { cached: cached.omm, cached_ocm: cached.ocm, pulled: pulled?.omm, pulled_ocm: pulled?.ocm };
    const catalogNotices = (pulled?.notices ?? []).filter((n) => noticeStandard(n) !== "PPE");
    const { omm, ocm, summaries, expires, accepted } = await merge(windowRequest({ nowMs, cacheDays, limit }), ports, catalogNotices);
    const catalogCachedNotices = cached.notices.filter((n) => noticeStandard(n) !== "PPE");
    const priorPpeNotices = cached.notices.filter((n) => noticeStandard(n) === "PPE");
    const nextCatalogNotices = [...catalogCachedNotices];
    for (const n of accepted) if (!nextCatalogNotices.some((k) => sameBytes(k, n))) nextCatalogNotices.push(n);
    const nextPpe = pulled?.ppe ?? cached.ppe ?? null;
    const nextPpeNotice = pulled?.ppe ? (pulled.ppeNotice ?? null) : (priorPpeNotices.at(-1) ?? null);
    const notices = [
      ...nextCatalogNotices.slice(-(nextPpeNotice ? MAX_NOTICES - 1 : MAX_NOTICES)),
      ...(nextPpeNotice ? [nextPpeNotice] : []),
    ];
    const next = { omm: omm.length ? omm : null, ocm: ocm.length ? ocm : null, ppe: nextPpe?.length ? nextPpe : null, notices };
    const same = (a, b) => (a && b ? sameBytes(a, b) : a === b);
    const changed = !same(cached.omm, next.omm) || !same(cached.ocm, next.ocm) || !same(cached.ppe ?? null, next.ppe) ||
      next.notices.length !== cached.notices.length || next.notices.some((notice, i) => !sameBytes(notice, cached.notices[i]));
    // Never replace a verified cache with a batch the evaluator cannot load.
    await loadEpochs(next);
    if (changed) await cache.write(next);
    held = next;
    const partial = summaries.some((q) => q.PARTIAL);
    // The sync module marks both a cap and a rejection as partial. An accepted
    // notice still identifies a peer pull when the local window is capped.
    const refused = Boolean(offline || (pulled && partial && accepted.length === 0));
    if (pulled && !partial) seedBatch = pulled.seed ?? null;
    const lane = (i) => ({ kept: summaries[i].RECORD_COUNT, added: Number(summaries[i].STORED), partial: Boolean(summaries[i].PARTIAL), expireBeforeMs: Number(expires[i].TO_EPOCH_MS), message: summaries[i].MESSAGE });
    last = {
      source: pulled && !refused ? "peer" : held.omm || held.ocm ? "cache" : "none",
      peer: pulled?.peerId ?? null,
      kept: summaries.reduce((n, q) => n + q.RECORD_COUNT, 0), added: summaries.reduce((n, q) => n + Number(q.STORED), 0), refused,
      partial: Boolean(offline || partial || pulled?.unavailable?.length), issued: pulled?.issued ?? null,
      offline: offline ? String(offline.message ?? offline) : null, at: nowMs,
      lanes: { omm: lane(0), ocm: lane(1) },
      rows: {
        offered: lastRows?.offered ?? 0,
        accepted: lastRows?.accepted ?? 0,
        rejected: lastRows?.rejected ?? 0,
        matched: lastRows?.matched ?? 0,
        composed: lastRows?.composed ?? 0,
        issued: pulled?.ppeIssued ?? null,
        error: pulled?.ppeError ?? null,
      },
    };
    return last;
  }
  // one sync at a time; a call during a sync waits for it
  const sync = () => (running = (running ?? Promise.resolve()).catch(() => {}).then(syncOnce));
  const count = (bytes) => (bytes ? [...sizePrefixed(bytes)].length : 0);

  async function request({ configuration: use = configuration, startMs = now(), horizonHours: hours = horizonHours, stepSeconds, frame } = {}) {
    if (!flight) throw new Error("no element sets yet: call sync() or start() first");
    const output = readConfiguration(use);
    const timed = withOutputTimes(use, { startMs, stopMs: startMs + hours * 3_600_000, stepSeconds: stepSeconds ?? (output.stepSeconds || 600), frame: frame ?? (output.frame === "UNSPECIFIED" ? "TEME" : output.frame) });
    const call = CALLS.ap.propagateEpochs;
    const ranges = flightRanges(flight, flightBytes), results = [];
    const host = (pooled > 0 || ranges.length > 1) && hosts.flight ? await (flightHost ??= openFlight()) : hosts.ap;
    for (const ocm of ranges) results.push(await host.invoke({ methodId: call.methodId, inputs: [sendPort(call, "configuration", timed), ...frames(call, "ocm", ocm)] }));
    return results;
  }

  function positionsReader() {
    if (!fast) throw new Error("positions() needs SDN-AP in this process; use propagate() with the WasmEdge lane");
    if (!flight) throw new Error("no element sets yet: call sync() or start() first");
    return fast;
  }

  return {
    sync,
    /// Starts the automatic sync: one now, then every intervalMs. Resolves with the first result.
    async start() { const first = await sync(); timer = setInterval(() => sync().catch(() => {}), intervalMs); timer.unref?.(); return first; },
    stop() { if (timer) clearInterval(timer); timer = null; },
    status() {
      return {
        ...last,
        cache: cache.kind,
        cacheDays,
        settings,
        sets: count(held.omm) + count(held.ocm),
        epochStoreLoaded: Boolean(flight),
        rows: lastRows ? { ...lastRows, issued: last?.rows?.issued ?? null, error: last?.rows?.error ?? null } : null,
      };
    },
    /// The window as the element-sync module left it: the $OMM lane, the $OCM lane, any cached rolling $PPE lane (size-prefixed
    /// streams, as received), and the signed notices that came with them.
    seed() { return { omm: held.omm, ocm: held.ocm, ppe: held.ppe ?? null, notices: held.notices }; },
    // Re-advertise only the publisher's exact, unexpired signed stream.
    seedPublication() { return seedBatch && seedBatch.issued >= now() - cacheDays * DAY_MS ? seedBatch : null; },
    /// The cached window, loaded without the network (what an offline start serves).
    async restore() { held = await cache.read(); await loadEpochs(); return this.status(); },
    /// Propagates the window with SDN-AP's epoch store (propagate_epochs): one $OEM per series (object, theory, originator),
    /// each state from the set the $PCF's SELECTION picks or, inside a handover, the blend of two. The times are the $PCF's
    /// OUTPUT: START_TIME now to STOP_TIME now + horizonHours at OUTPUT.STEP_SECONDS (600 s when unset) in OUTPUT.FRAME (TEME
    /// when unset); pass startMs, horizonHours, stepSeconds or frame to change them, or another $PCF to run the same window under it.
    async propagate(options) {
      return (await request(options)).flatMap((result) => received(check(result, "SDN-AP propagate_epochs"), CALLS.ap.propagateEpochs, "ephemeris"));
    },
    /// Same call, with the native per-series refusals returned alongside successful ephemerides.
    async propagateCatalog(options) { return joinCatalogResults(await request(options)); },
    /// Builds the polynomials positions() reads at `time` (now) and `aheadSeconds` later (0; at most 2880), yielding every few
    /// milliseconds. Polynomials that came inside the records are used as they are, so a catalog that carries them is ready
    /// at once. Resolves with { done, pending, built, threads }. Pass a signal to stop early.
    async prepare(options) { return positionsReader().prepare(options); },
    /// Every loaded object at one `time` (now) in `frame` ("TEME": km, km/s; "ECEF": m, m/s):
    /// { time, frame, count, noradIds, states, status }. states holds count doubles each of x, y, z, vx, vy, vz, NaN
    /// where status (POSITION_STATUS) is not ready. Meant to be called every frame, after prepare().
    positions(options) { return positionsReader().positions(options); },
    /// The objects positions() answers for, in its order: { noradId, objectId, name, theory, originator }. An object with SGP4,
    /// SGP4-XP and SDN-AP sets is three entries.
    objects() { return positionsReader().objects(flight); },
    /// Propagates one state (an $OPM or $OEM record) with FFM, the full force model, to a grid and returns one $OEM. Forces
    /// come from a $PCF (buildFfmConfiguration, `@spacedatanetwork/sdn-ap/ffm`), the kernel, Earth orientation and space
    /// weather from `environment`; ffm.mjs describes the grid options. FFM works without sync().
    async propagateFfm(options = {}) {
      ffm ??= import("./ffm.mjs").then((m) => m.createFfm({ open: hosts.ffm, environment, horizonHours }));
      return (await ffm).propagate(options);
    },
    async close() {
      this.stop();
      await hosts.sync.destroy?.(); await hosts.ap.destroy?.();
      if (flightHost) await (await flightHost).destroy?.();
      if (ffm) await (await ffm).close();
    },
  };
}
