// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// SDN-AP from Dart. Builds three $OCM element sets and a $PCF configuration with
// the Space Data Standards Dart binding, wraps them in a $PIV invoke request,
// runs the module's `propagate` method through the module ABI (plugin_alloc,
// plugin_invoke_stream, plugin_free) on WasmEdge through dart:ffi and its C API,
// and decodes the $OEM ephemerides it returns.
//
//   dart run bin/main.dart [module.wasm] [out-dir]
//
// Writes <out-dir>/dart.oem: every $OEM the module returned, in order, each as a
// size-prefixed FlatBuffer (a little-endian uint32 length, then the bytes).
import 'dart:ffi';
import 'dart:io';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:crypto/crypto.dart';
import 'package:ffi/ffi.dart';
import 'package:flat_buffers/flat_buffers.dart' as fb;

import 'package:spacedatastandards/ATM/main_generated.dart';
import 'package:spacedatastandards/MET/main_generated.dart';
import 'package:spacedatastandards/OCM/main_generated.dart';
import 'package:spacedatastandards/OEM/main_generated.dart';
import 'package:spacedatastandards/PCF/main_generated.dart';
import 'package:spacedatastandards/PIV/main_generated.dart';
import 'package:spacedatastandards/RFM/main_generated.dart';
import 'package:spacedatastandards/TAB/main_generated.dart';

// SDN-AP 0.7.27, the loadable module (its signed file, the dist of the modules repository, is SHA-256 fe64e81569ce4d5ee8209765d653031020708c03eca2c605ab178758c59d83a7).
const moduleSha256 = '8615000785510a162c9922072e81bab5bd1050b563a84752fd98fc092856056c';

// 1. Inputs: three synthetic element sets and one configuration.
class ElementSet {
  const ElementSet(this.norad, this.name, this.theory, this.meanMotion, this.ecc, this.inc, this.raan, this.argp,
      this.meanAnomaly, this.drag, this.dragRate);
  final int norad;
  final String name;
  final meanElementSource theory;
  final double meanMotion, ecc, inc, raan, argp, meanAnomaly; // rev/day, -, deg
  final double drag, dragRate; // SGP4XP: BTERM and AGOM, m^2/kg; SGP4: BSTAR (1/earth radii) and MEAN_MOTION_DDOT (rev/day^3)
}

const sets = [
  ElementSet(90001, 'SDN-AP EXAMPLE LEO', meanElementSource.SGP4XP, 15.2, 0.001, 51.6, 120.0, 90.0, 30.0, 0.01, 0.01),
  ElementSet(90002, 'SDN-AP EXAMPLE GEO', meanElementSource.SGP4XP, 1.0027, 0.0003, 0.05, 80.0, 10.0, 200.0, 0.001, 0.02),
  ElementSet(90003, 'SDN-AP EXAMPLE HEO', meanElementSource.SGP4, 2.006, 0.72, 63.4, 30.0, 270.0, 10.0, 0.00001, 0.0),
];
const epoch = '2026-10-20T12:00:00.000000';

