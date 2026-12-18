// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// SDN-AP from C++. Builds three $OCM element sets and a $PCF configuration with
// the Space Data Standards C++ binding, wraps them in a $PIV invoke request,
// runs the module's `propagate` method through the module ABI (plugin_alloc,
// plugin_invoke_stream, plugin_free) on WasmEdge through its C API, and decodes
// the $OEM ephemerides it returns.
//
//   build/sdn-ap-example [module.wasm] [out-dir]
//
// Writes <out-dir>/cpp.oem: every $OEM the module returned, in order, each as a
// size-prefixed FlatBuffer (a little-endian uint32 length, then the bytes).
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <stdexcept>
#include <string>
#include <vector>

#include <flatbuffers/flatbuffers.h>
#include <wasmedge/wasmedge.h>

#include "OCM/main_generated.h"
#include "OEM/main_generated.h"
#include "PCF/main_generated.h"
#include "PIV/main_generated.h"
#include "sha256.hpp"

// SDN-AP 0.7.25, the loadable module (its signed file, the dist of the modules repository, is SHA-256 d13cc91369610f1fc75a08e33fe4008ca81359faed65009ebd674612f15271b9).
static const char *kModuleSha256 = "0e12afe4130d4d165c6f52deef481f91e23ba94dab0cae45d8c3662010fba2fb";

// 1. Inputs: three synthetic element sets and one configuration.
struct ElementSet {
  uint32_t norad;
  const char *name;
  meanElementSource theory;
  double mean_motion, ecc, inc, raan, argp, mean_anomaly;  // rev/day, -, deg
  double drag, drag_rate;  // SGP4XP: BTERM and AGOM, m^2/kg; SGP4: BSTAR (1/earth radii) and MEAN_MOTION_DDOT (rev/day^3)
};
static const ElementSet kSets[] = {
    {90001, "SDN-AP EXAMPLE LEO", meanElementSource_SGP4XP, 15.2, 0.001, 51.6, 120.0, 90.0, 30.0, 0.01, 0.01},
    {90002, "SDN-AP EXAMPLE GEO", meanElementSource_SGP4XP, 1.0027, 0.0003, 0.05, 80.0, 10.0, 200.0, 0.001, 0.02},
    {90003, "SDN-AP EXAMPLE HEO", meanElementSource_SGP4, 2.006, 0.72, 63.4, 30.0, 270.0, 10.0, 0.00001, 0.0},
};
static const char *kEpoch = "2026-10-20T12:00:00.000000";

static std::vector<uint8_t> finished(flatbuffers::FlatBufferBuilder &b) {
  return std::vector<uint8_t>(b.GetBufferPointer(), b.GetBufferPointer() + b.GetSize());
}

