// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// SDN-AP from Swift. Builds three $OCM element sets and a $PCF configuration with
// the Space Data Standards Swift binding, wraps them in a $PIV invoke request,
// runs the module's `propagate` method through the module ABI (plugin_alloc,
// plugin_invoke_stream, plugin_free) on WasmEdge through its C API (imported as
// the CWasmEdge module), and decodes the $OEM ephemerides it returns.
//
//   build/sdn-ap-example [module.wasm] [out-dir]
//
// Writes <out-dir>/sw.oem: every $OEM the module returned, in order, each as a
// size-prefixed FlatBuffer (a little-endian uint32 length, then the bytes).
import CWasmEdge
import CryptoKit
import FlatBuffers
import Foundation

// SDN-AP 0.7.24, the loadable module (its signed file, the dist of the modules repository, is SHA-256 eed4445bc309f17154849e30389b2c73363ddcb65685e16fd8159d4542b5e2fc).
let moduleSHA256 = "8d53d8b830cfd2a4f3f864ad7e065dc9e3adf070cf64785e4a048c3aed3e6259"
let arguments = CommandLine.arguments
let wasmPath = arguments.count > 1 ? arguments[1] : "../module/sdn-ap.wasm"
let outDir = arguments.count > 2 ? arguments[2] : "../out"

func fail(_ message: String) -> Never {
  FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
  exit(1)
}

func hex<D: Sequence>(_ digest: D) -> String where D.Element == UInt8 { digest.map { String(format: "%02x", $0) }.joined() }

// 1. Inputs: three synthetic element sets and one configuration.
struct ElementSet {
  let norad: UInt32, name: String, theory: meanElementSource
  let meanMotion, ecc, inc, raan, argp, meanAnomaly: Double  // rev/day, -, deg
  let drag, dragRate: Double  // SGP4XP: BTERM and AGOM, m^2/kg; SGP4: BSTAR (1/earth radii) and MEAN_MOTION_DDOT (rev/day^3)
}
let sets = [
  ElementSet(norad: 90001, name: "SDN-AP EXAMPLE LEO", theory: .sgp4xp, meanMotion: 15.2, ecc: 0.001, inc: 51.6, raan: 120.0, argp: 90.0, meanAnomaly: 30.0, drag: 0.01, dragRate: 0.01),
  ElementSet(norad: 90002, name: "SDN-AP EXAMPLE GEO", theory: .sgp4xp, meanMotion: 1.0027, ecc: 0.0003, inc: 0.05, raan: 80.0, argp: 10.0, meanAnomaly: 200.0, drag: 0.001, dragRate: 0.02),
  ElementSet(norad: 90003, name: "SDN-AP EXAMPLE HEO", theory: .sgp4, meanMotion: 2.006, ecc: 0.72, inc: 63.4, raan: 30.0, argp: 270.0, meanAnomaly: 10.0, drag: 0.00001, dragRate: 0.0),
]
let epoch = "2026-10-20T12:00:00.000000"