// One $OCM per set, its whole input: the mean elements with their theory written, the forces the theory flies
// (SGP4XP: Jacchia 1970 on the theory's own flux model, no density correction, no gravity terms, EGM-96, Brouwer mean
// motion; SGP4: WGS-72, BSTAR drag with no drag weather, Kozai mean motion), the NORAD number, TEME of date. The Dart
// builder writes every value it is given, MEAN_ELEMENT_THEORY included, whatever the field's default.
Uint8List ocmBytes(ElementSet s) {
  final xp = s.theory == meanElementSource.SGP4XP;
  final b = fb.Builder(initialSize: 1024);
  final ep = b.writeString(epoch);
  final mean = OCMMeanElementsBuilder(b)..begin();
  mean.addMeanElementTheory(s.theory);
  mean.addEpochOffset(ep);
  mean.addMeanMotion(s.meanMotion);
  mean.addEccentricity(s.ecc);
  mean.addInclination(s.inc);
  mean.addRaOfAscNode(s.raan);
  mean.addArgOfPericenter(s.argp);
  mean.addMeanAnomaly(s.meanAnomaly);
  if (xp) {
    mean.addBterm(s.drag);
    mean.addAgom(s.dragRate);
  } else {
    mean.addBstar(s.drag);
    mean.addMeanMotionDdot(s.dragRate);
  }
  final meanElements = mean.finish();
  int? atmosphere;
  if (xp) {
    final atm = ATMBuilder(b)..begin();
    atm.addModel(AtmosphericModelFamily.JXX);
    atm.addYear(1970);
    atmosphere = atm.finish();
  }
  final gravity = b.writeString(xp ? 'EGM-96' : 'WGS-72');
  final perturbation = PerturbationsBuilder(b)..begin();
  if (xp) {
    perturbation.addAtmosphericModelOffset(atmosphere);
    perturbation.addWeatherSource(pcfWeatherSource.THEORY_FLUX_MODEL);
    perturbation.addDensityCorrection(pcfDensityCorrection.NONE);
    perturbation.addMaximumTesseralDegree(0);
    perturbation.addMaximumZonalDegree(0);
  } else {
    perturbation.addWeatherSource(pcfWeatherSource.NONE);
  }
  perturbation.addGravityModelOffset(gravity);
  final perturbations = perturbation.finish();
  final name = b.writeString(s.name);
  final meta = MetadataBuilder(b)..begin();
  meta.addObjectNameOffset(name);
  meta.addNoradCatId(s.norad);
  final metadata = meta.finish();
  final teme = CelestialFrameWrapperBuilder(b)..begin();
  teme.addFrame(CelestialFrame.TEMEOFDATE);
  final temeOffset = teme.finish();
  final frame = RFMBuilder(b)..begin();
  frame.addReferenceFrameType(RFMUnionTypeId.CelestialFrameWrapper);
  frame.addReferenceFrameOffset(temeOffset);
  final frameOffset = frame.finish();
  final averaging = b.writeString(xp ? 'BROUWER' : 'KOZAI');
  final ocm = OCMBuilder(b)..begin();
  ocm.addMetadataOffset(metadata);
  ocm.addPerturbationsOffset(perturbations);
  ocm.addTrajRefFrameOffset(frameOffset);
  ocm.addOrbAveragingOffset(averaging);
  ocm.addMeanElementsOffset(meanElements);
  b.finish(ocm.finish(), r'$OCM');
  return Uint8List.fromList(b.buffer);
}

// THEORY UNSPECIFIED: each set runs under its own MEAN_ELEMENT_THEORY. One day from each
// epoch (the default span) at 600 s steps, in TEME. No FORCES: each record states its own.
Uint8List pcfBytes() {
  final b = fb.Builder(initialSize: 256);
  final id = b.writeString('sdn-ap-example');
  final output = PCFOutputBuilder(b)..begin();
  output.addFrame(pcfOutputFrame.TEME);
  output.addStepSeconds(600.0);
  final outputOffset = output.finish();
  final pcf = PCFBuilder(b)..begin();
  pcf.addConfigurationIdOffset(id);
  pcf.addTheory(pcfTheory.UNSPECIFIED);
  pcf.addOutputOffset(outputOffset);
  b.finish(pcf.finish(), r'$PCF');
  return Uint8List.fromList(b.buffer);
}

// 2. The $PIV request: one TAB frame per input, the payloads in one arena, each on an
// 8-byte boundary (the arena itself is 8-aligned, so every payload is too).
class Frame {
  const Frame(this.port, this.schema, this.ident, this.root, this.payload);
  final String port, schema, ident, root;
  final Uint8List payload;
}

const align = 8;
int roundUp(int n) => (n + align - 1) ~/ align * align;

