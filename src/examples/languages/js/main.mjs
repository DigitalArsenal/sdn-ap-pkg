// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// SDN-AP from JavaScript (Node). Builds three $OCM element sets and a $PCF
// configuration with the Space Data Standards JavaScript binding, wraps them in
// a $PIV invoke request, runs the module's `propagate` method through the
// module ABI (plugin_alloc, plugin_invoke_stream, plugin_free) on Node's
// WebAssembly engine, and decodes the $OEM ephemerides it returns.
//
//   node main.mjs [module.wasm] [out-dir]
//
// Writes <out-dir>/js.oem: every $OEM the module returned, in order, each as a
// size-prefixed FlatBuffer (a little-endian uint32 length, then the bytes).
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as flatbuffers from "flatbuffers";
import { OCM } from "spacedatastandards.org/lib/js/OCM/OCM.js";
import { OCMMeanElements } from "spacedatastandards.org/lib/js/OCM/OCMMeanElements.js";
import { meanElementSource } from "spacedatastandards.org/lib/js/OCM/meanElementSource.js";
import { Perturbations } from "spacedatastandards.org/lib/js/OCM/Perturbations.js";
import { ATM } from "spacedatastandards.org/lib/js/OCM/ATM.js";
import { AtmosphericModelFamily } from "spacedatastandards.org/lib/js/OCM/AtmosphericModelFamily.js";
import { pcfWeatherSource } from "spacedatastandards.org/lib/js/OCM/pcfWeatherSource.js";
import { pcfDensityCorrection } from "spacedatastandards.org/lib/js/OCM/pcfDensityCorrection.js";
import { Metadata } from "spacedatastandards.org/lib/js/OCM/Metadata.js";
import { RFM } from "spacedatastandards.org/lib/js/OCM/RFM.js";
import { RFMUnion } from "spacedatastandards.org/lib/js/OCM/RFMUnion.js";
import { CelestialFrameWrapper } from "spacedatastandards.org/lib/js/OCM/CelestialFrameWrapper.js";
import { CelestialFrame } from "spacedatastandards.org/lib/js/OCM/CelestialFrame.js";
import { PCF } from "spacedatastandards.org/lib/js/PCF/PCF.js";
import { PCFOutput } from "spacedatastandards.org/lib/js/PCF/PCFOutput.js";
import { pcfOutputFrame } from "spacedatastandards.org/lib/js/PCF/pcfOutputFrame.js";
import { pcfTheory } from "spacedatastandards.org/lib/js/PCF/pcfTheory.js";
import { PIV } from "spacedatastandards.org/lib/js/PIV/PIV.js";
import { PIVRequest } from "spacedatastandards.org/lib/js/PIV/PIVRequest.js";
import { TAB } from "spacedatastandards.org/lib/js/PIV/TAB.js";
import { FlatBufferTypeRef } from "spacedatastandards.org/lib/js/PIV/FlatBufferTypeRef.js";
import { payloadWireFormat } from "spacedatastandards.org/lib/js/PIV/payloadWireFormat.js";
import { pivStatus } from "spacedatastandards.org/lib/js/PIV/pivStatus.js";
import { OEM } from "spacedatastandards.org/lib/js/OEM/OEM.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const wasmPath = process.argv[2] ?? path.join(here, "..", "module", "sdn-ap.wasm");
const outDir = process.argv[3] ?? path.join(here, "..", "out");
// SDN-AP 0.7.27, the loadable module (its signed file, the dist of the modules repository, is SHA-256 fe64e81569ce4d5ee8209765d653031020708c03eca2c605ab178758c59d83a7).
const MODULE_SHA256 = "8615000785510a162c9922072e81bab5bd1050b563a84752fd98fc092856056c";