// One $OCM per set, its whole input: the mean elements with their theory written, the forces the theory flies
// (SGP4XP: Jacchia 1970 on the theory's own flux model, no density correction, no gravity terms, EGM-96, Brouwer mean
// motion; SGP4: WGS-72, BSTAR drag with no drag weather, Kozai mean motion), the NORAD number, TEME of date.
func ocmBytes(_ s: ElementSet) -> [UInt8] {
  let xp = s.theory == .sgp4xp
  var b = FlatBufferBuilder(initialSize: 1024)
  let ep = b.create(string: epoch)
  let meanStart = OCMMeanElements.startOCMMeanElements(&b)
  OCMMeanElements.add(MEAN_ELEMENT_THEORY: s.theory, &b)
  OCMMeanElements.add(EPOCH: ep, &b)
  OCMMeanElements.add(MEAN_MOTION: s.meanMotion, &b)
  OCMMeanElements.add(ECCENTRICITY: s.ecc, &b)
  OCMMeanElements.add(INCLINATION: s.inc, &b)
  OCMMeanElements.add(RA_OF_ASC_NODE: s.raan, &b)
  OCMMeanElements.add(ARG_OF_PERICENTER: s.argp, &b)
  OCMMeanElements.add(MEAN_ANOMALY: s.meanAnomaly, &b)
  if xp {
    OCMMeanElements.add(BTERM: s.drag, &b)
    OCMMeanElements.add(AGOM: s.dragRate, &b)
  } else {
    OCMMeanElements.add(BSTAR: s.drag, &b)
    OCMMeanElements.add(MEAN_MOTION_DDOT: s.dragRate, &b)
  }
  let meanElements = OCMMeanElements.endOCMMeanElements(&b, start: meanStart)
  let atmosphere = xp ? ATM.createATM(&b, MODEL: .jxx, YEAR: 1970) : Offset()
  let gravity = b.create(string: xp ? "EGM-96" : "WGS-72")
  let forcesStart = Perturbations.startPerturbations(&b)
  if xp {
    Perturbations.add(ATMOSPHERIC_MODEL: atmosphere, &b)
    Perturbations.add(WEATHER_SOURCE: .theoryFluxModel, &b)
    Perturbations.add(DENSITY_CORRECTION: .none_, &b)
    Perturbations.add(MAXIMUM_TESSERAL_DEGREE: 0, &b)
    Perturbations.add(MAXIMUM_ZONAL_DEGREE: 0, &b)
  } else {
    Perturbations.add(WEATHER_SOURCE: .none_, &b)
  }
  Perturbations.add(GRAVITY_MODEL: gravity, &b)
  let perturbations = Perturbations.endPerturbations(&b, start: forcesStart)
  let name = b.create(string: s.name)
  let metaStart = Metadata.startMetadata(&b)
  Metadata.add(OBJECT_NAME: name, &b)
  Metadata.add(NORAD_CAT_ID: s.norad, &b)
  let metadata = Metadata.endMetadata(&b, start: metaStart)
  let teme = CelestialFrameWrapper.createCelestialFrameWrapper(&b, frame: .temeofdate)
  let frameStart = RFM.startRFM(&b)
  RFM.add(REFERENCE_FRAME_type: .celestialframewrapper, &b)
  RFM.add(REFERENCE_FRAME: teme, &b)
  let frame = RFM.endRFM(&b, start: frameStart)
  let averaging = b.create(string: xp ? "BROUWER" : "KOZAI")
  let start = OCM.startOCM(&b)
  OCM.add(METADATA: metadata, &b)
  OCM.add(PERTURBATIONS: perturbations, &b)
  OCM.add(TRAJ_REF_FRAME: frame, &b)
  OCM.add(ORB_AVERAGING: averaging, &b)
  OCM.add(MEAN_ELEMENTS: meanElements, &b)
  OCM.finish(&b, end: OCM.endOCM(&b, start: start))
  return b.sizedByteArray
}

// THEORY UNSPECIFIED: each set runs under its own MEAN_ELEMENT_THEORY. One day from each
// epoch (the default span) at 600 s steps, in TEME. No FORCES: each record states its own.
func pcfBytes() -> [UInt8] {
  var b = FlatBufferBuilder(initialSize: 256)
  let id = b.create(string: "sdn-ap-example")
  let output = PCFOutput.createPCFOutput(&b, FRAME: .teme, STEP_SECONDS: 600.0)
  let start = PCF.startPCF(&b)
  PCF.add(CONFIGURATION_ID: id, &b)
  PCF.add(THEORY: .unspecified, &b)
  PCF.add(OUTPUT: output, &b)
  PCF.finish(&b, end: PCF.endPCF(&b, start: start))
  return b.sizedByteArray
}

// 2. The $PIV request: one TAB frame per input, the payloads in one arena, each on an
// 8-byte boundary (the arena itself is 8-aligned, so every payload is too).
struct Frame { let port, schema, ident, root: String; let payload: [UInt8] }
let align = 8
func roundUp(_ n: Int) -> Int { (n + align - 1) / align * align }