Uint8List pivRequest(String method, List<Frame> frames) {
  final b = fb.Builder(initialSize: 4096);
  final offsets = <int>[];
  var size = 0;
  for (final f in frames) {
    offsets.add(roundUp(size));
    size = offsets.last + f.payload.length;
  }
  final arena = Uint8List(roundUp(size));
  for (var k = 0; k < frames.length; k++) {
    arena.setRange(offsets[k], offsets[k] + frames[k].payload.length, frames[k].payload);
  }
  // The builder aligns a byte list to 4 only: 8 zero bytes first put its tail on an 8-byte
  // boundary, so the list (a multiple of 8 long) starts on one.
  b.putUint64(0);
  final arenaVector = b.writeListUint8(arena);
  final tabs = <int>[];
  for (var k = 0; k < frames.length; k++) {
    final f = frames[k];
    final port = b.writeString(f.port);
    final schema = b.writeString(f.schema);
    final ident = b.writeString(f.ident);
    final root = b.writeString(f.root);
    final typeRef = FlatBufferTypeRefBuilder(b)..begin();
    typeRef.addSchemaNameOffset(schema);
    typeRef.addFileIdentifierOffset(ident);
    typeRef.addRootTypeOffset(root);
    typeRef.addWireFormat(payloadWireFormat.FLATBUFFER);
    final typeRefOffset = typeRef.finish();
    final tab = TABBuilder(b)..begin();
    tab.addOffset(offsets[k]);
    tab.addSize(f.payload.length);
    tab.addAlignment(align);
    tab.addWireFormat(payloadWireFormat.FLATBUFFER);
    tab.addTypeRefOffset(typeRefOffset);
    tab.addPortIdOffset(port);
    tabs.add(tab.finish());
  }
  final inputs = b.writeList(tabs);
  final methodId = b.writeString(method);
  final request = PIVRequestBuilder(b)..begin();
  request.addMethodIdOffset(methodId);
  request.addInputsOffset(inputs);
  request.addPayloadArenaOffset(arenaVector);
  final requestOffset = request.finish();
  final piv = PIVBuilder(b)..begin();
  piv.addRequestOffset(requestOffset);
  b.finish(piv.finish(), r'$PIV');
  return Uint8List.fromList(b.buffer);
}

// 4. The host: WasmEdge's C API through dart:ffi. A shared memory, nine WASI preview1 calls
// and wasi.thread-spawn. The propagate path calls none of the WASI functions; fd_write
// forwards diagnostics to stderr, the rest report EBADF. thread-spawn refuses: the module runs
// single-threaded. WasmEdge_Result (one uint32_t) is declared as Uint32.
final class WasmEdgeString extends Struct {
  @Uint32()
  external int length;
  external Pointer<Utf8> buf;
}

final class WasmEdgeLimit extends Struct {
  @Bool()
  external bool hasMax;
  @Bool()
  external bool shared;
  @Uint32()
  external int min;
  @Uint32()
  external int max;
}

final class WasmEdgeValType extends Struct {
  @Uint64()
  external int data;
}

/// WasmEdge_Value: a uint128_t value (16-byte aligned) and its type, 32 bytes in all.
final class WasmEdgeValue extends Struct {
  @Uint64()
  external int lo;
  @Uint64()
  external int hi;
  external WasmEdgeValType type;
  @Uint64()
  external int padding;
}

typedef HostFn = Uint32 Function(Pointer<Void>, Pointer<Void>, Pointer<WasmEdgeValue>, Pointer<WasmEdgeValue>);

