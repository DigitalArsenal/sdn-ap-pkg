// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// Deterministic daily $OCM/$MOR history-slice storage, SHA-256 index manifest, verification and span queries.
import fs from "node:fs/promises";
import path from "node:path";
import { ingestOmm } from "./core.mjs";
import { DAY_MS, concat, isoOf, labelMs, sizePrefix, sizePrefixed } from "./frames.mjs";
import { MODULES, moduleUrl, sha256Hex, verified } from "./modules.mjs";
import { openModuleHost } from "./node.mjs";
import {
  compareRecords,
  compareStrings,
  inspectInputRecord,
  listFilesSorted,
  matchesObjectFilter,
  splitRecords,
  stripRecordCovariance,
} from "./records.mjs";

export const HISTORY_SCHEMA = "sdn-ap-history-manifest/v1";

const parseOptionalTime = (value, msValue, what) => {
  if (msValue !== undefined) return Number(msValue);
  if (value !== undefined) return typeof value === "number" ? value : labelMs(value, what);
  return undefined;
};

const utcDayOf = (epochMs) => {
  if (!Number.isFinite(epochMs) || epochMs <= 0) {
    throw new Error("history slice record is missing a valid UTC epoch");
  }
  return new Date(epochMs).toISOString().slice(0, 10);
};

const dayRangeMs = (dateStr) => {
  const startMs = Date.parse(`${dateStr}T00:00:00.000Z`);
  if (!Number.isFinite(startMs)) throw new Error(`invalid UTC slice date ${dateStr}`);
  return [startMs, startMs + DAY_MS - 1];
};

