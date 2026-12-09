// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// Bit-reproducible long-span study runner over archived $OMM, $OCM and $MOR element sets. Runs purely through the
// shipped wasm/sdn-ap.wasm binary (ingest_omm -> load_epochs -> propagate_epochs), emitting $OEM ephemerides
// (with formal covariance matrices when carried by the input sets) and a deterministic SHA-256 provenance manifest.
import fs from "node:fs/promises";
import path from "node:path";
import * as flatbuffers from "flatbuffers";
import { OEM } from "spacedatastandards.org/lib/js/OEM/OEM.js";
import { buildConfiguration, readConfiguration } from "./config.mjs";
import { ingestOmm, withOutputTimes } from "./core.mjs";
import { concat, frameChunks, isoOf, labelMs, sizePrefix, sizePrefixed } from "./frames.mjs";
import { readHistorySlices } from "./history.mjs";
import { check, received, sendPort } from "./invoke.mjs";
import { CALLS, MODULES, moduleUrl, sha256Hex, verified } from "./modules.mjs";
import { openModuleHost } from "./node.mjs";
import {
  compareRecords,
  compareStrings,
  inspectInputRecord,
  listFilesSorted,
  matchesObjectFilter,
  splitRecords,
} from "./records.mjs";

function inspectOem(bytes, sha256) {
  const oem = OEM.getRootAsOEM(new flatbuffers.ByteBuffer(bytes)).unpack();
  const blocks = oem.EPHEMERIS_DATA_BLOCK ?? [];
  const first = blocks[0];
  const cat = first?.OBJECT;
  let states = 0;
  let covarianceLines = 0;
  for (const b of blocks) {
    states += b.EPHEMERIS_DATA_LINES?.length ?? 0;
    covarianceLines += b.COVARIANCE_MATRIX_LINES?.length ?? 0;
  }
  const noradCatId = Number(cat?.NORAD_CAT_ID ?? 0);
  const objectId = (cat?.OBJECT_ID ?? first?.OBJECT_NAME ?? "").trim();
  const frame = (first?.REFERENCE_FRAME?.NAME ?? "").trim();
  const startTime = first?.START_TIME ?? "";
  const stopTime = blocks.at(-1)?.STOP_TIME ?? "";
  const comment = first?.COMMENT ?? "";
  return {
    bytes,
    sha256,
    noradCatId,
    objectId,
    originator: oem.ORIGINATOR ?? "",
    frame,
    startTime,
    stopTime,
    states,
    covarianceLines,
    comment,
  };
}

function oemFileName(entry) {
  const idPart = entry.noradCatId ? String(entry.noradCatId) : (entry.objectId || "object").replace(/[^A-Za-z0-9._-]+/g, "_");
  const framePart = (entry.frame || "TEME").toLowerCase().replace(/[^a-z0-9]+/g, "");
  return `${idPart}-${framePart}-${entry.sha256.slice(0, 12)}.oem`;
}