// 1. Inputs: three synthetic element sets and one configuration.
const SETS = [
  // NORAD id, name, theory, mean motion (rev/day), e, i, RAAN, arg of perigee, mean anomaly (deg), then the theory's
  // drag terms: SGP4XP BTERM and AGOM (m^2/kg); SGP4 BSTAR (1/earth radii) and MEAN_MOTION_DDOT (rev/day^3)
  [90001, "SDN-AP EXAMPLE LEO", meanElementSource.SGP4XP, 15.2, 0.001, 51.6, 120.0, 90.0, 30.0, 0.01, 0.01],
  [90002, "SDN-AP EXAMPLE GEO", meanElementSource.SGP4XP, 1.0027, 0.0003, 0.05, 80.0, 10.0, 200.0, 0.001, 0.02],
  [90003, "SDN-AP EXAMPLE HEO", meanElementSource.SGP4, 2.006, 0.72, 63.4, 30.0, 270.0, 10.0, 0.00001, 0.0],
];
const EPOCH = "2026-10-20T12:00:00.000000";

// One $OCM per set, its whole input: the mean elements with their theory written, the forces the theory flies
// (SGP4XP: Jacchia 1970 on the theory's own flux model, no density correction, no gravity terms, EGM-96, Brouwer mean
// motion; SGP4: WGS-72, BSTAR drag with no drag weather, Kozai mean motion), the NORAD number, TEME of date.
function ocmBytes([norad, name, theory, n, e, i, raan, argp, ma, drag, dragRate]) {
  const xp = theory === meanElementSource.SGP4XP;
  const b = new flatbuffers.Builder(1024);
  const epoch = b.createString(EPOCH);
  OCMMeanElements.startOCMMeanElements(b);
  OCMMeanElements.addMeanElementTheory(b, theory);
  OCMMeanElements.addEpoch(b, epoch);
  OCMMeanElements.addMeanMotion(b, n);
  OCMMeanElements.addEccentricity(b, e);
  OCMMeanElements.addInclination(b, i);
  OCMMeanElements.addRaOfAscNode(b, raan);
  OCMMeanElements.addArgOfPericenter(b, argp);
  OCMMeanElements.addMeanAnomaly(b, ma);
  if (xp) {
    OCMMeanElements.addBterm(b, drag);
    OCMMeanElements.addAgom(b, dragRate);
  } else {
    OCMMeanElements.addBstar(b, drag);
    OCMMeanElements.addMeanMotionDdot(b, dragRate);
  }
  const meanElements = OCMMeanElements.endOCMMeanElements(b);
  const atmosphere = xp ? ATM.createATM(b, AtmosphericModelFamily.JXX, 1970) : 0;
  const gravity = b.createString(xp ? "EGM-96" : "WGS-72");
  Perturbations.startPerturbations(b);
  if (xp) {
    Perturbations.addAtmosphericModel(b, atmosphere);
    Perturbations.addWeatherSource(b, pcfWeatherSource.THEORY_FLUX_MODEL);
    Perturbations.addDensityCorrection(b, pcfDensityCorrection.NONE);
    Perturbations.addMaximumTesseralDegree(b, 0);
    Perturbations.addMaximumZonalDegree(b, 0);
  } else {
    Perturbations.addWeatherSource(b, pcfWeatherSource.NONE);
  }
  Perturbations.addGravityModel(b, gravity);
  const perturbations = Perturbations.endPerturbations(b);
  const objectName = b.createString(name);
  Metadata.startMetadata(b);
  Metadata.addObjectName(b, objectName);
  Metadata.addNoradCatId(b, norad);
  const metadata = Metadata.endMetadata(b);
  const teme = CelestialFrameWrapper.createCelestialFrameWrapper(b, CelestialFrame.TEMEOFDATE);
  RFM.startRFM(b);
  RFM.addReferenceFrameType(b, RFMUnion.CelestialFrameWrapper);
  RFM.addReferenceFrame(b, teme);
  const frame = RFM.endRFM(b);
  const averaging = b.createString(xp ? "BROUWER" : "KOZAI");
  OCM.startOCM(b);
  OCM.addMetadata(b, metadata);
  OCM.addPerturbations(b, perturbations);
  OCM.addTrajRefFrame(b, frame);
  OCM.addOrbAveraging(b, averaging);
  OCM.addMeanElements(b, meanElements);
  OCM.finishOCMBuffer(b, OCM.endOCM(b));
  return b.asUint8Array();
}

