// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// wasmedge.*: Lobster builtins, registered through Lobster's native C++ interface
// (BUILTIN definitions in a builtin group), that load one WebAssembly module on
// WasmEdge's C API and call its exports. The host side the module needs lives
// here: a shared env.memory (32 to 32,768 pages), nine wasi_snapshot_preview1
// calls (fd_write forwards diagnostics to stderr, the rest report EBADF) and a
// wasi.thread-spawn that refuses, so the module runs single-threaded.
#include "lobster/stdafx.h"

#include "lobster/natreg.h"
#include "lobster/compiler.h"

#include <wasmedge/wasmedge.h>

#include <cstring>
#include <vector>

#include "sha256.hpp"

using namespace lobster;

namespace {

struct Host {
  WasmEdge_ConfigureContext *conf = nullptr;
  WasmEdge_ExecutorContext *exec = nullptr;
  WasmEdge_StoreContext *store = nullptr;
  WasmEdge_MemoryInstanceContext *memory = nullptr;
  WasmEdge_ModuleInstanceContext *instance = nullptr;
  std::string error;
};
Host host;

uint8_t *At(const WasmEdge_CallingFrameContext *frame, uint32_t offset, uint32_t length) {
  return WasmEdge_MemoryInstanceGetPointer(WasmEdge_CallingFrameGetMemoryInstance(frame, 0), offset, length);
}
void PutU32(uint8_t *p, uint32_t v) { std::memcpy(p, &v, 4); }
uint32_t GetU32(const uint8_t *p) { uint32_t v; std::memcpy(&v, p, 4); return v; }
WasmEdge_Result Return(WasmEdge_Value *out, int32_t v) { out[0] = WasmEdge_ValueGenI32(v); return WasmEdge_Result_Success; }

WasmEdge_Result Zero(void *, const WasmEdge_CallingFrameContext *, const WasmEdge_Value *, WasmEdge_Value *out) { return Return(out, 0); }
WasmEdge_Result Ebadf(void *, const WasmEdge_CallingFrameContext *, const WasmEdge_Value *, WasmEdge_Value *out) { return Return(out, 8); }
WasmEdge_Result Refuse(void *, const WasmEdge_CallingFrameContext *, const WasmEdge_Value *, WasmEdge_Value *out) { return Return(out, -1); }
WasmEdge_Result ArgsSizesGet(void *, const WasmEdge_CallingFrameContext *f, const WasmEdge_Value *in, WasmEdge_Value *out) {
  PutU32(At(f, WasmEdge_ValueGetI32(in[0]), 4), 0);
  PutU32(At(f, WasmEdge_ValueGetI32(in[1]), 4), 0);
  return Return(out, 0);
}
WasmEdge_Result FdWrite(void *, const WasmEdge_CallingFrameContext *f, const WasmEdge_Value *in, WasmEdge_Value *out) {
  const uint32_t iovs = WasmEdge_ValueGetI32(in[1]), count = WasmEdge_ValueGetI32(in[2]);
  uint32_t total = 0;
  for (uint32_t k = 0; k < count; ++k) {
    const uint8_t *iov = At(f, iovs + 8 * k, 8);
    const uint32_t ptr = GetU32(iov), len = GetU32(iov + 4);
    std::fwrite(At(f, ptr, len), 1, len, stderr);
    total += len;
  }
  PutU32(At(f, WasmEdge_ValueGetI32(in[3]), 4), total);
  return Return(out, 0);
}
WasmEdge_Result ProcExit(void *, const WasmEdge_CallingFrameContext *, const WasmEdge_Value *in, WasmEdge_Value *) {
  std::fprintf(stderr, "module exited with %d\n", WasmEdge_ValueGetI32(in[0]));
  return WasmEdge_Result_Terminate;
}

void AddFunction(WasmEdge_ModuleInstanceContext *module, const char *name, WasmEdge_HostFunc_t fn,
                 std::vector<WasmEdge_ValType> params, std::vector<WasmEdge_ValType> results) {
  auto *type = WasmEdge_FunctionTypeCreate(params.data(), (uint32_t)params.size(), results.data(), (uint32_t)results.size());
  auto n = WasmEdge_StringCreateByCString(name);
  WasmEdge_ModuleInstanceAddFunction(module, n, WasmEdge_FunctionInstanceCreate(type, fn, nullptr, 0));
  WasmEdge_StringDelete(n);
  WasmEdge_FunctionTypeDelete(type);
}

bool Check(WasmEdge_Result r, const char *what) {
  if (WasmEdge_ResultOK(r)) return true;
  host.error = std::string(what) + ": " + WasmEdge_ResultGetMessage(r);
  return false;
}

WasmEdge_ModuleInstanceContext *Module(const char *name) {
  auto n = WasmEdge_StringCreateByCString(name);
  auto *m = WasmEdge_ModuleInstanceCreate(n);
  WasmEdge_StringDelete(n);
  return m;
}

bool Load(std::string_view bytes) {
  host.conf = WasmEdge_ConfigureCreate();
  WasmEdge_ConfigureAddProposal(host.conf, WasmEdge_Proposal_Threads);
  auto *loader = WasmEdge_LoaderCreate(host.conf);
  auto *validator = WasmEdge_ValidatorCreate(host.conf);
  host.exec = WasmEdge_ExecutorCreate(host.conf, nullptr);
  host.store = WasmEdge_StoreCreate();
  WasmEdge_ASTModuleContext *ast = nullptr;
  if (!Check(WasmEdge_LoaderParseFromBuffer(loader, &ast, (const uint8_t *)bytes.data(), (uint32_t)bytes.size()), "parse")) return false;
  if (!Check(WasmEdge_ValidatorValidate(validator, ast), "validate")) return false;
  auto *env = Module("env");
  WasmEdge_Limit limit = {/*HasMax*/ true, /*Shared*/ true, /*Min*/ 32, /*Max*/ 32768};
  host.memory = WasmEdge_MemoryInstanceCreate(WasmEdge_MemoryTypeCreate(limit));
  auto memory_name = WasmEdge_StringCreateByCString("memory");
  WasmEdge_ModuleInstanceAddMemory(env, memory_name, host.memory);
  WasmEdge_StringDelete(memory_name);
  if (!Check(WasmEdge_ExecutorRegisterImport(host.exec, host.store, env), "register env")) return false;
  const auto i32 = WasmEdge_ValTypeGenI32(), i64 = WasmEdge_ValTypeGenI64();
  auto *wasi = Module("wasi_snapshot_preview1");
  AddFunction(wasi, "args_get", Zero, {i32, i32}, {i32});
  AddFunction(wasi, "args_sizes_get", ArgsSizesGet, {i32, i32}, {i32});
  AddFunction(wasi, "fd_close", Ebadf, {i32}, {i32});
  AddFunction(wasi, "fd_fdstat_get", Ebadf, {i32, i32}, {i32});
  AddFunction(wasi, "fd_read", Ebadf, {i32, i32, i32, i32}, {i32});
  AddFunction(wasi, "fd_seek", Ebadf, {i32, i64, i32, i32}, {i32});
  AddFunction(wasi, "fd_write", FdWrite, {i32, i32, i32, i32}, {i32});
  AddFunction(wasi, "proc_exit", ProcExit, {i32}, {});
  AddFunction(wasi, "sched_yield", Zero, {}, {i32});
  if (!Check(WasmEdge_ExecutorRegisterImport(host.exec, host.store, wasi), "register wasi_snapshot_preview1")) return false;
  auto *threads = Module("wasi");
  AddFunction(threads, "thread-spawn", Refuse, {i32}, {i32});
  if (!Check(WasmEdge_ExecutorRegisterImport(host.exec, host.store, threads), "register wasi")) return false;
  if (!Check(WasmEdge_ExecutorInstantiate(host.exec, &host.instance, host.store, ast), "instantiate")) return false;
  WasmEdge_ASTModuleDelete(ast);
  WasmEdge_ValidatorDelete(validator);
  WasmEdge_LoaderDelete(loader);
  return true;
}

}  // namespace