/// Builds deterministic daily $OCM/$MOR history slices and a SHA-256 index manifest from archived $OMM/$OCM/$MOR inputs.
export async function buildHistorySlices(options = {}) {
  const recordPaths = (Array.isArray(options.records) ? options.records : options.records ? [options.records] : []).filter(Boolean);
  if (!recordPaths.length) throw new Error("records: provide at least one file or directory of $OMM, $OCM or $MOR records");
  if (!options.outDir) throw new Error("outDir: provide an output directory for daily history slices");

  const covariance = options.covariance ?? "keep";
  if (covariance !== "keep" && covariance !== "strip") {
    throw new Error(`covariance: expected "keep" or "strip", got ${covariance}`);
  }
  const lane = options.lane ?? "browser";
  const filterSet = new Set((options.objects ?? []).map((v) => String(v).trim()).filter(Boolean));
  const startMs = parseOptionalTime(options.start, options.startMs, "--start");
  const stopMs = parseOptionalTime(options.stop, options.stopMs, "--stop");
  if (startMs !== undefined && stopMs !== undefined && stopMs < startMs) {
    throw new Error("history stop time precedes start time");
  }

  const seenRaw = new Set();
  const rawCollected = [];
  for (const entryPath of recordPaths) {
    for (const file of await listFilesSorted(entryPath)) {
      const fileBytes = new Uint8Array(await fs.readFile(file));
      for (const rec of splitRecords(fileBytes, file)) {
        const meta = inspectInputRecord(rec);
        if (!matchesObjectFilter(meta, filterSet)) continue;
        const hash = await sha256Hex(rec);
        if (seenRaw.has(hash)) continue;
        seenRaw.add(hash);
        rawCollected.push({ ...meta, sha256: hash });
      }
    }
  }
  if (!rawCollected.length) throw new Error("no matching $OMM, $OCM or $MOR records found");
  rawCollected.sort(compareRecords);

  const ommInputs = rawCollected.filter((r) => r.kind === "OMM");
  const sliceInputs = [];

  if (ommInputs.length) {
    const apWasmBytes = new Uint8Array(await fs.readFile(moduleUrl("ap")));
    await verified("ap", apWasmBytes);
    const host = await openModuleHost("ap", { lane, wasmEdgeRunnerBinary: options.wasmEdgeRunnerBinary });
    try {
      const ingested = await ingestOmm(host, sizePrefix(ommInputs.map((r) => r.bytes)));
      for (const rec of sizePrefixed(ingested)) {
        const meta = inspectInputRecord(rec);
        sliceInputs.push(meta);
      }
    } finally {
      await host.destroy?.();
    }
  }

  for (const r of rawCollected) {
    if (r.kind !== "OMM") sliceInputs.push(r);
  }

  const seenFinal = new Set();
  const finalRecords = [];
  for (const rec of sliceInputs) {
    if (startMs !== undefined && rec.epochMs < startMs) continue;
    if (stopMs !== undefined && rec.epochMs > stopMs) continue;
    const bytes = covariance === "strip" && rec.hasCovariance ? stripRecordCovariance(rec.bytes) : rec.bytes;
    const meta = covariance === "strip" && rec.hasCovariance ? inspectInputRecord(bytes) : rec;
    const hash = await sha256Hex(bytes);
    if (seenFinal.has(hash)) continue;
    seenFinal.add(hash);
    finalRecords.push({ ...meta, bytes, sha256: hash, date: utcDayOf(meta.epochMs) });
  }
  if (!finalRecords.length) throw new Error("no matching records remain inside requested span");
  finalRecords.sort(compareRecords);

  const byDay = new Map();
  const byObject = new Map();
  for (const rec of finalRecords) {
    if (!byDay.has(rec.date)) byDay.set(rec.date, []);
    byDay.get(rec.date).push(rec);

    const objKey = `${rec.noradCatId}:${rec.objectId}`;
    if (!byObject.has(objKey)) {
      byObject.set(objKey, {
        noradCatId: rec.noradCatId,
        objectId: rec.objectId,
        recordCount: 0,
        minEpochMs: rec.epochMs,
        maxEpochMs: rec.epochMs,
        dates: new Set(),
        hasCovariance: false,
      });
    }
    const objEntry = byObject.get(objKey);
    objEntry.recordCount += 1;
    objEntry.minEpochMs = Math.min(objEntry.minEpochMs, rec.epochMs);
    objEntry.maxEpochMs = Math.max(objEntry.maxEpochMs, rec.epochMs);
    objEntry.dates.add(rec.date);
    if (rec.hasCovariance) objEntry.hasCovariance = true;
  }

  const slicesDir = path.join(options.outDir, "slices");
  await fs.mkdir(slicesDir, { recursive: true });

  const sortedDates = [...byDay.keys()].sort(compareStrings);
  const days = [];
  const sliceStreams = [];

  for (const date of sortedDates) {
    const dayRecords = byDay.get(date);
    dayRecords.sort(compareRecords);
    const stream = sizePrefix(dayRecords.map((r) => r.bytes));
    const sliceSha256 = await sha256Hex(stream);
    const relFile = path.posix.join("slices", `${date}.bin`);
    await fs.writeFile(path.join(options.outDir, "slices", `${date}.bin`), stream);
    sliceStreams.push(stream);

    const kinds = [...new Set(dayRecords.map((r) => r.kind))].sort(compareStrings);
    const objMap = new Map();
    for (const r of dayRecords) {
      const k = `${r.noradCatId}:${r.objectId}`;
      if (!objMap.has(k)) objMap.set(k, { noradCatId: r.noradCatId, objectId: r.objectId });
    }
    const objects = [...objMap.values()].sort(
      (a, b) => a.noradCatId - b.noradCatId || compareStrings(a.objectId, b.objectId),
    );
    days.push({
      date,
      file: relFile,
      sha256: sliceSha256,
      bytes: stream.length,
      recordCount: dayRecords.length,
      kinds,
      objectCount: objects.length,
      objects,
      minEpoch: isoOf(Math.min(...dayRecords.map((r) => r.epochMs))),
      maxEpoch: isoOf(Math.max(...dayRecords.map((r) => r.epochMs))),
      hasCovariance: dayRecords.some((r) => r.hasCovariance),
    });
  }

  const objectSummaries = [...byObject.values()]
    .sort((a, b) => a.noradCatId - b.noradCatId || compareStrings(a.objectId, b.objectId))
    .map((o) => ({
      noradCatId: o.noradCatId,
      objectId: o.objectId,
      recordCount: o.recordCount,
      minEpoch: isoOf(o.minEpochMs),
      maxEpoch: isoOf(o.maxEpochMs),
      dates: [...o.dates].sort(compareStrings),
      hasCovariance: o.hasCovariance,
    }));

  const slicesSha256 = await sha256Hex(concat(sliceStreams));
  const manifest = {
    schema: HISTORY_SCHEMA,
    covariance,
    module: {
      id: MODULES.ap.id,
      version: MODULES.ap.version,
      sha256: MODULES.ap.sha256,
      canonicalSha256: MODULES.ap.canonical,
    },
    minEpoch: isoOf(Math.min(...finalRecords.map((r) => r.epochMs))),
    maxEpoch: isoOf(Math.max(...finalRecords.map((r) => r.epochMs))),
    totalRecords: finalRecords.length,
    totalBytes: sliceStreams.reduce((n, b) => n + b.length, 0),
    slicesSha256,
    days,
    objects: objectSummaries,
  };

  const manifestText = JSON.stringify(manifest, null, 2) + "\n";
  const manifestSha256 = await sha256Hex(new TextEncoder().encode(manifestText));
  await fs.writeFile(path.join(options.outDir, "manifest.json"), manifestText, "utf8");

  return { manifest, manifestText, manifestSha256, outDir: options.outDir };
}