final String wasmedgeDir = Platform.environment['WASMEDGE_DIR'] ?? '${Platform.environment['HOME']}/.wasmedge';
final lib = DynamicLibrary.open('$wasmedgeDir/lib/${Platform.isMacOS ? 'libwasmedge.dylib' : 'libwasmedge.so'}');
final versionGet = lib.lookupFunction<Pointer<Utf8> Function(), Pointer<Utf8> Function()>('WasmEdge_VersionGet');
final configureCreate = lib.lookupFunction<Pointer<Void> Function(), Pointer<Void> Function()>('WasmEdge_ConfigureCreate');
final configureAddProposal = lib.lookupFunction<Void Function(Pointer<Void>, Int32), void Function(Pointer<Void>, int)>('WasmEdge_ConfigureAddProposal');
final loaderCreate = lib.lookupFunction<Pointer<Void> Function(Pointer<Void>), Pointer<Void> Function(Pointer<Void>)>('WasmEdge_LoaderCreate');
final loaderParse = lib.lookupFunction<Uint32 Function(Pointer<Void>, Pointer<Pointer<Void>>, Pointer<Uint8>, Uint32), int Function(Pointer<Void>, Pointer<Pointer<Void>>, Pointer<Uint8>, int)>('WasmEdge_LoaderParseFromBuffer');
final validatorCreate = lib.lookupFunction<Pointer<Void> Function(Pointer<Void>), Pointer<Void> Function(Pointer<Void>)>('WasmEdge_ValidatorCreate');
final validatorValidate = lib.lookupFunction<Uint32 Function(Pointer<Void>, Pointer<Void>), int Function(Pointer<Void>, Pointer<Void>)>('WasmEdge_ValidatorValidate');
final executorCreate = lib.lookupFunction<Pointer<Void> Function(Pointer<Void>, Pointer<Void>), Pointer<Void> Function(Pointer<Void>, Pointer<Void>)>('WasmEdge_ExecutorCreate');
final storeCreate = lib.lookupFunction<Pointer<Void> Function(), Pointer<Void> Function()>('WasmEdge_StoreCreate');
final stringCreate = lib.lookupFunction<WasmEdgeString Function(Pointer<Utf8>), WasmEdgeString Function(Pointer<Utf8>)>('WasmEdge_StringCreateByCString');
final moduleCreate = lib.lookupFunction<Pointer<Void> Function(WasmEdgeString), Pointer<Void> Function(WasmEdgeString)>('WasmEdge_ModuleInstanceCreate');
final memoryTypeCreate = lib.lookupFunction<Pointer<Void> Function(WasmEdgeLimit), Pointer<Void> Function(WasmEdgeLimit)>('WasmEdge_MemoryTypeCreate');
final memoryCreate = lib.lookupFunction<Pointer<Void> Function(Pointer<Void>), Pointer<Void> Function(Pointer<Void>)>('WasmEdge_MemoryInstanceCreate');
final memoryPointer = lib.lookupFunction<Pointer<Uint8> Function(Pointer<Void>, Uint32, Uint32), Pointer<Uint8> Function(Pointer<Void>, int, int)>('WasmEdge_MemoryInstanceGetPointer');
final frameMemory = lib.lookupFunction<Pointer<Void> Function(Pointer<Void>, Uint32), Pointer<Void> Function(Pointer<Void>, int)>('WasmEdge_CallingFrameGetMemoryInstance');
final moduleAddMemory = lib.lookupFunction<Void Function(Pointer<Void>, WasmEdgeString, Pointer<Void>), void Function(Pointer<Void>, WasmEdgeString, Pointer<Void>)>('WasmEdge_ModuleInstanceAddMemory');
final valTypeI32 = lib.lookupFunction<WasmEdgeValType Function(), WasmEdgeValType Function()>('WasmEdge_ValTypeGenI32');
final valTypeI64 = lib.lookupFunction<WasmEdgeValType Function(), WasmEdgeValType Function()>('WasmEdge_ValTypeGenI64');
final functionTypeCreate = lib.lookupFunction<Pointer<Void> Function(Pointer<WasmEdgeValType>, Uint32, Pointer<WasmEdgeValType>, Uint32), Pointer<Void> Function(Pointer<WasmEdgeValType>, int, Pointer<WasmEdgeValType>, int)>('WasmEdge_FunctionTypeCreate');
final functionCreate = lib.lookupFunction<Pointer<Void> Function(Pointer<Void>, Pointer<NativeFunction<HostFn>>, Pointer<Void>, Uint64), Pointer<Void> Function(Pointer<Void>, Pointer<NativeFunction<HostFn>>, Pointer<Void>, int)>('WasmEdge_FunctionInstanceCreate');
final moduleAddFunction = lib.lookupFunction<Void Function(Pointer<Void>, WasmEdgeString, Pointer<Void>), void Function(Pointer<Void>, WasmEdgeString, Pointer<Void>)>('WasmEdge_ModuleInstanceAddFunction');
final registerImport = lib.lookupFunction<Uint32 Function(Pointer<Void>, Pointer<Void>, Pointer<Void>), int Function(Pointer<Void>, Pointer<Void>, Pointer<Void>)>('WasmEdge_ExecutorRegisterImport');
final instantiate = lib.lookupFunction<Uint32 Function(Pointer<Void>, Pointer<Pointer<Void>>, Pointer<Void>, Pointer<Void>), int Function(Pointer<Void>, Pointer<Pointer<Void>>, Pointer<Void>, Pointer<Void>)>('WasmEdge_ExecutorInstantiate');
final findFunction = lib.lookupFunction<Pointer<Void> Function(Pointer<Void>, WasmEdgeString), Pointer<Void> Function(Pointer<Void>, WasmEdgeString)>('WasmEdge_ModuleInstanceFindFunction');
final functionType = lib.lookupFunction<Pointer<Void> Function(Pointer<Void>), Pointer<Void> Function(Pointer<Void>)>('WasmEdge_FunctionInstanceGetFunctionType');
final returnsLength = lib.lookupFunction<Uint32 Function(Pointer<Void>), int Function(Pointer<Void>)>('WasmEdge_FunctionTypeGetReturnsLength');
final invoke = lib.lookupFunction<Uint32 Function(Pointer<Void>, Pointer<Void>, Pointer<WasmEdgeValue>, Uint32, Pointer<WasmEdgeValue>, Uint32), int Function(Pointer<Void>, Pointer<Void>, Pointer<WasmEdgeValue>, int, Pointer<WasmEdgeValue>, int)>('WasmEdge_ExecutorInvoke');
final resultMessage = lib.lookupFunction<Pointer<Utf8> Function(Uint32), Pointer<Utf8> Function(int)>('WasmEdge_ResultGetMessage');