BuiltinGroup wasmedge_builtins;
#define BUILTIN_GROUP wasmedge_builtins
#define BUILTIN_SYM(name) builtin_wasmedge_##name

BUILTIN(version, "", "", "S", "the WasmEdge version")
(VM &vm) {
  return vm.NewString(WasmEdge_VersionGet());
}

BUILTIN(sha256, "bytes", "S", "S", "the SHA-256 of a string of bytes, in lowercase hex")
(VM &vm, LString *bytes) {
  auto s = bytes->strv();
  return vm.NewString(sha256_hex(std::vector<uint8_t>(s.begin(), s.end())));
}

BUILTIN(load, "wasm", "S", "S", "instantiates module bytes on WasmEdge; returns an empty string, or the error")
(VM &vm, LString *wasm) {
  return vm.NewString(Load(wasm->strv()) ? std::string() : host.error);
}

BUILTIN(call, "name,args", "SI]", "I", "calls an export with i32 arguments; returns its i32 result (0 for none), or -1 on a trap")
(VM &, LString *name, LVector *args) {
  auto n = WasmEdge_StringCreateByCString(std::string(name->strv()).c_str());
  auto *fn = WasmEdge_ModuleInstanceFindFunction(host.instance, n);
  WasmEdge_StringDelete(n);
  if (!fn) return (iint)-1;
  std::vector<WasmEdge_Value> params;
  for (iint i = 0; i < args->len; i++) params.push_back(WasmEdge_ValueGenI32((int32_t)args->AtS(i).ival()));
  const uint32_t count = WasmEdge_FunctionTypeGetReturnsLength(WasmEdge_FunctionInstanceGetFunctionType(fn));
  WasmEdge_Value result = WasmEdge_ValueGenI32(0);
  if (!Check(WasmEdge_ExecutorInvoke(host.exec, fn, params.data(), (uint32_t)params.size(), &result, count), "invoke")) return (iint)-1;
  return (iint)(count ? (uint32_t)WasmEdge_ValueGetI32(result) : 0);
}

BUILTIN(read, "offset,length", "II", "S", "reads bytes from the module's memory")
(VM &vm, iint offset, iint length) {
  auto *p = WasmEdge_MemoryInstanceGetPointer(host.memory, (uint32_t)offset, (uint32_t)length);
  return vm.NewString(std::string_view((const char *)p, (size_t)length));
}

BUILTIN(write, "offset,bytes", "IS", "", "writes bytes into the module's memory")
(VM &, iint offset, LString *bytes) {
  auto s = bytes->strv();
  std::memcpy(WasmEdge_MemoryInstanceGetPointer(host.memory, (uint32_t)offset, (uint32_t)s.size()), s.data(), s.size());
}

void RegisterWasmEdgeBuiltins(NativeRegistry &nfr) {
  RegisterBuiltin(nfr, "wasmedge", "wasmedge", wasmedge_builtins);
}
