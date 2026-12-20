// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// Rolling full-precision Chebyshev polynomial rows ($PPE) for instant SDN-AP hot start (#2771, #807, #2731):
//   - indexPpeRows / composePpeIntoOcm: matches published $PPE records to the reader's AP $OCM records by their
//     32-byte canonical numerical digest (sdnap_standard_rows_digest) and builder identity (sdn-ap version + loadable
//     WASM SHA-256), attaching DERIVED_EPHEMERIS and packing each $OCM size-prefixed inside the FlatBuffers builder
//     to preserve 8-byte alignment.
//   - exportPolynomialRows: builds full-precision (sdnap_set_full_precision(1)) $PPE polynomial rows for a catalog
//     window and exports one self-describing size-prefixed $PPE per AP object.
import * as flatbuffers from "flatbuffers";
import { CATT } from "spacedatastandards.org/lib/js/CAT/CAT.js";
import { OCM } from "spacedatastandards.org/lib/js/OCM/OCM.js";
import { meanElementSource } from "spacedatastandards.org/lib/js/OCM/meanElementSource.js";
import { PPE } from "spacedatastandards.org/lib/js/PPE/PPE.js";
import { concat, frameChunks, isoOf, sizePrefix, sizePrefixed } from "./frames.mjs";
import { check, sendPort } from "./invoke.mjs";
import { CALLS, MODULES } from "./modules.mjs";
import { POOL_THREADS } from "./positions.mjs";

export const WINDOW_MS = 48 * 60_000;
const AHEAD_LIMIT_S = 48 * 60;
const EXPORT_INITIAL_CAP = 32_768;

const hexOf = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const hexToBytes = (hex) => Uint8Array.from(hex.match(/../g), (b) => Number.parseInt(b, 16));
const orderText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const julian = (ms) => {
  if (!Number.isFinite(ms)) throw new Error("time must be milliseconds since 1970 (UTC)");
  const day = Math.floor(ms / 86_400_000);
  return [2440587.5 + day, (ms - day * 86_400_000) / 86_400_000];
};

const parseEpochMs = (text) => {
  if (!text) return NaN;
  return Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(text) ? text : `${text}Z`);
};

/// Synchronized 48-minute turn boundaries aligned to a catalog's issue epoch.
export function nextSynchronizedTurn(epochMs, nowMs = Date.now(), stepMs = WINDOW_MS) {
  if (!Number.isFinite(epochMs) || !Number.isFinite(nowMs) || !(stepMs > 0)) {
    throw new Error("epochMs, nowMs and stepMs must be finite positive numbers");
  }
  const index = Math.floor((nowMs - epochMs) / stepMs);
  const currentTurnMs = epochMs + index * stepMs;
  return { index, currentTurnMs, nextTurnMs: currentTurnMs + stepMs, stepMs };
}

function ppeCoverageEndSeconds(ppe) {
  let end = -Infinity;
  for (let i = 0; i < ppe.positionRecordsLength(); i += 1) {
    const rec = ppe.POSITION_RECORDS(i);
    const stop = rec.EPOCH_MID_SECONDS() + rec.EPOCH_HALF_SPAN();
    if (Number.isFinite(stop) && stop > end) end = stop;
  }
  for (let i = 0; i < ppe.unservedMidSecondsLength(); i += 1) {
    const stop = ppe.UNSERVED_MID_SECONDS(i) + ppe.UNSERVED_HALF_SPAN(i);
    if (Number.isFinite(stop) && stop > end) end = stop;
  }
  return end;
}

/// Indexes a size-prefixed $PPE stream by 32-byte BUILD.RECORD_DIGEST hex, filtering to rows built by the exact
/// SDN-AP module version and loadable-module SHA-256 digest.
export function indexPpeRows(ppeStream, { moduleHash = MODULES.ap.canonical, moduleVersion = MODULES.ap.version } = {}) {
  const byDigest = new Map();
  const bestEnd = new Map();
  let offered = 0, accepted = 0, rejected = 0;
  if (!ppeStream?.length) return { byDigest, offered, accepted, rejected };
  for (const bytes of sizePrefixed(ppeStream)) {
    offered += 1;
    const bb = new flatbuffers.ByteBuffer(bytes);
    if (!PPE.bufferHasIdentifier(bb)) { rejected += 1; continue; }
    const ppe = PPE.getRootAsPPE(bb);
    const build = ppe.BUILD();
    const builderDigest = build?.builderDigestArray();
    const recordDigest = build?.recordDigestArray();
    if (!build || build.BUILDER_NAME() !== "sdn-ap" || build.BUILDER_VERSION() !== moduleVersion ||
        builderDigest?.length !== 32 || hexOf(builderDigest) !== moduleHash || recordDigest?.length !== 32) {
      rejected += 1;
      continue;
    }
    const key = hexOf(recordDigest);
    const end = ppeCoverageEndSeconds(ppe);
    const prev = bestEnd.get(key);
    if (prev === undefined || end >= prev) {
      byDigest.set(key, bytes);
      bestEnd.set(key, end);
    }
    accepted += 1;
  }
  return { byDigest, offered, accepted, rejected };
}