/// Loads archived $OMM/$OCM/$MOR element sets (or verified daily history slices), runs shipped wasm/sdn-ap.wasm
/// deterministically via `load_epochs` + `propagate_epochs`, and returns deterministic $OEM ephemerides +
/// covariances + SHA-256 provenance manifest.
export async function runStudy(options = {}) {
  const recordPaths = (Array.isArray(options.records) ? options.records : options.records ? [options.records] : []).filter(Boolean);
  const historyDirs = (
    Array.isArray(options.historyDirs)
      ? options.historyDirs
      : options.historyDir
        ? [options.historyDir]
        : []
  ).filter(Boolean);
  if (!recordPaths.length && !historyDirs.length) {
    throw new Error("records/history: provide --records or --history of $OMM, $OCM or $MOR records");
  }

  const filterSet = new Set((options.objects ?? []).map((v) => String(v).trim()).filter(Boolean));
  const seenHashes = new Set();
  const collected = [];
  const parseTime = (value, what) => (typeof value === "number" ? value : labelMs(value, what));
  const preStartMs = options.startMs !== undefined ? options.startMs : options.start !== undefined ? parseTime(options.start, "--start") : undefined;
  let preStopMs;
  if (options.stopMs !== undefined) preStopMs = options.stopMs;
  else if (options.stop !== undefined) preStopMs = parseTime(options.stop, "--stop");
  else if (preStartMs !== undefined && options.horizonHours !== undefined) preStopMs = preStartMs + Number(options.horizonHours) * 3_600_000;

  const lookbackDays = Number(options.lookbackDays ?? 7);
  const historyProvenance = [];
  for (const historyDir of historyDirs) {
    const res = await readHistorySlices({
      historyDir,
      objects: options.objects,
      startMs: preStartMs,
      stopMs: preStopMs,
      lookbackDays,
    });
    historyProvenance.push({
      manifestSha256: res.manifestSha256,
      slicesSha256: res.manifest.slicesSha256,
      lookbackDays,
      slices: res.selectedDays.map((d) => ({ date: d.date, file: d.file, sha256: d.sha256 })),
    });
    for (const rec of res.records) {
      if (seenHashes.has(rec.sha256)) continue;
      seenHashes.add(rec.sha256);
      collected.push(rec);
    }
  }

  for (const entryPath of recordPaths) {
    for (const file of await listFilesSorted(entryPath)) {
      const fileBytes = new Uint8Array(await fs.readFile(file));
      for (const rec of splitRecords(fileBytes, file)) {
        const meta = inspectInputRecord(rec);
        if (!matchesObjectFilter(meta, filterSet)) continue;
        const hash = await sha256Hex(rec);
        if (seenHashes.has(hash)) continue;
        seenHashes.add(hash);
        collected.push({ ...meta, sha256: hash });
      }
    }
  }
  if (!collected.length) throw new Error("no matching $OMM, $OCM or $MOR records found");
  collected.sort(compareRecords);

  const epochTimes = collected.map((r) => r.epochMs).filter((t) => Number.isFinite(t) && t > 0);
  const minEpoch = epochTimes.length ? Math.min(...epochTimes) : 0;
  const maxEpoch = epochTimes.length ? Math.max(...epochTimes) : 0;
  const startMs = preStartMs !== undefined ? preStartMs : minEpoch;
  if (!Number.isFinite(startMs)) throw new Error("unable to determine study start time; pass --start");

  let stopMs = preStopMs;
  if (stopMs === undefined) {
    if (options.horizonHours !== undefined) stopMs = startMs + Number(options.horizonHours) * 3_600_000;
    else stopMs = maxEpoch > startMs ? maxEpoch : startMs + 24 * 3_600_000;
  }
  if (!Number.isFinite(stopMs) || stopMs < startMs) throw new Error("study stop time precedes start time");

  const frame = options.frame ?? "TEME";
  const stepSeconds = Number(options.stepSeconds ?? 600);
  const cacheDays = Number(options.cacheDays ?? 0);
  const maxSetsPerObject = Number(options.maxSetsPerObject ?? 0);
  const selection = options.selection ?? "NEAREST";
  const blendWindowSeconds = Number(options.blendWindowSeconds ?? 3600);
  const blendShape = options.blendShape ?? "SMOOTHSTEP";
  const theory = options.theory ?? "UNSPECIFIED";
  const maxStates = Number(options.maxStates ?? 500000);
  const lane = options.lane ?? "browser";

  const configuration = buildConfiguration({
    cacheDays,
    maxSetsPerObject,
    selection,
    blendWindowSeconds,
    blendShape,
    theory,
    frame,
    stepSeconds,
    maxStates,
  });
  const timedConfig = withOutputTimes(configuration, { startMs, stopMs, stepSeconds, frame });
  const pcfSettings = readConfiguration(timedConfig);
  const pcfSha256 = await sha256Hex(timedConfig);

  // Verify the shipped wasm binary against the pinned build digest before opening the host.
  const apWasmBytes = new Uint8Array(await fs.readFile(moduleUrl("ap")));
  await verified("ap", apWasmBytes);

  const ommInputs = collected.filter((r) => r.kind === "OMM");
  const flightInputs = collected.filter((r) => r.kind === "OCM" || r.kind === "MOR");

  const host = await openModuleHost("ap", { lane, wasmEdgeRunnerBinary: options.wasmEdgeRunnerBinary });
  let ephemeridesRaw;
  let flightCount = 0;
  try {
    const flightParts = [];
    if (ommInputs.length) {
      const ingested = await ingestOmm(host, sizePrefix(ommInputs.map((r) => r.bytes)));
      for (const rec of sizePrefixed(ingested)) {
        const meta = inspectInputRecord(rec);
        flightParts.push({ ...meta, sha256: await sha256Hex(rec) });
      }
    }
    for (const r of flightInputs) flightParts.push(r);
    flightParts.sort(compareRecords);
    flightCount = flightParts.length;
    const flightStream = sizePrefix(flightParts.map((r) => r.bytes));

    const loadCall = CALLS.ap.loadEpochs;
    const loadFrames = [...frameChunks(flightStream)].map((chunk) => sendPort(loadCall, "ocm", chunk));
    check(await host.invoke({ methodId: loadCall.methodId, inputs: [sendPort(loadCall, "configuration", configuration), ...loadFrames] }), "SDN-AP load_epochs");

    const propCall = CALLS.ap.propagateEpochs;
    const propFrames = [...frameChunks(flightStream)].map((chunk) => sendPort(propCall, "ocm", chunk));
    ephemeridesRaw = received(
      check(await host.invoke({ methodId: propCall.methodId, inputs: [sendPort(propCall, "configuration", timedConfig), ...propFrames] }), "SDN-AP propagate_epochs"),
      propCall,
      "ephemeris",
    );
  } finally {
    await host.destroy?.();
  }

  const inspectedOems = [];
  for (const bytes of ephemeridesRaw) {
    const hash = await sha256Hex(bytes);
    inspectedOems.push(inspectOem(bytes, hash));
  }
  inspectedOems.sort((a, b) => a.noradCatId - b.noradCatId || compareStrings(a.objectId, b.objectId) || compareStrings(a.sha256, b.sha256));

  const outputsStream = concat(inspectedOems.map((o) => o.bytes));
  const outputsSha256 = await sha256Hex(outputsStream);
  const encoder = new TextEncoder();

  const manifest = {
    schema: "sdn-ap-study-manifest/v1",
    lane,
    module: {
      id: MODULES.ap.id,
      version: MODULES.ap.version,
      sha256: MODULES.ap.sha256,
      canonicalSha256: MODULES.ap.canonical,
    },
    configuration: {
      pcfSha256,
      cacheDays: pcfSettings.cacheDays,
      maxSetsPerObject: pcfSettings.maxSetsPerObject,
      selection: pcfSettings.selection,
      blendWindowSeconds: pcfSettings.blendWindowSeconds,
      blendShape: pcfSettings.blendShape,
      theory: pcfSettings.theory,
      frame: pcfSettings.frame ?? frame,
      stepSeconds,
      maxStates,
    },
    grid: {
      startTime: isoOf(startMs),
      stopTime: isoOf(stopMs),
      stepSeconds,
      frame,
    },
    inputs: {
      count: collected.length,
      ingestedFlightRecords: flightCount,
      ...(historyProvenance.length ? { history: historyProvenance } : {}),
      records: collected.map((r) => ({
        sha256: r.sha256,
        kind: r.kind,
        noradCatId: r.noradCatId,
        objectId: r.objectId,
        epoch: r.epoch,
        theory: r.theory,
        bytes: r.bytes.length,
      })),
    },
    outputs: {
      count: inspectedOems.length,
      states: inspectedOems.reduce((sum, o) => sum + o.states, 0),
      covarianceLines: inspectedOems.reduce((sum, o) => sum + o.covarianceLines, 0),
      outputsSha256,
      ephemerides: inspectedOems.map((o) => ({
        file: path.posix.join("oem", oemFileName(o)),
        sha256: o.sha256,
        bytes: o.bytes.length,
        noradCatId: o.noradCatId,
        objectId: o.objectId,
        originator: o.originator,
        frame: o.frame,
        startTime: o.startTime,
        stopTime: o.stopTime,
        states: o.states,
        covarianceLines: o.covarianceLines,
        comment: o.comment,
      })),
    },
  };

  const manifestText = JSON.stringify(manifest, null, 2) + "\n";
  const manifestSha256 = await sha256Hex(encoder.encode(manifestText));

  if (options.outDir) {
    const oemDir = path.join(options.outDir, "oem");
    await fs.mkdir(oemDir, { recursive: true });
    for (const o of inspectedOems) {
      await fs.writeFile(path.join(options.outDir, "oem", oemFileName(o)), o.bytes);
    }
    await fs.writeFile(path.join(options.outDir, "manifest.json"), manifestText, "utf8");
  }

  return { manifest, manifestText, manifestSha256, ephemerides: inspectedOems };
}