final i32 = valTypeI32();
final i64 = valTypeI64();
const ebadf = 8;

void check(int result, String what) {
  if (result != 0) throw StateError('$what: ${resultMessage(result).toDartString()}');
}

WasmEdgeString name(String s) => stringCreate(s.toNativeUtf8());
Pointer<Uint8> at(Pointer<Void> frame, int offset, int length) => memoryPointer(frameMemory(frame, 0), offset, length);
int u32(Pointer<Void> frame, int offset) => at(frame, offset, 4).cast<Uint32>().value;
void putU32(Pointer<Void> frame, int offset, int value) => at(frame, offset, 4).cast<Uint32>().value = value;
int ret(Pointer<WasmEdgeValue> out, int value) {
  out.ref.lo = value & 0xffffffff;
  out.ref.hi = 0;
  out.ref.type.data = i32.data;
  return 0;
}

int argsGet(Pointer<Void> d, Pointer<Void> f, Pointer<WasmEdgeValue> a, Pointer<WasmEdgeValue> r) => ret(r, 0);
int argsSizesGet(Pointer<Void> d, Pointer<Void> f, Pointer<WasmEdgeValue> a, Pointer<WasmEdgeValue> r) {
  putU32(f, a[0].lo, 0);
  putU32(f, a[1].lo, 0);
  return ret(r, 0);
}
int badf(Pointer<Void> d, Pointer<Void> f, Pointer<WasmEdgeValue> a, Pointer<WasmEdgeValue> r) => ret(r, ebadf);
int fdWrite(Pointer<Void> d, Pointer<Void> f, Pointer<WasmEdgeValue> a, Pointer<WasmEdgeValue> r) {
  var total = 0;
  for (var k = 0; k < a[2].lo; k++) {
    final ptr = u32(f, a[1].lo + 8 * k), len = u32(f, a[1].lo + 8 * k + 4);
    stderr.add(at(f, ptr, len).asTypedList(len));
    total += len;
  }
  putU32(f, a[3].lo, total);
  return ret(r, 0);
}
int procExit(Pointer<Void> d, Pointer<Void> f, Pointer<WasmEdgeValue> a, Pointer<WasmEdgeValue> r) {
  stderr.writeln('module exited with ${a[0].lo}');
  return 1; // WasmEdge_Result_Terminate
}
int schedYield(Pointer<Void> d, Pointer<Void> f, Pointer<WasmEdgeValue> a, Pointer<WasmEdgeValue> r) => ret(r, 0);
int threadSpawn(Pointer<Void> d, Pointer<Void> f, Pointer<WasmEdgeValue> a, Pointer<WasmEdgeValue> r) => ret(r, -1);