async function readVerifiedSlice(historyDir, day) {
  const fullPath = path.join(historyDir, ...day.file.split("/"));
  const bytes = new Uint8Array(await fs.readFile(fullPath));
  if (bytes.length !== day.bytes) {
    throw new Error(`${day.file}: byte length ${bytes.length}, expected ${day.bytes}`);
  }
  const actualSha = await sha256Hex(bytes);
  if (actualSha !== day.sha256) {
    throw new Error(`${day.file}: sha256 ${actualSha}, expected ${day.sha256}`);
  }
  return bytes;
}

/// Verifies every slice file and aggregate slicesSha256 recorded in a history store manifest.json.
export async function verifyHistorySlices({ historyDir }) {
  if (!historyDir) throw new Error("historyDir: provide a history slice directory");
  const manifestText = await fs.readFile(path.join(historyDir, "manifest.json"), "utf8");
  const manifest = JSON.parse(manifestText);
  if (manifest.schema !== HISTORY_SCHEMA) {
    throw new Error(`unsupported history manifest schema ${manifest.schema}`);
  }
  const manifestSha256 = await sha256Hex(new TextEncoder().encode(manifestText));
  const streams = [];
  for (const day of manifest.days ?? []) {
    streams.push(await readVerifiedSlice(historyDir, day));
  }
  const slicesSha256 = await sha256Hex(concat(streams));
  if (slicesSha256 !== manifest.slicesSha256) {
    throw new Error(`slicesSha256 ${slicesSha256}, expected ${manifest.slicesSha256}`);
  }
  return { manifest, manifestText, manifestSha256 };
}

/// Reads and SHA-256-verifies daily history slices intersecting (objects, start - lookbackDays, stop).
export async function readHistorySlices(options = {}) {
  const { historyDir } = options;
  if (!historyDir) throw new Error("historyDir: provide a history slice directory");

  const manifestText = await fs.readFile(path.join(historyDir, "manifest.json"), "utf8");
  const manifest = JSON.parse(manifestText);
  if (manifest.schema !== HISTORY_SCHEMA) {
    throw new Error(`unsupported history manifest schema ${manifest.schema}`);
  }
  const manifestSha256 = await sha256Hex(new TextEncoder().encode(manifestText));

  const filterSet = new Set((options.objects ?? []).map((v) => String(v).trim()).filter(Boolean));
  const startMs = parseOptionalTime(options.start, options.startMs, "--start");
  const stopMs = parseOptionalTime(options.stop, options.stopMs, "--stop");
  const lookbackDays = Number(options.lookbackDays ?? 7);
  if (!Number.isFinite(lookbackDays) || lookbackDays < 0) {
    throw new Error(`lookbackDays: expected non-negative number, got ${options.lookbackDays}`);
  }
  if (startMs !== undefined && stopMs !== undefined && stopMs < startMs) {
    throw new Error("query stop time precedes start time");
  }
  const queryStartMs = startMs !== undefined ? startMs - lookbackDays * DAY_MS : undefined;

  const selectedDays = [];
  for (const day of manifest.days ?? []) {
    const [dayStartMs, dayEndMs] = dayRangeMs(day.date);
    if (queryStartMs !== undefined && dayEndMs < queryStartMs) continue;
    if (stopMs !== undefined && dayStartMs > stopMs) continue;
    if (filterSet.size > 0) {
      const hasMatch = (day.objects ?? []).some((o) => matchesObjectFilter(o, filterSet));
      if (!hasMatch) continue;
    }
    selectedDays.push(day);
  }

  const seenHashes = new Set();
  const records = [];
  for (const day of selectedDays) {
    const bytes = await readVerifiedSlice(historyDir, day);
    for (const rec of sizePrefixed(bytes)) {
      const meta = inspectInputRecord(rec);
      if (!matchesObjectFilter(meta, filterSet)) continue;
      if (queryStartMs !== undefined && meta.epochMs < queryStartMs) continue;
      if (stopMs !== undefined && meta.epochMs > stopMs) continue;
      const hash = await sha256Hex(rec);
      if (seenHashes.has(hash)) continue;
      seenHashes.add(hash);
      records.push({ ...meta, sha256: hash, sliceDate: day.date });
    }
  }
  records.sort(compareRecords);

  return { manifest, manifestSha256, selectedDays, records };
}