// One $OCM per set, its whole input: the mean elements with their theory written, the forces the theory flies
// (SGP4XP: Jacchia 1970 on the theory's own flux model, no density correction, no gravity terms, EGM-96, Brouwer mean
// motion; SGP4: WGS-72, BSTAR drag with no drag weather, Kozai mean motion), the NORAD number, TEME of date.
static std::vector<uint8_t> ocm_bytes(const ElementSet &s) {
  const bool xp = s.theory == meanElementSource_SGP4XP;
  flatbuffers::FlatBufferBuilder b(1024);
  auto epoch = b.CreateString(kEpoch);
  OCMMeanElementsBuilder mean(b);
  mean.add_MEAN_ELEMENT_THEORY(s.theory);
  mean.add_EPOCH(epoch);
  mean.add_MEAN_MOTION(s.mean_motion);
  mean.add_ECCENTRICITY(s.ecc);
  mean.add_INCLINATION(s.inc);
  mean.add_RA_OF_ASC_NODE(s.raan);
  mean.add_ARG_OF_PERICENTER(s.argp);
  mean.add_MEAN_ANOMALY(s.mean_anomaly);
  if (xp) {
    mean.add_BTERM(s.drag);
    mean.add_AGOM(s.drag_rate);
  } else {
    mean.add_BSTAR(s.drag);
    mean.add_MEAN_MOTION_DDOT(s.drag_rate);
  }
  auto mean_elements = mean.Finish();
  auto atmosphere = xp ? CreateATM(b, AtmosphericModelFamily_JXX, 1970) : flatbuffers::Offset<ATM>();
  auto gravity = b.CreateString(xp ? "EGM-96" : "WGS-72");
  PerturbationsBuilder perturbation(b);
  if (xp) {
    perturbation.add_ATMOSPHERIC_MODEL(atmosphere);
    perturbation.add_WEATHER_SOURCE(pcfWeatherSource_THEORY_FLUX_MODEL);
    perturbation.add_DENSITY_CORRECTION(pcfDensityCorrection_NONE);
    perturbation.add_MAXIMUM_TESSERAL_DEGREE(0);
    perturbation.add_MAXIMUM_ZONAL_DEGREE(0);
  } else {
    perturbation.add_WEATHER_SOURCE(pcfWeatherSource_NONE);
  }
  perturbation.add_GRAVITY_MODEL(gravity);
  auto perturbations = perturbation.Finish();
  auto name = b.CreateString(s.name);
  MetadataBuilder meta(b);
  meta.add_OBJECT_NAME(name);
  meta.add_NORAD_CAT_ID(s.norad);
  auto metadata = meta.Finish();
  auto frame = CreateRFM(b, RFMUnion_CelestialFrameWrapper, CreateCelestialFrameWrapper(b, CelestialFrame_TEMEOFDATE).Union());
  auto averaging = b.CreateString(xp ? "BROUWER" : "KOZAI");
  OCMBuilder ocm(b);
  ocm.add_METADATA(metadata);
  ocm.add_PERTURBATIONS(perturbations);
  ocm.add_TRAJ_REF_FRAME(frame);
  ocm.add_ORB_AVERAGING(averaging);
  ocm.add_MEAN_ELEMENTS(mean_elements);
  FinishOCMBuffer(b, ocm.Finish());
  return finished(b);
}

// THEORY UNSPECIFIED: each set runs under its own MEAN_ELEMENT_THEORY. One day from each
// epoch (the default span) at 600 s steps, in TEME. No FORCES: each record states its own.
static std::vector<uint8_t> pcf_bytes() {
  flatbuffers::FlatBufferBuilder b(256);
  auto id = b.CreateString("sdn-ap-example");
  auto output = CreatePCFOutput(b, pcfOutputFrame_TEME, 600.0);
  PCFBuilder pcf(b);
  pcf.add_CONFIGURATION_ID(id);
  pcf.add_THEORY(pcfTheory_UNSPECIFIED);
  pcf.add_OUTPUT(output);
  FinishPCFBuffer(b, pcf.Finish());
  return finished(b);
}

// 2. The $PIV request: one TAB frame per input, the payloads in one arena, each on an
// 8-byte boundary (the arena itself is 8-aligned, so every payload is too).
struct Frame {
  const char *port, *schema, *ident, *root;
  std::vector<uint8_t> payload;
};
static const size_t kAlign = 8;
static size_t round_up(size_t n) { return (n + kAlign - 1) / kAlign * kAlign; }

