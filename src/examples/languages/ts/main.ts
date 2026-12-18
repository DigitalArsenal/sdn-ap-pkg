// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// SDN-AP from TypeScript (Node). Builds three $OCM element sets and a $PCF
// configuration with the Space Data Standards TypeScript binding, wraps them in
// a $PIV invoke request, runs the module's `propagate` method through the
// module ABI (plugin_alloc, plugin_invoke_stream, plugin_free) on Node's
// WebAssembly engine, and decodes the $OEM ephemerides it returns.
//
//   node build/main.js [module.wasm] [out-dir]
//
// Writes <out-dir>/ts.oem: every $OEM the module returned, in order, each as a
// size-prefixed FlatBuffer (a little-endian uint32 length, then the bytes).
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as flatbuffers from "flatbuffers";
import { OCM } from "./sds/OCM/OCM.js";
import { OCMMeanElements } from "./sds/OCM/OCMMeanElements.js";
import { meanElementSource } from "./sds/OCM/meanElementSource.js";
import { Perturbations } from "./sds/OCM/Perturbations.js";
import { ATM } from "./sds/OCM/ATM.js";
import { AtmosphericModelFamily } from "./sds/OCM/AtmosphericModelFamily.js";
import { pcfWeatherSource } from "./sds/OCM/pcfWeatherSource.js";
import { pcfDensityCorrection } from "./sds/OCM/pcfDensityCorrection.js";
import { Metadata } from "./sds/OCM/Metadata.js";
import { RFM } from "./sds/OCM/RFM.js";
import { RFMUnion } from "./sds/OCM/RFMUnion.js";
import { CelestialFrameWrapper } from "./sds/OCM/CelestialFrameWrapper.js";
import { CelestialFrame } from "./sds/OCM/CelestialFrame.js";
import { PCF } from "./sds/PCF/PCF.js";
import { PCFOutput } from "./sds/PCF/PCFOutput.js";
import { pcfOutputFrame } from "./sds/PCF/pcfOutputFrame.js";
import { pcfTheory } from "./sds/PCF/pcfTheory.js";
import { PIV } from "./sds/PIV/PIV.js";
import { PIVRequest } from "./sds/PIV/PIVRequest.js";
import { TAB } from "./sds/PIV/TAB.js";
import { FlatBufferTypeRef } from "./sds/PIV/FlatBufferTypeRef.js";
import { payloadWireFormat } from "./sds/PIV/payloadWireFormat.js";
import { pivStatus } from "./sds/PIV/pivStatus.js";
import { OEM } from "./sds/OEM/OEM.js";

const wasmPath = process.argv[2] ?? path.join("..", "module", "sdn-ap.wasm");
const outDir = process.argv[3] ?? path.join("..", "out");
// SDN-AP 0.7.25, the loadable module (its signed file, the dist of the modules repository, is SHA-256 d13cc91369610f1fc75a08e33fe4008ca81359faed65009ebd674612f15271b9).
const MODULE_SHA256 = "0e12afe4130d4d165c6f52deef481f91e23ba94dab0cae45d8c3662010fba2fb";

// 1. Inputs: three synthetic element sets and one configuration.
interface ElementSet {
  norad: number; name: string; theory: meanElementSource;
  meanMotion: number; eccentricity: number; inclination: number; raan: number; argOfPericenter: number; meanAnomaly: number;
  drag: number; dragRate: number; // SGP4XP: BTERM and AGOM, m^2/kg; SGP4: BSTAR (1/earth radii) and MEAN_MOTION_DDOT (rev/day^3)
}
const SETS: ElementSet[] = [
  { norad: 90001, name: "SDN-AP EXAMPLE LEO", theory: meanElementSource.SGP4XP, meanMotion: 15.2, eccentricity: 0.001, inclination: 51.6, raan: 120.0, argOfPericenter: 90.0, meanAnomaly: 30.0, drag: 0.01, dragRate: 0.01 },
  { norad: 90002, name: "SDN-AP EXAMPLE GEO", theory: meanElementSource.SGP4XP, meanMotion: 1.0027, eccentricity: 0.0003, inclination: 0.05, raan: 80.0, argOfPericenter: 10.0, meanAnomaly: 200.0, drag: 0.001, dragRate: 0.02 },
  { norad: 90003, name: "SDN-AP EXAMPLE HEO", theory: meanElementSource.SGP4, meanMotion: 2.006, eccentricity: 0.72, inclination: 63.4, raan: 30.0, argOfPericenter: 270.0, meanAnomaly: 10.0, drag: 0.00001, dragRate: 0.0 },
];
const EPOCH = "2026-10-20T12:00:00.000000";