/// Composes matching $PPE rows into AP $OCM records in `ocmStream`, leaving non-AP and unmatched records untouched.
/// Each composed $OCM is packed size-prefixed inside the FlatBuffers builder so 8-byte alignment is preserved.
export function composePpeIntoOcm({ ocm, ppe, host, moduleHash = MODULES.ap.canonical, moduleVersion = MODULES.ap.version }) {
  const started = performance.now();
  const { byDigest, offered, accepted, rejected } = indexPpeRows(ppe, { moduleHash, moduleVersion });
  const x = host?.instance?.exports;
  if (!ocm?.length || !byDigest.size || typeof x?.sdnap_standard_rows_digest !== "function") {
    return { ocm, offered, accepted, rejected, matched: 0, composed: 0, composeMs: performance.now() - started };
  }
  const view = new DataView(ocm.buffer, ocm.byteOffset, ocm.byteLength);
  let cap = 65_536;
  let inPtr = x.sdnap_alloc(cap);
  const digestPtr = x.sdnap_alloc(32);
  if (!inPtr || !digestPtr) {
    if (inPtr) x.sdnap_free(inPtr);
    if (digestPtr) x.sdnap_free(digestPtr);
    throw new Error("SDN-AP rows compose: out of memory");
  }
  const parts = [];
  let matched = 0, composed = 0;
  try {
    let at = 0;
    while (at + 4 <= ocm.length) {
      const size = view.getUint32(at, true);
      if (size === 0) { at += 4; continue; }
      const end = at + 4 + size;
      if (end > ocm.length) throw new Error("truncated size-prefixed OCM stream");
      const framed = ocm.subarray(at, end);
      at = end;
      const record = OCM.getSizePrefixedRootAsOCM(new flatbuffers.ByteBuffer(framed));
      if (record.MEAN_ELEMENTS()?.MEAN_ELEMENT_THEORY() !== meanElementSource.AP) {
        parts.push(framed);
        continue;
      }
      if (framed.length > cap) {
        x.sdnap_free(inPtr);
        cap = Math.max(framed.length, cap * 2);
        inPtr = x.sdnap_alloc(cap);
        if (!inPtr) throw new Error("SDN-AP rows compose: out of memory");
      }
      new Uint8Array(host.memory.buffer, inPtr, framed.length).set(framed);
      const rc = x.sdnap_standard_rows_digest(inPtr, framed.length, digestPtr);
      if (rc !== 0) {
        parts.push(framed);
        continue;
      }
      const key = hexOf(new Uint8Array(host.memory.buffer, digestPtr, 32));
      const ppeBytes = byDigest.get(key);
      if (!ppeBytes) {
        parts.push(framed);
        continue;
      }
      matched += 1;
      const unpacked = record.unpack();
      unpacked.DERIVED_EPHEMERIS = PPE.getRootAsPPE(new flatbuffers.ByteBuffer(ppeBytes)).unpack();
      const b = new flatbuffers.Builder(framed.length + ppeBytes.length + 512);
      b.finish(unpacked.pack(b), "$OCM", true);
      parts.push(b.asUint8Array().slice());
      composed += 1;
    }
  } finally {
    if (inPtr) x.sdnap_free(inPtr);
    if (digestPtr) x.sdnap_free(digestPtr);
  }
  return {
    ocm: composed > 0 ? concat(parts) : ocm,
    offered,
    accepted,
    rejected,
    matched,
    composed,
    composeMs: performance.now() - started,
  };
}

