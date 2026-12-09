// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// Shared FlatBuffer record helpers ($OMM, $OCM, $MOR) for deterministic study and history-slice tools.
import fs from "node:fs/promises";
import path from "node:path";
import * as flatbuffers from "flatbuffers";
import { MOR } from "spacedatastandards.org/lib/js/MOR/MOR.js";
import { OCM } from "spacedatastandards.org/lib/js/OCM/OCM.js";
import { OMM } from "spacedatastandards.org/lib/js/OMM/OMM.js";
import { meanElementSource } from "spacedatastandards.org/lib/js/OCM/meanElementSource.js";
import { labelMs, sizePrefixed } from "./frames.mjs";

export const SUPPORTED_IDS = new Set(["$OMM", "$OCM", "$MOR"]);
export const idAt = (bytes, at) => (bytes.length >= at + 4 ? String.fromCharCode(...bytes.subarray(at, at + 4)) : "");
export const compareStrings = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function splitRecords(bytes, sourceLabel) {
  if (bytes.length >= 8 && SUPPORTED_IDS.has(idAt(bytes, 4))) {
    return [bytes];
  }
  if (bytes.length >= 12 && SUPPORTED_IDS.has(idAt(bytes, 8))) {
    return [...sizePrefixed(bytes)];
  }
  throw new Error(`${sourceLabel}: expected a bare or size-prefixed $OMM, $OCM or $MOR FlatBuffer`);
}

export async function listFilesSorted(entryPath) {
  const stat = await fs.stat(entryPath);
  if (stat.isFile()) return [entryPath];
  if (!stat.isDirectory()) throw new Error(`${entryPath}: expected a file or directory`);
  const entries = (await fs.readdir(entryPath, { withFileTypes: true }))
    .filter((d) => !d.name.startsWith("."))
    .sort((a, b) => compareStrings(a.name, b.name));
  const out = [];
  for (const entry of entries) {
    const full = path.join(entryPath, entry.name);
    if (entry.isDirectory()) out.push(...(await listFilesSorted(full)));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

export function inspectInputRecord(bytes) {
  const kind = idAt(bytes, 4);
  const bb = new flatbuffers.ByteBuffer(bytes);
  if (kind === "$OMM") {
    const o = OMM.getRootAsOMM(bb);
    const epochText = o.EPOCH() ?? "";
    const epochMs = epochText ? labelMs(epochText, "$OMM EPOCH") : 0;
    return {
      kind: "OMM",
      noradCatId: Number(o.NORAD_CAT_ID()),
      objectId: (o.OBJECT_ID() ?? "").trim(),
      entityId: "",
      epochMs,
      epoch: epochMs ? new Date(epochMs).toISOString() : "",
      theory: meanElementSource[o.MEAN_ELEMENT_THEORY()] ?? String(o.MEAN_ELEMENT_THEORY()),
      hasCovariance: false,
      bytes,
    };
  }
  if (kind === "$OCM") {
    const o = OCM.getRootAsOCM(bb);
    const meta = o.METADATA();
    const mean = o.MEAN_ELEMENTS();
    const epochText = mean?.EPOCH() ?? meta?.EPOCH_TZERO() ?? meta?.START_TIME() ?? "";
    const epochMs = epochText ? labelMs(epochText, "$OCM EPOCH") : 0;
    const hasCovariance = o.covarianceDataLength() > 0 || o.covarianceBlocksLength() > 0;
    return {
      kind: "OCM",
      noradCatId: Number(meta?.NORAD_CAT_ID() ?? 0),
      objectId: (meta?.INTERNATIONAL_DESIGNATOR() ?? meta?.OBJECT_DESIGNATOR() ?? "").trim(),
      entityId: "",
      epochMs,
      epoch: epochMs ? new Date(epochMs).toISOString() : "",
      theory: mean ? (meanElementSource[mean.MEAN_ELEMENT_THEORY()] ?? String(mean.MEAN_ELEMENT_THEORY())) : "UNSPECIFIED",
      hasCovariance,
      bytes,
    };
  }
  if (kind === "$MOR") {
    const m = MOR.getRootAsMOR(bb);
    const epochUs = m.EPOCH_UNIX_US();
    const epochMs = Number(epochUs / 1000n);
    const hasCovariance = m.covarianceDataLength() > 0 || m.covFactorLength() > 0;
    return {
      kind: "MOR",
      noradCatId: Number(m.NORAD_CAT_ID()),
      objectId: (m.INTERNATIONAL_DESIGNATOR() ?? "").trim(),
      entityId: "",
      epochMs,
      epoch: epochMs ? new Date(epochMs).toISOString() : "",
      theory: meanElementSource[m.MEAN_ELEMENT_THEORY()] ?? String(m.MEAN_ELEMENT_THEORY()),
      hasCovariance,
      bytes,
    };
  }
  throw new Error(`unsupported FlatBuffer identifier ${kind}`);
}

export function stripRecordCovariance(bytes) {
  const kind = idAt(bytes, 4);
  if (kind === "$MOR") {
    const unpacked = MOR.getRootAsMOR(new flatbuffers.ByteBuffer(bytes)).unpack();
    unpacked.COVARIANCE_DATA = [];
    unpacked.COV_PROPAGATION = null;
    unpacked.COV_FACTOR = [];
    unpacked.COV_FACTOR_ENCODING = 0;
    const fbb = new flatbuffers.Builder(256);
    MOR.finishMORBuffer(fbb, unpacked.pack(fbb));
    return fbb.asUint8Array().slice();
  }
  if (kind === "$OCM") {
    const unpacked = OCM.getRootAsOCM(new flatbuffers.ByteBuffer(bytes)).unpack();
    unpacked.COVARIANCE_DATA = [];
    unpacked.COVARIANCE_BLOCKS = [];
    unpacked.COV_PROPAGATION = null;
    const fbb = new flatbuffers.Builder(512);
    OCM.finishOCMBuffer(fbb, unpacked.pack(fbb));
    return fbb.asUint8Array().slice();
  }
  return bytes;
}

export function matchesObjectFilter(meta, filterSet) {
  if (!filterSet || filterSet.size === 0) return true;
  if (meta.noradCatId && filterSet.has(String(meta.noradCatId))) return true;
  if (meta.objectId && filterSet.has(meta.objectId)) return true;
  if (meta.entityId && filterSet.has(meta.entityId)) return true;
  return false;
}

export function compareRecords(a, b) {
  return (
    a.noradCatId - b.noradCatId ||
    a.epochMs - b.epochMs ||
    compareStrings(a.kind, b.kind) ||
    compareStrings(a.sha256, b.sha256)
  );
}