// One $OCM per set, its whole input: the mean elements with their theory written, the forces the theory flies
// (SGP4XP: Jacchia 1970 on the theory's own flux model, no density correction, no gravity terms, EGM-96, Brouwer mean
// motion; SGP4: WGS-72, BSTAR drag with no drag weather, Kozai mean motion), the NORAD number, TEME of date.
function ocmBytes(s: ElementSet): Uint8Array {
  const xp = s.theory === meanElementSource.SGP4XP;
  const b = new flatbuffers.Builder(1024);
  const epoch = b.createString(EPOCH);
  OCMMeanElements.startOCMMeanElements(b);
  OCMMeanElements.addMeanElementTheory(b, s.theory);
  OCMMeanElements.addEpoch(b, epoch);
  OCMMeanElements.addMeanMotion(b, s.meanMotion);
  OCMMeanElements.addEccentricity(b, s.eccentricity);
  OCMMeanElements.addInclination(b, s.inclination);
  OCMMeanElements.addRaOfAscNode(b, s.raan);
  OCMMeanElements.addArgOfPericenter(b, s.argOfPericenter);
  OCMMeanElements.addMeanAnomaly(b, s.meanAnomaly);
  if (xp) {
    OCMMeanElements.addBterm(b, s.drag);
    OCMMeanElements.addAgom(b, s.dragRate);
  } else {
    OCMMeanElements.addBstar(b, s.drag);
    OCMMeanElements.addMeanMotionDdot(b, s.dragRate);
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
  const objectName = b.createString(s.name);
  Metadata.startMetadata(b);
  Metadata.addObjectName(b, objectName);
  Metadata.addNoradCatId(b, s.norad);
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
function pcfBytes(): Uint8Array {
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
interface Frame { port: string; schema: string; ident: string; root: string; payload: Uint8Array }
const ALIGN = 8;
function pivRequest(method: string, frames: Frame[]): Uint8Array {
  const b = new flatbuffers.Builder(4096);
  let size = 0;
  const offsets = frames.map((f) => {
    const offset = Math.ceil(size / ALIGN) * ALIGN;
    size = offset + f.payload.length;
    return offset;
  });
  const arena = new Uint8Array(Math.ceil(size / ALIGN) * ALIGN);
  frames.forEach((f, k) => arena.set(f.payload, offsets[k]));
  b.startVector(1, arena.length, ALIGN);
  for (let k = arena.length - 1; k >= 0; k -= 1) b.addInt8(arena[k]);
  const arenaVector = b.endVector();
  const tabs = frames.map((f, k) => {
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
    TAB.addOffset(b, offsets[k]);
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

const request = pivRequest("propagate", [
  ...SETS.map((s): Frame => ({ port: "ocm", schema: "OCM.fbs", ident: "$OCM", root: "OCM", payload: ocmBytes(s) })),
  { port: "configuration", schema: "PCF.fbs", ident: "$PCF", root: "PCF", payload: pcfBytes() },
]);

// 3. Load the pinned module and check its SHA-256.
const wasm = fs.readFileSync(wasmPath);
const digest = createHash("sha256").update(wasm).digest("hex");
if (digest !== MODULE_SHA256) throw new Error(`module sha256 ${digest}, expected ${MODULE_SHA256}`);

// 4. The host: a shared memory, nine WASI preview1 calls and wasi.thread-spawn. The
// propagate path calls none of the WASI functions; fd_write forwards diagnostics to
// stderr, the rest report EBADF. thread-spawn refuses: the module runs single-threaded.
const memory = new WebAssembly.Memory({ initial: 32, maximum: 32768, shared: true });
const EBADF = 8;
const view = (): DataView => new DataView(memory.buffer);
const wasi = {
  args_get: (): number => 0,
  args_sizes_get: (argc: number, size: number): number => { view().setUint32(argc, 0, true); view().setUint32(size, 0, true); return 0; },
  fd_close: (): number => EBADF,
  fd_fdstat_get: (): number => EBADF,
  fd_read: (): number => EBADF,
  fd_seek: (): number => EBADF,
  fd_write: (_fd: number, iovs: number, count: number, written: number): number => {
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
  proc_exit: (code: number): never => { throw new Error(`module exited with ${code}`); },
  sched_yield: (): number => 0,
};
interface ModuleExports {
  __wasm_call_ctors(): void;
  plugin_alloc(size: number): number;
  plugin_free(ptr: number, size: number): void;
  plugin_invoke_stream(request: number, size: number, responseSize: number): number;
}
const { instance } = await WebAssembly.instantiate(wasm, {
  env: { memory },
  wasi_snapshot_preview1: wasi,
  wasi: { "thread-spawn": (): number => -1 },
});
const x = instance.exports as unknown as ModuleExports;
x.__wasm_call_ctors(); // constructors, without main: the direct invoke surface

// 5. Invoke through the module ABI.
function invoke(requestBytes: Uint8Array): Uint8Array {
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
if (!response) throw new Error("the module returned no $PIV response");
if (response.STATUS() !== pivStatus.OK) {
  throw new Error(`propagate ${pivStatus[response.STATUS()]}: ${response.ERROR_CODE()} ${response.ERROR_MESSAGE()}`);
}
const arena = response.payloadArenaArray() ?? new Uint8Array();
const outputs: Uint8Array[] = [];
console.log(`SDN-AP TypeScript example: module ${digest.slice(0, 12)}, runtime Node ${process.versions.node} (V8 ${process.versions.v8})`);
for (let k = 0; k < response.outputsLength(); k += 1) {
  const tab = response.OUTPUTS(k)!;
  const payload = arena.subarray(tab.OFFSET(), tab.OFFSET() + tab.SIZE());
  outputs.push(payload);
  const block = OEM.getRootAsOEM(new flatbuffers.ByteBuffer(payload)).EPHEMERIS_DATA_BLOCK(0)!;
  const n = block.ephemerisDataLinesLength();
  const last = block.EPHEMERIS_DATA_LINES(n - 1)!;
  const r = Math.hypot(last.X(), last.Y(), last.Z());
  console.log(`  ${tab.PORT_ID()} ${k}: ${n} states ${block.START_TIME()} to ${block.STOP_TIME()}, last |r| ${r.toFixed(6)} km`);
}
fs.mkdirSync(outDir, { recursive: true });
const file = Buffer.concat(outputs.flatMap((p) => {
  const len = Buffer.alloc(4);
  len.writeUInt32LE(p.length);
  return [len, p];
}));
fs.writeFileSync(path.join(outDir, "ts.oem"), file);
console.log(`  wrote ${path.join(outDir, "ts.oem")}: ${file.length} bytes, sha256 ${createHash("sha256").update(file).digest("hex")}, propagate ${millis.toFixed(1)} ms`);