// THEORY UNSPECIFIED: each set runs under its own MEAN_ELEMENT_THEORY. One day from each
// epoch (the default span) at 600 s steps, in TEME. No FORCES: each record states its own.
function pcfBytes() {
  const b = new flatbuffers.Builder(256);
  const id = b.createString("sdn-ap-example");
  PCFOutput.startPCFOutput(b);
  PCFOutput.addFrame(b, pcfOutputFrame.TEME);
  PCFOutput.addStepSeconds(b, 600.0);
  const output = PCFOutput.endPCFOutput(b);
  PCF.startPCF(b);
  PCF.addConfigurationId(b, id);
  PCF.addTheory(b, pcfTheory.UNSPECIFIED);
  PCF.addOutput(b, output);
  PCF.finishPCFBuffer(b, PCF.endPCF(b));
  return b.asUint8Array();
}

// 2. The $PIV request: one TAB frame per input, the payloads in one arena, each on an
// 8-byte boundary (the arena itself is 8-aligned, so every payload is too).
const ALIGN = 8;
function pivRequest(method, frames) {
  const b = new flatbuffers.Builder(4096);
  let size = 0;
  const placed = frames.map((f) => {
    const offset = Math.ceil(size / ALIGN) * ALIGN;
    size = offset + f.payload.length;
    return { ...f, offset };
  });
  const arena = new Uint8Array(Math.ceil(size / ALIGN) * ALIGN);
  for (const f of placed) arena.set(f.payload, f.offset);
  b.startVector(1, arena.length, ALIGN);
  for (let k = arena.length - 1; k >= 0; k -= 1) b.addInt8(arena[k]);
  const arenaVector = b.endVector();
  const tabs = placed.map((f) => {
    const port = b.createString(f.port);
    const schema = b.createString(f.schema);
    const ident = b.createString(f.ident);
    const root = b.createString(f.root);
    FlatBufferTypeRef.startFlatBufferTypeRef(b);
    FlatBufferTypeRef.addSchemaName(b, schema);
    FlatBufferTypeRef.addFileIdentifier(b, ident);
    FlatBufferTypeRef.addRootType(b, root);
    FlatBufferTypeRef.addWireFormat(b, payloadWireFormat.FLATBUFFER);
    const typeRef = FlatBufferTypeRef.endFlatBufferTypeRef(b);
    TAB.startTAB(b);
    TAB.addOffset(b, f.offset);
    TAB.addSize(b, f.payload.length);
    TAB.addAlignment(b, ALIGN);
    TAB.addWireFormat(b, payloadWireFormat.FLATBUFFER);
    TAB.addTypeRef(b, typeRef);
    TAB.addPortId(b, port);
    return TAB.endTAB(b);
  });
  const inputs = PIVRequest.createInputsVector(b, tabs);
  const methodId = b.createString(method);
  PIVRequest.startPIVRequest(b);
  PIVRequest.addMethodId(b, methodId);
  PIVRequest.addInputs(b, inputs);
  PIVRequest.addPayloadArena(b, arenaVector);
  const request = PIVRequest.endPIVRequest(b);
  PIV.startPIV(b);
  PIV.addRequest(b, request);
  PIV.finishPIVBuffer(b, PIV.endPIV(b));
  return b.asUint8Array();
}

const frames = [
  ...SETS.map((s) => ({ port: "ocm", schema: "OCM.fbs", ident: "$OCM", root: "OCM", payload: ocmBytes(s) })),
  { port: "configuration", schema: "PCF.fbs", ident: "$PCF", root: "PCF", payload: pcfBytes() },
];
const request = pivRequest("propagate", frames);

// 3. Load the pinned module and check its SHA-256.
const wasm = fs.readFileSync(wasmPath);
const digest = createHash("sha256").update(wasm).digest("hex");
if (digest !== MODULE_SHA256) throw new Error(`module sha256 ${digest}, expected ${MODULE_SHA256}`);