void add(Pointer<Void> module, String fname, List<WasmEdgeValType> params, List<WasmEdgeValType> results, Pointer<NativeFunction<HostFn>> fn) {
  final p = calloc<WasmEdgeValType>(math.max(1, params.length)), q = calloc<WasmEdgeValType>(math.max(1, results.length));
  for (var k = 0; k < params.length; k++) p[k].data = params[k].data;
  for (var k = 0; k < results.length; k++) q[k].data = results[k].data;
  moduleAddFunction(module, name(fname), functionCreate(functionTypeCreate(p, params.length, q, results.length), fn, nullptr, 0));
}

void main(List<String> args) {
  final wasmPath = args.isNotEmpty ? args[0] : '../module/sdn-ap.wasm';
  final outDir = args.length > 1 ? args[1] : '../out';
  final frames = [
    for (final s in sets) Frame('ocm', 'OCM.fbs', r'$OCM', 'OCM', ocmBytes(s)),
    Frame('configuration', 'PCF.fbs', r'$PCF', 'PCF', pcfBytes()),
  ];
  final request = pivRequest('propagate', frames);

  // 3. Load the pinned module and check its SHA-256.
  final wasm = File(wasmPath).readAsBytesSync();
  final digest = sha256.convert(wasm).toString();
  if (digest != moduleSha256) throw StateError('module sha256 $digest, expected $moduleSha256');

  final conf = configureCreate();
  configureAddProposal(conf, 16); // WasmEdge_Proposal_Threads
  final loader = loaderCreate(conf), validator = validatorCreate(conf);
  final executor = executorCreate(conf, nullptr), store = storeCreate();
  final ast = calloc<Pointer<Void>>();
  final bytes = calloc<Uint8>(wasm.length)..asTypedList(wasm.length).setAll(0, wasm);
  check(loaderParse(loader, ast, bytes, wasm.length), 'parse');
  check(validatorValidate(validator, ast.value), 'validate');

  final env = moduleCreate(name('env'));
  final limit = calloc<WasmEdgeLimit>()
    ..ref.hasMax = true
    ..ref.shared = true
    ..ref.min = 32
    ..ref.max = 32768;
  final memory = memoryCreate(memoryTypeCreate(limit.ref));
  moduleAddMemory(env, name('memory'), memory);
  check(registerImport(executor, store, env), 'register env');
  final wasi = moduleCreate(name('wasi_snapshot_preview1'));
  add(wasi, 'args_get', [i32, i32], [i32], Pointer.fromFunction<HostFn>(argsGet, 1));
  add(wasi, 'args_sizes_get', [i32, i32], [i32], Pointer.fromFunction<HostFn>(argsSizesGet, 1));
  add(wasi, 'fd_close', [i32], [i32], Pointer.fromFunction<HostFn>(badf, 1));
  add(wasi, 'fd_fdstat_get', [i32, i32], [i32], Pointer.fromFunction<HostFn>(badf, 1));
  add(wasi, 'fd_read', [i32, i32, i32, i32], [i32], Pointer.fromFunction<HostFn>(badf, 1));
  add(wasi, 'fd_seek', [i32, i64, i32, i32], [i32], Pointer.fromFunction<HostFn>(badf, 1));
  add(wasi, 'fd_write', [i32, i32, i32, i32], [i32], Pointer.fromFunction<HostFn>(fdWrite, 1));
  add(wasi, 'proc_exit', [i32], [], Pointer.fromFunction<HostFn>(procExit, 1));
  add(wasi, 'sched_yield', [], [i32], Pointer.fromFunction<HostFn>(schedYield, 1));
  check(registerImport(executor, store, wasi), 'register wasi_snapshot_preview1');
  final threads = moduleCreate(name('wasi'));
  add(threads, 'thread-spawn', [i32], [i32], Pointer.fromFunction<HostFn>(threadSpawn, 1));
  check(registerImport(executor, store, threads), 'register wasi');
  final instance = calloc<Pointer<Void>>();
  check(instantiate(executor, instance, store, ast.value), 'instantiate');

  int call(String fname, [List<int> values = const []]) {
    final fn = findFunction(instance.value, name(fname));
    if (fn == nullptr) throw StateError('no export $fname');
    final params = calloc<WasmEdgeValue>(math.max(1, values.length)), results = calloc<WasmEdgeValue>(1);
    for (var k = 0; k < values.length; k++) {
      params[k].lo = values[k] & 0xffffffff;
      params[k].type.data = i32.data;
    }
    final count = returnsLength(functionType(fn));
    check(invoke(executor, fn, params, values.length, results, count), fname);
    final value = count > 0 ? results[0].lo & 0xffffffff : 0;
    calloc.free(params);
    calloc.free(results);
    return value;
  }

  Uint8List read(int offset, int length) => Uint8List.fromList(memoryPointer(memory, offset, length).asTypedList(length));
  void write(int offset, List<int> data) => memoryPointer(memory, offset, data.length).asTypedList(data.length).setAll(0, data);
  call('__wasm_call_ctors'); // constructors, without main: the direct invoke surface

  // 5. Invoke through the module ABI.
  final watch = Stopwatch()..start();
  final req = call('plugin_alloc', [request.length]);
  write(req, request);
  final lenPtr = call('plugin_alloc', [4]);
  write(lenPtr, [0, 0, 0, 0]);
  final res = call('plugin_invoke_stream', [req, request.length, lenPtr]);
  final len = ByteData.sublistView(read(lenPtr, 4)).getUint32(0, Endian.little);
  final responseBytes = read(res, len);
  call('plugin_free', [req, request.length]);
  call('plugin_free', [lenPtr, 4]);
  call('plugin_free', [res, len]);
  final millis = watch.elapsedMicroseconds / 1000.0;

  // 6. Decode the $PIV response and its $OEM outputs.
  final response = PIV(responseBytes).RESPONSE;
  if (response == null) throw StateError('the module returned no \$PIV response');
  if (response.STATUS != pivStatus.OK) throw StateError('propagate ${response.STATUS}: ${response.ERROR_CODE} ${response.ERROR_MESSAGE}');
  final arena = Uint8List.fromList(response.PAYLOAD_ARENA ?? const []);
  print('SDN-AP Dart example: module ${digest.substring(0, 12)}, runtime WasmEdge ${versionGet().toDartString()} (C API through dart:ffi, Dart ${Platform.version.split(' ').first})');
  final blob = BytesBuilder();
  final outputs = response.OUTPUTS ?? const [];
  for (var k = 0; k < outputs.length; k++) {
    final tab = outputs[k];
    final payload = Uint8List.sublistView(arena, tab.OFFSET, tab.OFFSET + tab.SIZE);
    blob.add((ByteData(4)..setUint32(0, payload.length, Endian.little)).buffer.asUint8List());
    blob.add(payload);
    final block = OEM(payload).EPHEMERIS_DATA_BLOCK![0];
    final lines = block.EPHEMERIS_DATA_LINES!;
    final last = lines[lines.length - 1];
    final r = math.sqrt(last.X * last.X + last.Y * last.Y + last.Z * last.Z);
    print('  ${tab.PORT_ID} $k: ${lines.length} states ${block.START_TIME} to ${block.STOP_TIME}, last |r| ${r.toStringAsFixed(6)} km');
  }
  Directory(outDir).createSync(recursive: true);
  final path = '$outDir/dart.oem';
  final out = blob.toBytes();
  File(path).writeAsBytesSync(out);
  print('  wrote $path: ${out.length} bytes, sha256 ${sha256.convert(out)}, propagate ${millis.toStringAsFixed(1)} ms');
}