func pivRequest(_ method: String, _ frames: [Frame]) -> [UInt8] {
  var b = FlatBufferBuilder(initialSize: 4096)
  var offsets: [Int] = []
  var size = 0
  for f in frames {
    offsets.append(roundUp(size))
    size = offsets.last! + f.payload.count
  }
  var arena = [UInt8](repeating: 0, count: roundUp(size))
  for (k, f) in frames.enumerated() { arena.replaceSubrange(offsets[k]..<offsets[k] + f.payload.count, with: f.payload) }
  // startVector aligns to its element size: 8-byte elements put the bytes on an 8-byte boundary.
  b.startVector(arena.count / align, elementSize: align)
  for byte in arena.reversed() { _ = b.push(element: byte) }
  let arenaVector = b.endVector(len: arena.count)
  var tabs: [Offset] = []
  for (k, f) in frames.enumerated() {
    let port = b.create(string: f.port)
    let schema = b.create(string: f.schema)
    let ident = b.create(string: f.ident)
    let root = b.create(string: f.root)
    let refStart = FlatBufferTypeRef.startFlatBufferTypeRef(&b)
    FlatBufferTypeRef.add(SCHEMA_NAME: schema, &b)
    FlatBufferTypeRef.add(FILE_IDENTIFIER: ident, &b)
    FlatBufferTypeRef.add(ROOT_TYPE: root, &b)
    FlatBufferTypeRef.add(WIRE_FORMAT: .flatbuffer, &b)
    let typeRef = FlatBufferTypeRef.endFlatBufferTypeRef(&b, start: refStart)
    let tabStart = TAB.startTAB(&b)
    TAB.add(OFFSET: UInt32(offsets[k]), &b)
    TAB.add(SIZE: UInt32(f.payload.count), &b)
    TAB.add(ALIGNMENT: UInt32(align), &b)
    TAB.add(WIRE_FORMAT: .flatbuffer, &b)
    TAB.add(TYPE_REF: typeRef, &b)
    TAB.add(PORT_ID: port, &b)
    tabs.append(TAB.endTAB(&b, start: tabStart))
  }
  let inputs = b.createVector(ofOffsets: tabs)
  let methodId = b.create(string: method)
  let requestStart = PIVRequest.startPIVRequest(&b)
  PIVRequest.add(METHOD_ID: methodId, &b)
  PIVRequest.addVectorOf(INPUTS: inputs, &b)
  PIVRequest.addVectorOf(PAYLOAD_ARENA: arenaVector, &b)
  let request = PIVRequest.endPIVRequest(&b, start: requestStart)
  let pivStart = PIV.startPIV(&b)
  PIV.add(REQUEST: request, &b)
  PIV.finish(&b, end: PIV.endPIV(&b, start: pivStart))
  return b.sizedByteArray
}

var frames = sets.map { Frame(port: "ocm", schema: "OCM.fbs", ident: "$OCM", root: "OCM", payload: ocmBytes($0)) }
frames.append(Frame(port: "configuration", schema: "PCF.fbs", ident: "$PCF", root: "PCF", payload: pcfBytes()))
let request = pivRequest("propagate", frames)

// 3. Load the pinned module and check its SHA-256.
guard let wasm = FileManager.default.contents(atPath: wasmPath) else { fail("cannot read \(wasmPath)") }
let digest = hex(SHA256.hash(data: wasm))
if digest != moduleSHA256 { fail("module sha256 \(digest), expected \(moduleSHA256)") }

// 4. The host: a shared memory, nine WASI preview1 calls and wasi.thread-spawn. The
// propagate path calls none of the WASI functions; fd_write forwards diagnostics to
// stderr, the rest report EBADF. thread-spawn refuses: the module runs single-threaded.
func check(_ result: WasmEdge_Result, _ what: String) {
  if !WasmEdge_ResultOK(result) { fail("\(what): \(String(cString: WasmEdge_ResultGetMessage(result)))") }
}
func name(_ s: String) -> WasmEdge_String { WasmEdge_StringCreateByCString(s) }
func at(_ frame: OpaquePointer?, _ offset: UInt32, _ length: UInt32) -> UnsafeMutablePointer<UInt8> {
  WasmEdge_MemoryInstanceGetPointer(WasmEdge_CallingFrameGetMemoryInstance(frame, 0), offset, length)!
}
func putU32(_ frame: OpaquePointer?, _ offset: UInt32, _ value: UInt32) {
  withUnsafeBytes(of: value.littleEndian) { at(frame, offset, 4).update(from: $0.bindMemory(to: UInt8.self).baseAddress!, count: 4) }
}
func getU32(_ frame: OpaquePointer?, _ offset: UInt32) -> UInt32 {
  let p = at(frame, offset, 4)
  return UInt32(p[0]) | UInt32(p[1]) << 8 | UInt32(p[2]) << 16 | UInt32(p[3]) << 24
}
let ebadf: Int32 = 8
let success = WasmEdge_Result(Code: 0), terminate = WasmEdge_Result(Code: 1)  // the C API's macros

