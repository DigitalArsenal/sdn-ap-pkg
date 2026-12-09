// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// Bytes only: size-prefixed FlatBuffer streams and the typed request/notice records the harness exchanges. Nothing here
// reads an element or computes a state; selection, blending and propagation run in the WASM modules.
import * as flatbuffers from "flatbuffers";
import { QRPT, QRP } from "spacedatastandards.org/lib/js/QRP/QRP.js";
import { qrpKind } from "spacedatastandards.org/lib/js/QRP/qrpKind.js";
import { OEM, OEMT } from "spacedatastandards.org/lib/js/OEM/OEM.js";
import { ephemerisDataBlockT } from "spacedatastandards.org/lib/js/OEM/ephemerisDataBlock.js";
import { timingStandard } from "spacedatastandards.org/lib/js/OEM/timingStandard.js";
import { RFMT } from "spacedatastandards.org/lib/js/RFM/RFM.js";
import { RFMUnion } from "spacedatastandards.org/lib/js/RFM/RFMUnion.js";

export const DAY_MS = 86_400_000;
/// The largest frame the propagator takes on one port (4 MiB); a snapshot goes as several frames of whole records.
export const FRAME_LIMIT = 4 * 1024 * 1024;

export function sizePrefix(records) {
  const out = new Uint8Array(records.reduce((n, r) => n + 4 + r.length, 0));
  const view = new DataView(out.buffer);
  let at = 0;
  for (const r of records) { view.setUint32(at, r.length, true); out.set(r, at + 4); at += 4 + r.length; }
  return out;
}

export function* sizePrefixed(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  while (at + 4 <= bytes.length) {
    const size = view.getUint32(at, true);
    at += 4;
    if (size === 0) continue;
    if (size > bytes.length - at) throw new Error("truncated size-prefixed stream");
    yield bytes.subarray(at, at + size);
    at += size;
  }
}

export function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/// The merge window as a $QRP Request: FROM_EPOCH_MS = now minus the cache days, AS_OF_MS = now.
export function windowRequest({ nowMs, cacheDays, limit = 0 }) {
  const t = new QRPT();
  t.KIND = qrpKind.Request;
  t.SCHEMA_NAME = "OMM";
  t.FROM_EPOCH_MS = BigInt(Math.round(nowMs - cacheDays * DAY_MS));
  t.AS_OF_MS = BigInt(Math.round(nowMs));
  t.LIMIT = limit;
  const b = new flatbuffers.Builder(256);
  QRP.finishQRPBuffer(b, t.pack(b));
  return b.asUint8Array();
}

export function readQrp(bytes) {
  return QRP.getRootAsQRP(new flatbuffers.ByteBuffer(bytes)).unpack();
}

/// A size-prefixed stream cut into frames of whole records, each at most `limit` bytes.
export function* frameChunks(bytes, limit = FRAME_LIMIT) {
  let start = 0, at = 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  while (at + 4 <= bytes.length) {
    const end = at + 4 + view.getUint32(at, true);
    if (end - at > limit) throw new Error(`one element set is ${end - at} bytes, over the ${limit}-byte frame limit`);
    if (end - start > limit) { yield bytes.subarray(start, at); start = at; }
    at = end;
  }
  if (at > start) yield bytes.subarray(start, at);
}

export const isoOf = (ms) => new Date(ms).toISOString().replace("Z", "");
/// The milliseconds an ISO 8601 label counts from 1970-01-01T00:00:00 of its own time system (a label without a zone is
/// read as it is written; UTC arithmetic on a label, whatever its time system).
export function labelMs(text, what) {
  const t = Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(text ?? "") ? text : `${text}Z`);
  if (!Number.isFinite(t)) throw new Error(`${what} ${text}: not an ISO 8601 time`);
  return t;
}

/// The grid the propagator samples: one $OEM block with START_TIME, STOP_TIME and STEP_SIZE (seconds), in `timeSystem` (a
/// $TIM timing standard, "UTC" by default), about the Earth, in `frame` ("TEME", "GCRF" or "EME2000").
export function gridOem({ startMs, stopMs, stepSeconds, frame = "TEME", timeSystem = "UTC" }) {
  if (typeof timingStandard[timeSystem] !== "number") throw new Error(`unknown time system ${timeSystem}`);
  const block = new ephemerisDataBlockT();
  block.CENTER_NAME = "EARTH";
  block.REFERENCE_FRAME = new RFMT(RFMUnion.NONE, null, 0, frame);
  block.TIME_SYSTEM = timingStandard[timeSystem];
  block.START_TIME = isoOf(startMs);
  block.STOP_TIME = isoOf(stopMs);
  block.STEP_SIZE = stepSeconds;
  const o = new OEMT();
  o.CCSDS_OEM_VERS = 3.0;
  o.ORIGINATOR = "sdn-ap harness";
  o.EPHEMERIS_DATA_BLOCK = [block];
  const b = new flatbuffers.Builder(512);
  OEM.finishOEMBuffer(b, o.pack(b));
  return b.asUint8Array();
}

/// The sample epochs of a grid template: START_TIME, every STEP_SIZE seconds after it, and STOP_TIME as the last. Labels
/// in the grid's own time system, as ISO 8601 text without a zone, with its step and the frame it names ("" when unnamed). A grid of
/// more than `limit` states is refused before any is made.
export function gridEpochs(bytes, { limit = Infinity } = {}) {
  const [block, ...more] = OEM.getRootAsOEM(new flatbuffers.ByteBuffer(bytes)).unpack().EPHEMERIS_DATA_BLOCK;
  if (!block || more.length) throw new Error("a grid is one $OEM block");
  const start = labelMs(block.START_TIME, "grid START_TIME"), stop = labelMs(block.STOP_TIME, "grid STOP_TIME"), step = Math.round(block.STEP_SIZE * 1000);
  if (!(step > 0)) throw new Error(`grid STEP_SIZE ${block.STEP_SIZE}: must be positive`);
  if (stop < start) throw new Error("grid STOP_TIME is before START_TIME");
  const count = Math.floor((stop - start) / step) + 1 + ((stop - start) % step ? 1 : 0);
  if (count > limit) throw new Error(`grid of ${count} states is over the limit of ${limit}`);
  const epochs = [];
  for (let t = start; t <= stop; t += step) epochs.push(isoOf(t));
  if ((stop - start) % step) epochs.push(isoOf(stop));
  return { epochs, stepSeconds: block.STEP_SIZE, timeSystem: timingStandard[block.TIME_SYSTEM], frame: block.REFERENCE_FRAME?.NAME ?? "" };
}