// 4. The host: the module imports a shared memory, nine WASI preview1 calls and
// wasi.thread-spawn. The propagate path calls none of the WASI functions; fd_write
// forwards diagnostics to stderr, the rest report EBADF. thread-spawn refuses, so
// the module runs single-threaded on the calling thread.
const memory = new WebAssembly.Memory({ initial: 32, maximum: 32768, shared: true });
const EBADF = 8;
const view = () => new DataView(memory.buffer);
const wasi = {
  args_get: () => 0,
  args_sizes_get: (argc, size) => { view().setUint32(argc, 0, true); view().setUint32(size, 0, true); return 0; },
  fd_close: () => EBADF,
  fd_fdstat_get: () => EBADF,
  fd_read: () => EBADF,
  fd_seek: () => EBADF,
  fd_write: (fd, iovs, count, written) => {
    let total = 0;
    for (let k = 0; k < count; k += 1) {
      const ptr = view().getUint32(iovs + 8 * k, true);
      const len = view().getUint32(iovs + 8 * k + 4, true);
      process.stderr.write(new Uint8Array(memory.buffer, ptr, len).slice());
      total += len;
    }
    view().setUint32(written, total, true);
    return 0;
  },
  proc_exit: (code) => { throw new Error(`module exited with ${code}`); },
  sched_yield: () => 0,
};
const { instance } = await WebAssembly.instantiate(wasm, {
  env: { memory },
  wasi_snapshot_preview1: wasi,
  wasi: { "thread-spawn": () => -1 },
});
const x = instance.exports;
x.__wasm_call_ctors(); // constructors, without main: the direct invoke surface

// 5. Invoke through the module ABI.
function invoke(requestBytes) {
  const req = x.plugin_alloc(requestBytes.length);
  new Uint8Array(memory.buffer, req, requestBytes.length).set(requestBytes);
  const lenPtr = x.plugin_alloc(4);
  view().setUint32(lenPtr, 0, true);
  const res = x.plugin_invoke_stream(req, requestBytes.length, lenPtr);
  const len = view().getUint32(lenPtr, true);
  const response = new Uint8Array(memory.buffer, res, len).slice();
  x.plugin_free(req, requestBytes.length);
  x.plugin_free(lenPtr, 4);
  x.plugin_free(res, len);
  return response;
}
const started = performance.now();
const responseBytes = invoke(request);
const millis = performance.now() - started;

// 6. Decode the $PIV response and its $OEM outputs.
const response = PIV.getRootAsPIV(new flatbuffers.ByteBuffer(responseBytes)).RESPONSE();
if (response.STATUS() !== pivStatus.OK) {
  throw new Error(`propagate ${pivStatus[response.STATUS()]}: ${response.ERROR_CODE()} ${response.ERROR_MESSAGE()}`);
}
const arena = response.payloadArenaArray();
const out = [];
console.log(`SDN-AP JavaScript example: module ${digest.slice(0, 12)}, runtime Node ${process.versions.node} (V8 ${process.versions.v8})`);
for (let k = 0; k < response.outputsLength(); k += 1) {
  const tab = response.OUTPUTS(k);
  const payload = arena.subarray(tab.OFFSET(), tab.OFFSET() + tab.SIZE());
  out.push(payload);
  const oem = OEM.getRootAsOEM(new flatbuffers.ByteBuffer(payload));
  const block = oem.EPHEMERIS_DATA_BLOCK(0);
  const n = block.ephemerisDataLinesLength();
  const last = block.EPHEMERIS_DATA_LINES(n - 1);
  const r = Math.hypot(last.X(), last.Y(), last.Z());
  console.log(`  ${tab.PORT_ID()} ${k}: ${block.OBJECT()?.OBJECT_NAME() ?? ""} ${n} states ${block.START_TIME()} to ${block.STOP_TIME()}, last |r| ${r.toFixed(6)} km`);
}
fs.mkdirSync(outDir, { recursive: true });
const sized = out.flatMap((p) => { const len = new Uint8Array(4); new DataView(len.buffer).setUint32(0, p.length, true); return [len, p]; });
const file = Buffer.concat(sized);
fs.writeFileSync(path.join(outDir, "js.oem"), file);
console.log(`  wrote ${path.join(outDir, "js.oem")}: ${file.length} bytes, sha256 ${createHash("sha256").update(file).digest("hex")}, propagate ${millis.toFixed(1)} ms`);