static std::vector<uint8_t> piv_request(const char *method, const std::vector<Frame> &frames) {
  flatbuffers::FlatBufferBuilder b(4096);
  std::vector<size_t> offsets;
  size_t size = 0;
  for (const auto &f : frames) {
    offsets.push_back(round_up(size));
    size = offsets.back() + f.payload.size();
  }
  std::vector<uint8_t> arena(round_up(size), 0);
  for (size_t k = 0; k < frames.size(); ++k)
    std::memcpy(arena.data() + offsets[k], frames[k].payload.data(), frames[k].payload.size());
  b.ForceVectorAlignment(arena.size(), sizeof(uint8_t), kAlign);
  auto arena_vector = b.CreateVector(arena);
  std::vector<flatbuffers::Offset<TAB>> tabs;
  for (size_t k = 0; k < frames.size(); ++k) {
    const auto &f = frames[k];
    auto port = b.CreateString(f.port);
    auto type_ref = CreateFlatBufferTypeRef(b, b.CreateString(f.schema), b.CreateString(f.ident), 0,
                                            b.CreateString(f.root), 0, false, payloadWireFormat_FLATBUFFER);
    TABBuilder tab(b);
    tab.add_OFFSET(static_cast<uint32_t>(offsets[k]));
    tab.add_SIZE(static_cast<uint32_t>(f.payload.size()));
    tab.add_ALIGNMENT(kAlign);
    tab.add_WIRE_FORMAT(payloadWireFormat_FLATBUFFER);
    tab.add_TYPE_REF(type_ref);
    tab.add_PORT_ID(port);
    tabs.push_back(tab.Finish());
  }
  auto inputs = b.CreateVector(tabs);
  auto method_id = b.CreateString(method);
  PIVRequestBuilder request(b);
  request.add_METHOD_ID(method_id);
  request.add_INPUTS(inputs);
  request.add_PAYLOAD_ARENA(arena_vector);
  auto request_offset = request.Finish();
  PIVBuilder piv(b);
  piv.add_REQUEST(request_offset);
  FinishPIVBuffer(b, piv.Finish());
  return finished(b);
}

// 4. The host: a shared memory, nine WASI preview1 calls and wasi.thread-spawn. The
// propagate path calls none of the WASI functions; fd_write forwards diagnostics to
// stderr, the rest report EBADF. thread-spawn refuses: the module runs single-threaded.
static const int32_t kEbadf = 8;

static uint8_t *at(const WasmEdge_CallingFrameContext *frame, uint32_t offset, uint32_t length) {
  return WasmEdge_MemoryInstanceGetPointer(WasmEdge_CallingFrameGetMemoryInstance(frame, 0), offset, length);
}
static void put_u32(uint8_t *p, uint32_t v) { std::memcpy(p, &v, 4); }
static uint32_t get_u32(const uint8_t *p) {
  uint32_t v;
  std::memcpy(&v, p, 4);
  return v;
}

static WasmEdge_Result ret_i32(WasmEdge_Value *out, int32_t v) {
  out[0] = WasmEdge_ValueGenI32(v);
  return WasmEdge_Result_Success;
}
static WasmEdge_Result args_get(void *, const WasmEdge_CallingFrameContext *, const WasmEdge_Value *, WasmEdge_Value *out) {
  return ret_i32(out, 0);
}
static WasmEdge_Result args_sizes_get(void *, const WasmEdge_CallingFrameContext *f, const WasmEdge_Value *in, WasmEdge_Value *out) {
  put_u32(at(f, WasmEdge_ValueGetI32(in[0]), 4), 0);
  put_u32(at(f, WasmEdge_ValueGetI32(in[1]), 4), 0);
  return ret_i32(out, 0);
}
static WasmEdge_Result ebadf(void *, const WasmEdge_CallingFrameContext *, const WasmEdge_Value *, WasmEdge_Value *out) {
  return ret_i32(out, kEbadf);
}
static WasmEdge_Result fd_write(void *, const WasmEdge_CallingFrameContext *f, const WasmEdge_Value *in, WasmEdge_Value *out) {
  const uint32_t iovs = WasmEdge_ValueGetI32(in[1]), count = WasmEdge_ValueGetI32(in[2]);
  uint32_t total = 0;
  for (uint32_t k = 0; k < count; ++k) {
    const uint8_t *iov = at(f, iovs + 8 * k, 8);
    const uint32_t ptr = get_u32(iov), len = get_u32(iov + 4);
    std::fwrite(at(f, ptr, len), 1, len, stderr);
    total += len;
  }
  put_u32(at(f, WasmEdge_ValueGetI32(in[3]), 4), total);
  return ret_i32(out, 0);
}
static WasmEdge_Result proc_exit(void *, const WasmEdge_CallingFrameContext *, const WasmEdge_Value *in, WasmEdge_Value *) {
  std::fprintf(stderr, "module exited with %d\n", WasmEdge_ValueGetI32(in[0]));
  return WasmEdge_Result_Terminate;
}
static WasmEdge_Result sched_yield(void *, const WasmEdge_CallingFrameContext *, const WasmEdge_Value *, WasmEdge_Value *out) {
  return ret_i32(out, 0);
}
static WasmEdge_Result thread_spawn(void *, const WasmEdge_CallingFrameContext *, const WasmEdge_Value *, WasmEdge_Value *out) {
  return ret_i32(out, -1);
}