/// Builds and exports full-precision Chebyshev $PPE records for every AP $OCM object in `ocm` at `time` (+ `aheadSeconds`,
/// up to 2880 s = 2 windows across a 48-minute turn). Each exported $PPE carries OBJECT metadata, START_TIME/STOP_TIME,
/// and the module's BUILD binding (name, version, loadable-module SHA-256, record digest, environment digest).
export async function exportPolynomialRows({
  ocm,
  host,
  moduleHash = MODULES.ap.canonical,
  moduleVersion = MODULES.ap.version,
  time = Date.now(),
  aheadSeconds = AHEAD_LIMIT_S,
  configuration = null,
  threads = 0,
}) {
  if (!(aheadSeconds >= 0 && aheadSeconds <= AHEAD_LIMIT_S)) {
    throw new Error("aheadSeconds must be 0 to 2880");
  }
  const x = host?.instance?.exports;
  if (typeof x?.sdnap_standard_rows_export !== "function") {
    throw new Error("SDN-AP host does not expose sdnap_standard_rows_export");
  }
  const apBySeries = new Map();
  for (const bare of sizePrefixed(ocm)) {
    const rec = OCM.getRootAsOCM(new flatbuffers.ByteBuffer(bare));
    if (rec.MEAN_ELEMENTS()?.MEAN_ELEMENT_THEORY() !== meanElementSource.AP) continue;
    const meta = rec.METADATA();
    const noradId = meta?.NORAD_CAT_ID() ?? 0;
    const objectId = meta?.INTERNATIONAL_DESIGNATOR() ?? "";
    const name = meta?.OBJECT_NAME() ?? "";
    const originator = rec.HEADER()?.ORIGINATOR() ?? "";
    const epoch = rec.MEAN_ELEMENTS()?.EPOCH() ?? "";
    const seriesKey = `${noradId}\0${objectId}\0${originator}`;
    const prev = apBySeries.get(seriesKey);
    if (!prev || epoch > prev.epoch) {
      apBySeries.set(seriesKey, { noradId, objectId, name, originator, epoch, bare, framed: sizePrefix([bare]) });
    }
  }
  const sorted = [...apBySeries.values()].sort(
    (a, b) => a.noradId - b.noradId || orderText(a.objectId, b.objectId) || orderText(a.originator, b.originator),
  );
  if (!sorted.length) {
    return {
      ppe: new Uint8Array(0),
      records: [],
      apCount: 0,
      exported: 0,
      skipped: 0,
      windowStartMs: time,
      windowStopMs: time + aheadSeconds * 1000,
      buildMs: 0,
      exportMs: 0,
      totalBytes: 0,
      bytesPerObject: 0,
    };
  }

  // Full precision is mandatory for published polynomial rows (#2731).
  x.sdnap_set_full_precision(1);
  const digest = hexToBytes(moduleHash);
  const scratch = x.sdnap_alloc(256);
  if (!scratch) throw new Error("SDN-AP rows export: out of memory");
  let srcCap = 65_536;
  let srcPtr = x.sdnap_alloc(srcCap);
  let outCap = EXPORT_INITIAL_CAP;
  let outPtr = x.sdnap_alloc(outCap);
  if (!srcPtr || !outPtr) {
    x.sdnap_free(scratch);
    if (srcPtr) x.sdnap_free(srcPtr);
    if (outPtr) x.sdnap_free(outPtr);
    throw new Error("SDN-AP rows export: out of memory");
  }
  try {
    const cfgLen = configuration?.length ?? 0;
    const cfgPtr = cfgLen ? x.sdnap_alloc(cfgLen) : 0;
    if (cfgLen && !cfgPtr) throw new Error("SDN-AP rows export: out of memory");
    new Uint8Array(host.memory.buffer, scratch, 32).set(digest);
    if (cfgLen) new Uint8Array(host.memory.buffer, cfgPtr, cfgLen).set(configuration);
    const bindRc = x.sdnap_standard_rows_bind(scratch, cfgPtr, cfgLen, 0);
    if (cfgPtr) x.sdnap_free(cfgPtr);
    if (bindRc !== 0) throw new Error(`SDN-AP sdnap_standard_rows_bind: code ${bindRc}`);

    const apStream = concat(sorted.map((item) => item.framed));
    const call = CALLS.ap.loadEpochs;
    const inputs = [
      ...(configuration ? [sendPort(call, "configuration", configuration)] : []),
      ...[...frameChunks(apStream)].map((payload) => sendPort(call, "ocm", payload)),
    ];
    check(await host.invoke({ methodId: call.methodId, inputs }), "SDN-AP load_epochs");

    const loadedCount = x.sdnap_epochs_count();
    if (loadedCount !== sorted.length) {
      throw new Error(`SDN-AP rows export: loaded ${loadedCount} AP objects, expected ${sorted.length}`);
    }
    const recommended = x.sdnap_frames_recommended_budget(0);
    const openRc = x.sdnap_frames_open(recommended > 0 ? 2 * recommended : 0, 0);
    if (openRc !== 0) throw new Error(`SDN-AP sdnap_frames_open: code ${openRc}`);

    const activeThreads = threads > 0 && typeof x.sdnap_threads === "function"
      ? Math.max(0, x.sdnap_threads(Math.min(threads, POOL_THREADS)))
      : 0;
    const batchRows = activeThreads ? Math.min(128, 4 * (activeThreads + 1)) : 8;
    const at = julian(time);
    const buildStart = performance.now();
    let pending = 0, stalled = false;
    do {
      const rc = x.sdnap_frames_refill(at[0], at[1], aheadSeconds, batchRows, 0, 0, scratch);
      if (rc !== 0) throw new Error(`SDN-AP sdnap_frames_refill: code ${rc}`);
      const r = new Int32Array(host.memory.buffer, scratch, 7);
      pending = r[0] + r[1];
      stalled = r[4] > 0;
    } while (pending && !stalled);
    const buildMs = performance.now() - buildStart;

    const exportStart = performance.now();
    const exportedFrames = [];
    let skipped = 0;
    for (let i = 0; i < sorted.length; i += 1) {
      const item = sorted[i];
      if (item.framed.length > srcCap) {
        x.sdnap_free(srcPtr);
        srcCap = Math.max(item.framed.length, srcCap * 2);
        srcPtr = x.sdnap_alloc(srcCap);
        if (!srcPtr) throw new Error("SDN-AP rows export: out of memory");
      }
      new Uint8Array(host.memory.buffer, srcPtr, item.framed.length).set(item.framed);
      let n = x.sdnap_standard_rows_export(i, srcPtr, item.framed.length, outPtr, outCap);
      if (n < -4) {
        const needed = -n;
        x.sdnap_free(outPtr);
        outCap = Math.max(needed, outCap * 2);
        outPtr = x.sdnap_alloc(outCap);
        if (!outPtr) throw new Error("SDN-AP rows export: out of memory");
        n = x.sdnap_standard_rows_export(i, srcPtr, item.framed.length, outPtr, outCap);
      }
      if (n === 0) { skipped += 1; continue; }
      if (n < 0) throw new Error(`SDN-AP sdnap_standard_rows_export(${i}, NORAD ${item.noradId}): code ${n}`);
      const rawPpe = new Uint8Array(host.memory.buffer, outPtr, n).slice();
      const unpacked = PPE.getSizePrefixedRootAsPPE(new flatbuffers.ByteBuffer(rawPpe)).unpack();
      const build = unpacked.BUILD;
      if (!build || build.BUILDER_NAME !== "sdn-ap" || build.BUILDER_VERSION !== moduleVersion ||
          hexOf(Uint8Array.from(build.BUILDER_DIGEST)) !== moduleHash || build.RECORD_DIGEST.length !== 32) {
        throw new Error(`SDN-AP rows export: exported $PPE for NORAD ${item.noradId} failed build binding check`);
      }
      const refMs = parseEpochMs(unpacked.REFERENCE_EPOCH);
      let minSec = Infinity, maxSec = -Infinity;
      for (const seg of unpacked.POSITION_RECORDS) {
        minSec = Math.min(minSec, seg.EPOCH_MID_SECONDS - seg.EPOCH_HALF_SPAN);
        maxSec = Math.max(maxSec, seg.EPOCH_MID_SECONDS + seg.EPOCH_HALF_SPAN);
      }
      for (let k = 0; k < unpacked.UNSERVED_MID_SECONDS.length; k += 1) {
        minSec = Math.min(minSec, unpacked.UNSERVED_MID_SECONDS[k] - unpacked.UNSERVED_HALF_SPAN[k]);
        maxSec = Math.max(maxSec, unpacked.UNSERVED_MID_SECONDS[k] + unpacked.UNSERVED_HALF_SPAN[k]);
      }
      unpacked.OBJECT = Object.assign(new CATT(), {
        NORAD_CAT_ID: item.noradId,
        OBJECT_NAME: item.name || null,
        OBJECT_ID: item.objectId || null,
      });
      if (Number.isFinite(refMs) && Number.isFinite(minSec) && Number.isFinite(maxSec)) {
        unpacked.START_TIME = isoOf(Math.round(refMs + minSec * 1000));
        unpacked.STOP_TIME = isoOf(Math.round(refMs + maxSec * 1000));
      }
      unpacked.EPHEMERIS_SOURCE = "sdn-ap";
      const b = new flatbuffers.Builder(rawPpe.length + 512);
      b.finish(unpacked.pack(b), "$PPE", true);
      exportedFrames.push(b.asUint8Array().slice());
    }
    const exportMs = performance.now() - exportStart;
    const ppe = concat(exportedFrames);
    return {
      ppe,
      records: exportedFrames,
      apCount: sorted.length,
      exported: exportedFrames.length,
      skipped,
      threads: activeThreads,
      windowStartMs: time,
      windowStopMs: time + aheadSeconds * 1000,
      buildMs,
      exportMs,
      totalBytes: ppe.length,
      bytesPerObject: exportedFrames.length ? Math.round(ppe.length / exportedFrames.length) : 0,
    };
  } finally {
    x.sdnap_free(scratch);
    if (srcPtr) x.sdnap_free(srcPtr);
    if (outPtr) x.sdnap_free(outPtr);
  }
}