let conf = WasmEdge_ConfigureCreate()
WasmEdge_ConfigureAddProposal(conf, WasmEdge_Proposal_Threads)
let loader = WasmEdge_LoaderCreate(conf)
let validator = WasmEdge_ValidatorCreate(conf)
let executor = WasmEdge_ExecutorCreate(conf, nil)
let store = WasmEdge_StoreCreate()
var ast: OpaquePointer?
wasm.withUnsafeBytes { bytes in
  check(WasmEdge_LoaderParseFromBuffer(loader, &ast, bytes.bindMemory(to: UInt8.self).baseAddress, UInt32(wasm.count)), "parse")
}
check(WasmEdge_ValidatorValidate(validator, ast), "validate")

let env = WasmEdge_ModuleInstanceCreate(name("env"))
let memory = WasmEdge_MemoryInstanceCreate(WasmEdge_MemoryTypeCreate(WasmEdge_Limit(HasMax: true, Shared: true, Min: 32, Max: 32768)))
WasmEdge_ModuleInstanceAddMemory(env, name("memory"), memory)
check(WasmEdge_ExecutorRegisterImport(executor, store, env), "register env")

let i32 = WasmEdge_ValTypeGenI32(), i64 = WasmEdge_ValTypeGenI64()
func add(_ module: OpaquePointer?, _ fname: String, _ params: [WasmEdge_ValType], _ results: [WasmEdge_ValType], _ fn: WasmEdge_HostFunc_t) {
  let type = WasmEdge_FunctionTypeCreate(params, UInt32(params.count), results, UInt32(results.count))
  WasmEdge_ModuleInstanceAddFunction(module, name(fname), WasmEdge_FunctionInstanceCreate(type, fn, nil, 0))
  WasmEdge_FunctionTypeDelete(type)
}
let wasi = WasmEdge_ModuleInstanceCreate(name("wasi_snapshot_preview1"))
add(wasi, "args_get", [i32, i32], [i32]) { _, _, _, out in out![0] = WasmEdge_ValueGenI32(0); return success }
add(wasi, "args_sizes_get", [i32, i32], [i32]) { _, frame, args, out in
  putU32(frame, UInt32(bitPattern: WasmEdge_ValueGetI32(args![0])), 0)
  putU32(frame, UInt32(bitPattern: WasmEdge_ValueGetI32(args![1])), 0)
  out![0] = WasmEdge_ValueGenI32(0)
  return success
}
add(wasi, "fd_close", [i32], [i32]) { _, _, _, out in out![0] = WasmEdge_ValueGenI32(8); return success }
add(wasi, "fd_fdstat_get", [i32, i32], [i32]) { _, _, _, out in out![0] = WasmEdge_ValueGenI32(8); return success }
add(wasi, "fd_read", [i32, i32, i32, i32], [i32]) { _, _, _, out in out![0] = WasmEdge_ValueGenI32(8); return success }
add(wasi, "fd_seek", [i32, i64, i32, i32], [i32]) { _, _, _, out in out![0] = WasmEdge_ValueGenI32(8); return success }
add(wasi, "fd_write", [i32, i32, i32, i32], [i32]) { _, frame, args, out in
  let iovs = UInt32(bitPattern: WasmEdge_ValueGetI32(args![1])), count = UInt32(bitPattern: WasmEdge_ValueGetI32(args![2]))
  var total: UInt32 = 0
  for k in 0..<count {
    let ptr = getU32(frame, iovs + 8 * k), len = getU32(frame, iovs + 8 * k + 4)
    FileHandle.standardError.write(Data(bytes: at(frame, ptr, len), count: Int(len)))
    total += len
  }
  putU32(frame, UInt32(bitPattern: WasmEdge_ValueGetI32(args![3])), total)
  out![0] = WasmEdge_ValueGenI32(0)
  return success
}
add(wasi, "proc_exit", [i32], []) { _, _, args, _ in
  FileHandle.standardError.write("module exited with \(WasmEdge_ValueGetI32(args![0]))\n".data(using: .utf8)!)
  return terminate
}
add(wasi, "sched_yield", [], [i32]) { _, _, _, out in out![0] = WasmEdge_ValueGenI32(0); return success }
check(WasmEdge_ExecutorRegisterImport(executor, store, wasi), "register wasi_snapshot_preview1")
let threads = WasmEdge_ModuleInstanceCreate(name("wasi"))
add(threads, "thread-spawn", [i32], [i32]) { _, _, _, out in out![0] = WasmEdge_ValueGenI32(-1); return success }
check(WasmEdge_ExecutorRegisterImport(executor, store, threads), "register wasi")