static void check(WasmEdge_Result result, const char *what) {
  if (!WasmEdge_ResultOK(result)) throw std::runtime_error(std::string(what) + ": " + WasmEdge_ResultGetMessage(result));
}

static void add_function(WasmEdge_ModuleInstanceContext *module, const char *name, WasmEdge_HostFunc_t fn,
                         std::vector<WasmEdge_ValType> params, std::vector<WasmEdge_ValType> results) {
  WasmEdge_FunctionTypeContext *type = WasmEdge_FunctionTypeCreate(params.data(), static_cast<uint32_t>(params.size()),
                                                                   results.data(), static_cast<uint32_t>(results.size()));
  WasmEdge_String n = WasmEdge_StringCreateByCString(name);
  WasmEdge_ModuleInstanceAddFunction(module, n, WasmEdge_FunctionInstanceCreate(type, fn, nullptr, 0));
  WasmEdge_StringDelete(n);
  WasmEdge_FunctionTypeDelete(type);
}

int main(int argc, char **argv) try {
  const std::string wasm_path = argc > 1 ? argv[1] : "../module/sdn-ap.wasm";
  const std::string out_dir = argc > 2 ? argv[2] : "../out";

  std::vector<Frame> frames;
  for (const auto &s : kSets) frames.push_back({"ocm", "OCM.fbs", "$OCM", "OCM", ocm_bytes(s)});
  frames.push_back({"configuration", "PCF.fbs", "$PCF", "PCF", pcf_bytes()});
  const std::vector<uint8_t> request = piv_request("propagate", frames);

  // 3. Load the pinned module and check its SHA-256.
  std::ifstream in(wasm_path, std::ios::binary);
  const std::vector<uint8_t> wasm((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
  const std::string digest = sha256_hex(wasm);
  if (digest != kModuleSha256) throw std::runtime_error("module sha256 " + digest + ", expected " + kModuleSha256);

  // 4. The runtime, with the threads proposal (shared memory, atomics).
  WasmEdge_ConfigureContext *conf = WasmEdge_ConfigureCreate();
  WasmEdge_ConfigureAddProposal(conf, WasmEdge_Proposal_Threads);
  WasmEdge_LoaderContext *loader = WasmEdge_LoaderCreate(conf);
  WasmEdge_ValidatorContext *validator = WasmEdge_ValidatorCreate(conf);
  WasmEdge_ExecutorContext *exec = WasmEdge_ExecutorCreate(conf, nullptr);
  WasmEdge_StoreContext *store = WasmEdge_StoreCreate();
  WasmEdge_ASTModuleContext *ast = nullptr;
  check(WasmEdge_LoaderParseFromBuffer(loader, &ast, wasm.data(), static_cast<uint32_t>(wasm.size())), "parse");
  check(WasmEdge_ValidatorValidate(validator, ast), "validate");

  WasmEdge_String env_name = WasmEdge_StringCreateByCString("env");
  WasmEdge_ModuleInstanceContext *env = WasmEdge_ModuleInstanceCreate(env_name);
  WasmEdge_Limit limit = {/*HasMax*/ true, /*Shared*/ true, /*Min*/ 32, /*Max*/ 32768};
  WasmEdge_MemoryTypeContext *memory_type = WasmEdge_MemoryTypeCreate(limit);
  WasmEdge_MemoryInstanceContext *memory = WasmEdge_MemoryInstanceCreate(memory_type);
  WasmEdge_String memory_name = WasmEdge_StringCreateByCString("memory");
  WasmEdge_ModuleInstanceAddMemory(env, memory_name, memory);
  check(WasmEdge_ExecutorRegisterImport(exec, store, env), "register env");

  const WasmEdge_ValType i32 = WasmEdge_ValTypeGenI32(), i64 = WasmEdge_ValTypeGenI64();
  WasmEdge_String wasi_name = WasmEdge_StringCreateByCString("wasi_snapshot_preview1");
  WasmEdge_ModuleInstanceContext *wasi = WasmEdge_ModuleInstanceCreate(wasi_name);
  add_function(wasi, "args_get", args_get, {i32, i32}, {i32});
  add_function(wasi, "args_sizes_get", args_sizes_get, {i32, i32}, {i32});
  add_function(wasi, "fd_close", ebadf, {i32}, {i32});
  add_function(wasi, "fd_fdstat_get", ebadf, {i32, i32}, {i32});
  add_function(wasi, "fd_read", ebadf, {i32, i32, i32, i32}, {i32});
  add_function(wasi, "fd_seek", ebadf, {i32, i64, i32, i32}, {i32});
  add_function(wasi, "fd_write", fd_write, {i32, i32, i32, i32}, {i32});
  add_function(wasi, "proc_exit", proc_exit, {i32}, {});
  add_function(wasi, "sched_yield", sched_yield, {}, {i32});
  check(WasmEdge_ExecutorRegisterImport(exec, store, wasi), "register wasi_snapshot_preview1");
  WasmEdge_String threads_name = WasmEdge_StringCreateByCString("wasi");
  WasmEdge_ModuleInstanceContext *threads = WasmEdge_ModuleInstanceCreate(threads_name);
  add_function(threads, "thread-spawn", thread_spawn, {i32}, {i32});
  check(WasmEdge_ExecutorRegisterImport(exec, store, threads), "register wasi");

  WasmEdge_ModuleInstanceContext *instance = nullptr;
  check(WasmEdge_ExecutorInstantiate(exec, &instance, store, ast), "instantiate");
  auto function = [&](const char *name) {
    WasmEdge_String n = WasmEdge_StringCreateByCString(name);
    WasmEdge_FunctionInstanceContext *fn = WasmEdge_ModuleInstanceFindFunction(instance, n);
    WasmEdge_StringDelete(n);
    if (!fn) throw std::runtime_error(std::string("no export ") + name);
    return fn;
  };
  auto call = [&](const char *name, std::vector<WasmEdge_Value> args, bool returns) {
    WasmEdge_Value result = WasmEdge_ValueGenI32(0);
    check(WasmEdge_ExecutorInvoke(exec, function(name), args.data(), static_cast<uint32_t>(args.size()), &result, returns ? 1 : 0), name);
    return returns ? WasmEdge_ValueGetI32(result) : 0;
  };
  auto i32v = [](uint32_t v) { return WasmEdge_ValueGenI32(static_cast<int32_t>(v)); };
  call("__wasm_call_ctors", {}, false);  // constructors, without main: the direct invoke surface

  // 5. Invoke through the module ABI.
  const auto started = std::chrono::steady_clock::now();
  const uint32_t size = static_cast<uint32_t>(request.size());
  const uint32_t req = call("plugin_alloc", {i32v(size)}, true);
  std::memcpy(WasmEdge_MemoryInstanceGetPointer(memory, req, size), request.data(), size);
  const uint32_t len_ptr = call("plugin_alloc", {i32v(4)}, true);
  put_u32(WasmEdge_MemoryInstanceGetPointer(memory, len_ptr, 4), 0);
  const uint32_t res = call("plugin_invoke_stream", {i32v(req), i32v(size), i32v(len_ptr)}, true);
  const uint32_t len = get_u32(WasmEdge_MemoryInstanceGetPointer(memory, len_ptr, 4));
  const uint8_t *res_bytes = WasmEdge_MemoryInstanceGetPointer(memory, res, len);
  const std::vector<uint8_t> response_bytes(res_bytes, res_bytes + len);
  call("plugin_free", {i32v(req), i32v(size)}, false);
  call("plugin_free", {i32v(len_ptr), i32v(4)}, false);
  call("plugin_free", {i32v(res), i32v(len)}, false);
  const double millis = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();

  // 6. Decode the $PIV response and its $OEM outputs.
  const PIVResponse *response = GetPIV(response_bytes.data())->RESPONSE();
  if (!response) throw std::runtime_error("the module returned no $PIV response");
  if (response->STATUS() != pivStatus_OK)
    throw std::runtime_error(std::string("propagate ") + EnumNamepivStatus(response->STATUS()) + ": " +
                             (response->ERROR_CODE() ? response->ERROR_CODE()->str() : "") + " " +
                             (response->ERROR_MESSAGE() ? response->ERROR_MESSAGE()->str() : ""));
  const uint8_t *arena = response->PAYLOAD_ARENA() ? response->PAYLOAD_ARENA()->data() : nullptr;
  std::printf("SDN-AP C++ example: module %.12s, runtime WasmEdge %s (C API)\n", digest.c_str(), WasmEdge_VersionGet());
  std::vector<uint8_t> blob;
  for (uint32_t k = 0; response->OUTPUTS() && k < response->OUTPUTS()->size(); ++k) {
    const TAB *tab = response->OUTPUTS()->Get(k);
    const uint8_t *payload = arena + tab->OFFSET();
    const uint32_t n = tab->SIZE();
    for (int i = 0; i < 4; ++i) blob.push_back(static_cast<uint8_t>(n >> (8 * i)));
    blob.insert(blob.end(), payload, payload + n);
    const ephemerisDataBlock *block = GetOEM(payload)->EPHEMERIS_DATA_BLOCK()->Get(0);
    const auto *lines = block->EPHEMERIS_DATA_LINES();
    const ephemerisDataLine *last = lines->Get(lines->size() - 1);
    const double r = std::sqrt(last->X() * last->X() + last->Y() * last->Y() + last->Z() * last->Z());
    std::printf("  %s %u: %u states %s to %s, last |r| %.6f km\n", tab->PORT_ID()->c_str(), k, lines->size(),
                block->START_TIME()->c_str(), block->STOP_TIME()->c_str(), r);
  }
  std::filesystem::create_directories(out_dir);
  const std::string path = out_dir + "/cpp.oem";
  std::ofstream(path, std::ios::binary).write(reinterpret_cast<const char *>(blob.data()), static_cast<std::streamsize>(blob.size()));
  std::printf("  wrote %s: %zu bytes, sha256 %s, propagate %.1f ms\n", path.c_str(), blob.size(), sha256_hex(blob).c_str(), millis);

  WasmEdge_StringDelete(env_name);
  WasmEdge_StringDelete(memory_name);
  WasmEdge_StringDelete(wasi_name);
  WasmEdge_StringDelete(threads_name);
  WasmEdge_MemoryTypeDelete(memory_type);
  WasmEdge_ModuleInstanceDelete(instance);
  WasmEdge_ModuleInstanceDelete(threads);
  WasmEdge_ModuleInstanceDelete(wasi);
  WasmEdge_ModuleInstanceDelete(env);
  WasmEdge_ASTModuleDelete(ast);
  WasmEdge_StoreDelete(store);
  WasmEdge_ExecutorDelete(exec);
  WasmEdge_ValidatorDelete(validator);
  WasmEdge_LoaderDelete(loader);
  WasmEdge_ConfigureDelete(conf);
  return 0;
} catch (const std::exception &e) {
  std::fprintf(stderr, "%s\n", e.what());
  return 1;
}