var instance: OpaquePointer?
check(WasmEdge_ExecutorInstantiate(executor, &instance, store, ast), "instantiate")
@discardableResult
func call(_ fname: String, _ args: UInt32...) -> UInt32 {
  guard let fn = WasmEdge_ModuleInstanceFindFunction(instance, name(fname)) else { fail("no export \(fname)") }
  let params = args.map { WasmEdge_ValueGenI32(Int32(bitPattern: $0)) }
  var results = [WasmEdge_ValueGenI32(0)]
  let count = WasmEdge_FunctionTypeGetReturnsLength(WasmEdge_FunctionInstanceGetFunctionType(fn))
  check(WasmEdge_ExecutorInvoke(executor, fn, params, UInt32(params.count), &results, count), fname)
  return count > 0 ? UInt32(bitPattern: WasmEdge_ValueGetI32(results[0])) : 0
}
func read(_ offset: UInt32, _ length: UInt32) -> [UInt8] {
  Array(UnsafeBufferPointer(start: WasmEdge_MemoryInstanceGetPointer(memory, offset, length), count: Int(length)))
}
func write(_ offset: UInt32, _ bytes: [UInt8]) {
  WasmEdge_MemoryInstanceGetPointer(memory, offset, UInt32(bytes.count))!.update(from: bytes, count: bytes.count)
}
call("__wasm_call_ctors")  // constructors, without main: the direct invoke surface

// 5. Invoke through the module ABI.
let started = DispatchTime.now()
let req = call("plugin_alloc", UInt32(request.count))
write(req, request)
let lenPtr = call("plugin_alloc", 4)
write(lenPtr, [0, 0, 0, 0])
let res = call("plugin_invoke_stream", req, UInt32(request.count), lenPtr)
let lenBytes = read(lenPtr, 4)
let len = UInt32(lenBytes[0]) | UInt32(lenBytes[1]) << 8 | UInt32(lenBytes[2]) << 16 | UInt32(lenBytes[3]) << 24
let responseBytes = read(res, len)
call("plugin_free", req, UInt32(request.count))
call("plugin_free", lenPtr, 4)
call("plugin_free", res, len)
let millis = Double(DispatchTime.now().uptimeNanoseconds - started.uptimeNanoseconds) / 1e6

// 6. Decode the $PIV response and its $OEM outputs. Read without the verifier: the fork's Swift
// getCheckedRoot crashes on vectors of doubles (flatbuffers-fork-codegen-gaps-20261025).
var responseBuffer = ByteBuffer(bytes: responseBytes)
let piv: PIV = getRoot(byteBuffer: &responseBuffer)
guard let response = piv.RESPONSE else { fail("the module returned no $PIV response") }
if response.STATUS != .ok { fail("propagate \(response.STATUS): \(response.ERROR_CODE ?? "") \(response.ERROR_MESSAGE ?? "")") }
let arena = Array(response.PAYLOAD_ARENA)
print("SDN-AP Swift example: module \(digest.prefix(12)), runtime WasmEdge \(String(cString: WasmEdge_VersionGet())) (C API)")
var blob: [UInt8] = []
for (k, tab) in response.OUTPUTS.enumerated() {
  let payload = Array(arena[Int(tab.OFFSET)..<Int(tab.OFFSET + tab.SIZE)])
  withUnsafeBytes(of: UInt32(payload.count).littleEndian) { blob.append(contentsOf: $0) }
  blob.append(contentsOf: payload)
  var payloadBuffer = ByteBuffer(bytes: payload)
  let oem: OEM = getRoot(byteBuffer: &payloadBuffer)
  let block = oem.EPHEMERIS_DATA_BLOCK[0]
  let lines = block.EPHEMERIS_DATA_LINES
  let last = lines[lines.count - 1]
  let r = (last.X * last.X + last.Y * last.Y + last.Z * last.Z).squareRoot()
  print(String(format: "  %@ %d: %d states %@ to %@, last |r| %.6f km", tab.PORT_ID ?? "", k, lines.count, block.START_TIME ?? "", block.STOP_TIME ?? "", r))
}
try FileManager.default.createDirectory(atPath: outDir, withIntermediateDirectories: true)
let path = "\(outDir)/sw.oem"
FileManager.default.createFile(atPath: path, contents: Data(blob))
print(String(format: "  wrote %@: %d bytes, sha256 %@, propagate %.1f ms", path, blob.count, hex(SHA256.hash(data: Data(blob))), millis))
