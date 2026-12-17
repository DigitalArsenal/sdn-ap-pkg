// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// The host for the module: WasmEdge's C API (libwasmedge 0.16.4) through Java's Foreign
// Function and Memory API (java.lang.foreign). It supplies the imports a
// wasm32-wasip1-threads module expects: a shared memory (env.memory, 32 to 32,768 pages),
// nine WASI preview1 calls and wasi.thread-spawn. The propagate path calls none of the WASI
// functions; fd_write forwards diagnostics to stderr, the rest report EBADF. thread-spawn
// refuses, so the module runs single-threaded.
import java.lang.foreign.Arena;
import java.lang.foreign.FunctionDescriptor;
import java.lang.foreign.Linker;
import java.lang.foreign.MemoryLayout;
import java.lang.foreign.MemorySegment;
import java.lang.foreign.SegmentAllocator;
import java.lang.foreign.StructLayout;
import java.lang.foreign.SymbolLookup;
import java.lang.foreign.ValueLayout;
import java.lang.invoke.MethodHandle;
import java.lang.invoke.MethodHandles;
import java.lang.invoke.MethodType;
import java.nio.ByteOrder;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

public final class WasmEdgeHost implements AutoCloseable {
  private static final int PROPOSAL_THREADS = 16; // WasmEdge_Proposal_Threads
  private static final int EBADF = 8;

  private static final StructLayout WSTRING = MemoryLayout.structLayout(
      ValueLayout.JAVA_INT.withName("Length"),
      MemoryLayout.paddingLayout(4),
      ValueLayout.ADDRESS.withName("Buf"));
  private static final StructLayout WRESULT = MemoryLayout.structLayout(
      ValueLayout.JAVA_INT.withName("Code"));
  private static final StructLayout WLIMIT = MemoryLayout.structLayout(
      ValueLayout.JAVA_BOOLEAN.withName("HasMax"),
      ValueLayout.JAVA_BOOLEAN.withName("Shared"),
      MemoryLayout.paddingLayout(2),
      ValueLayout.JAVA_INT.withName("Min"),
      ValueLayout.JAVA_INT.withName("Max"));
  private static final StructLayout WVALTYPE = MemoryLayout.structLayout(
      MemoryLayout.sequenceLayout(8, ValueLayout.JAVA_BYTE).withName("Data"));
  private static final long WVALUE_BYTES = 32; // uint128_t Value (16 bytes) + WasmEdge_ValType Type (8 bytes) + 8 pad

  private static final Linker LINKER = Linker.nativeLinker();
  private static final SymbolLookup LIB;
  static {
    String dir = System.getenv("WASMEDGE_DIR");
    if (dir == null || dir.isEmpty()) dir = Path.of(System.getProperty("user.home"), ".wasmedge").toString();
    String os = System.getProperty("os.name", "").toLowerCase();
    String sub = os.contains("win") ? "bin" : "lib";
    String file = os.contains("mac") ? "libwasmedge.dylib" : os.contains("win") ? "wasmedge.dll" : "libwasmedge.so";
    LIB = SymbolLookup.libraryLookup(Path.of(dir, sub, file), Arena.global());
  }

  private static MethodHandle downcall(String name, FunctionDescriptor fd) {
    return LINKER.downcallHandle(LIB.find(name).orElseThrow(() -> new IllegalStateException("missing symbol " + name)), fd);
  }

  private static final MethodHandle VERSION_GET = downcall("WasmEdge_VersionGet", FunctionDescriptor.of(ValueLayout.ADDRESS));
  private static final MethodHandle CONF_CREATE = downcall("WasmEdge_ConfigureCreate", FunctionDescriptor.of(ValueLayout.ADDRESS));
  private static final MethodHandle CONF_ADD_PROPOSAL = downcall("WasmEdge_ConfigureAddProposal", FunctionDescriptor.ofVoid(ValueLayout.ADDRESS, ValueLayout.JAVA_INT));
  private static final MethodHandle CONF_DELETE = downcall("WasmEdge_ConfigureDelete", FunctionDescriptor.ofVoid(ValueLayout.ADDRESS));
  private static final MethodHandle LOADER_CREATE = downcall("WasmEdge_LoaderCreate", FunctionDescriptor.of(ValueLayout.ADDRESS, ValueLayout.ADDRESS));
  private static final MethodHandle LOADER_PARSE = downcall("WasmEdge_LoaderParseFromBuffer", FunctionDescriptor.of(WRESULT, ValueLayout.ADDRESS, ValueLayout.ADDRESS, ValueLayout.ADDRESS, ValueLayout.JAVA_INT));
  private static final MethodHandle LOADER_DELETE = downcall("WasmEdge_LoaderDelete", FunctionDescriptor.ofVoid(ValueLayout.ADDRESS));
  private static final MethodHandle VALIDATOR_CREATE = downcall("WasmEdge_ValidatorCreate", FunctionDescriptor.of(ValueLayout.ADDRESS, ValueLayout.ADDRESS));
  private static final MethodHandle VALIDATOR_VALIDATE = downcall("WasmEdge_ValidatorValidate", FunctionDescriptor.of(WRESULT, ValueLayout.ADDRESS, ValueLayout.ADDRESS));
  private static final MethodHandle VALIDATOR_DELETE = downcall("WasmEdge_ValidatorDelete", FunctionDescriptor.ofVoid(ValueLayout.ADDRESS));
  private static final MethodHandle EXEC_CREATE = downcall("WasmEdge_ExecutorCreate", FunctionDescriptor.of(ValueLayout.ADDRESS, ValueLayout.ADDRESS, ValueLayout.ADDRESS));
  private static final MethodHandle EXEC_DELETE = downcall("WasmEdge_ExecutorDelete", FunctionDescriptor.ofVoid(ValueLayout.ADDRESS));
  private static final MethodHandle STORE_CREATE = downcall("WasmEdge_StoreCreate", FunctionDescriptor.of(ValueLayout.ADDRESS));
  private static final MethodHandle STORE_DELETE = downcall("WasmEdge_StoreDelete", FunctionDescriptor.ofVoid(ValueLayout.ADDRESS));
  private static final MethodHandle AST_DELETE = downcall("WasmEdge_ASTModuleDelete", FunctionDescriptor.ofVoid(ValueLayout.ADDRESS));
  private static final MethodHandle STR_CREATE = downcall("WasmEdge_StringCreateByCString", FunctionDescriptor.of(WSTRING, ValueLayout.ADDRESS));
  private static final MethodHandle STR_DELETE = downcall("WasmEdge_StringDelete", FunctionDescriptor.ofVoid(WSTRING));
  private static final MethodHandle MOD_CREATE = downcall("WasmEdge_ModuleInstanceCreate", FunctionDescriptor.of(ValueLayout.ADDRESS, WSTRING));
  private static final MethodHandle MOD_DELETE = downcall("WasmEdge_ModuleInstanceDelete", FunctionDescriptor.ofVoid(ValueLayout.ADDRESS));
  private static final MethodHandle MEMTYPE_CREATE = downcall("WasmEdge_MemoryTypeCreate", FunctionDescriptor.of(ValueLayout.ADDRESS, WLIMIT));
  private static final MethodHandle MEMTYPE_DELETE = downcall("WasmEdge_MemoryTypeDelete", FunctionDescriptor.ofVoid(ValueLayout.ADDRESS));
  private static final MethodHandle MEM_CREATE = downcall("WasmEdge_MemoryInstanceCreate", FunctionDescriptor.of(ValueLayout.ADDRESS, ValueLayout.ADDRESS));
  private static final MethodHandle MEM_GET_PTR = downcall("WasmEdge_MemoryInstanceGetPointer", FunctionDescriptor.of(ValueLayout.ADDRESS, ValueLayout.ADDRESS, ValueLayout.JAVA_INT, ValueLayout.JAVA_INT));
  private static final MethodHandle FRAME_GET_MEM = downcall("WasmEdge_CallingFrameGetMemoryInstance", FunctionDescriptor.of(ValueLayout.ADDRESS, ValueLayout.ADDRESS, ValueLayout.JAVA_INT));
  private static final MethodHandle MOD_ADD_MEM = downcall("WasmEdge_ModuleInstanceAddMemory", FunctionDescriptor.ofVoid(ValueLayout.ADDRESS, WSTRING, ValueLayout.ADDRESS));
  private static final MethodHandle VALTYPE_I32 = downcall("WasmEdge_ValTypeGenI32", FunctionDescriptor.of(WVALTYPE));
  private static final MethodHandle VALTYPE_I64 = downcall("WasmEdge_ValTypeGenI64", FunctionDescriptor.of(WVALTYPE));
  private static final MethodHandle FUNTYPE_CREATE = downcall("WasmEdge_FunctionTypeCreate", FunctionDescriptor.of(ValueLayout.ADDRESS, ValueLayout.ADDRESS, ValueLayout.JAVA_INT, ValueLayout.ADDRESS, ValueLayout.JAVA_INT));
  private static final MethodHandle FUNTYPE_DELETE = downcall("WasmEdge_FunctionTypeDelete", FunctionDescriptor.ofVoid(ValueLayout.ADDRESS));
  private static final MethodHandle FUN_CREATE = downcall("WasmEdge_FunctionInstanceCreate", FunctionDescriptor.of(ValueLayout.ADDRESS, ValueLayout.ADDRESS, ValueLayout.ADDRESS, ValueLayout.ADDRESS, ValueLayout.JAVA_LONG));
  private static final MethodHandle MOD_ADD_FUN = downcall("WasmEdge_ModuleInstanceAddFunction", FunctionDescriptor.ofVoid(ValueLayout.ADDRESS, WSTRING, ValueLayout.ADDRESS));
  private static final MethodHandle EXEC_REG_IMPORT = downcall("WasmEdge_ExecutorRegisterImport", FunctionDescriptor.of(WRESULT, ValueLayout.ADDRESS, ValueLayout.ADDRESS, ValueLayout.ADDRESS));
  private static final MethodHandle EXEC_INSTANTIATE = downcall("WasmEdge_ExecutorInstantiate", FunctionDescriptor.of(WRESULT, ValueLayout.ADDRESS, ValueLayout.ADDRESS, ValueLayout.ADDRESS, ValueLayout.ADDRESS));
  private static final MethodHandle MOD_FIND_FUN = downcall("WasmEdge_ModuleInstanceFindFunction", FunctionDescriptor.of(ValueLayout.ADDRESS, ValueLayout.ADDRESS, WSTRING));
  private static final MethodHandle EXEC_INVOKE = downcall("WasmEdge_ExecutorInvoke", FunctionDescriptor.of(WRESULT, ValueLayout.ADDRESS, ValueLayout.ADDRESS, ValueLayout.ADDRESS, ValueLayout.JAVA_INT, ValueLayout.ADDRESS, ValueLayout.JAVA_INT));
  private static final MethodHandle RESULT_MSG = downcall("WasmEdge_ResultGetMessage", FunctionDescriptor.of(ValueLayout.ADDRESS, WRESULT));
  private static final MethodHandle FUN_GET_TYPE = downcall("WasmEdge_FunctionInstanceGetFunctionType", FunctionDescriptor.of(ValueLayout.ADDRESS, ValueLayout.ADDRESS));
  private static final MethodHandle FUNTYPE_RETURNS = downcall("WasmEdge_FunctionTypeGetReturnsLength", FunctionDescriptor.of(ValueLayout.JAVA_INT, ValueLayout.ADDRESS));

  private static final ValueLayout.OfInt LE_I32 = ValueLayout.JAVA_INT_UNALIGNED.withOrder(ByteOrder.LITTLE_ENDIAN);
  private static final ValueLayout.OfLong LE_I64 = ValueLayout.JAVA_LONG_UNALIGNED.withOrder(ByteOrder.LITTLE_ENDIAN);

  @FunctionalInterface
  private interface HostBody {
    MemorySegment apply(MemorySegment data, MemorySegment frame, MemorySegment args, MemorySegment results);
  }

  public static String version() {
    try {
      MemorySegment p = (MemorySegment) VERSION_GET.invokeExact();
      return p.reinterpret(64).getString(0);
    } catch (Throwable t) {
      throw new RuntimeException(t);
    }
  }

  private final Arena arena = Arena.ofConfined();
  private final MemorySegment conf, loader, validator, exec, store, ast, memoryType, memory, instance;
  private final MemorySegment i32Type, i64Type, okResult, termResult;
  private final List<MemorySegment> modules = new ArrayList<>();

  public WasmEdgeHost(byte[] wasm) {
    try {
      SegmentAllocator alloc = arena;
      i32Type = (MemorySegment) VALTYPE_I32.invokeExact(alloc);
      i64Type = (MemorySegment) VALTYPE_I64.invokeExact(alloc);
      okResult = arena.allocate(WRESULT);
      okResult.set(ValueLayout.JAVA_INT, 0, 0);
      termResult = arena.allocate(WRESULT);
      termResult.set(ValueLayout.JAVA_INT, 0, 1);

      conf = (MemorySegment) CONF_CREATE.invokeExact();
      CONF_ADD_PROPOSAL.invokeExact(conf, PROPOSAL_THREADS);
      loader = (MemorySegment) LOADER_CREATE.invokeExact(conf);
      validator = (MemorySegment) VALIDATOR_CREATE.invokeExact(conf);
      exec = (MemorySegment) EXEC_CREATE.invokeExact(conf, MemorySegment.NULL);
      store = (MemorySegment) STORE_CREATE.invokeExact();

      MemorySegment wasmBuf = arena.allocateFrom(ValueLayout.JAVA_BYTE, wasm);
      MemorySegment astOut = arena.allocate(ValueLayout.ADDRESS);
      check((MemorySegment) LOADER_PARSE.invokeExact(alloc, loader, astOut, wasmBuf, wasm.length), "parse");
      ast = astOut.get(ValueLayout.ADDRESS, 0);
      check((MemorySegment) VALIDATOR_VALIDATE.invokeExact(alloc, validator, ast), "validate");

      MemorySegment env = newModule("env");
      MemorySegment limit = arena.allocate(WLIMIT);
      limit.set(ValueLayout.JAVA_BOOLEAN, 0, true);
      limit.set(ValueLayout.JAVA_BOOLEAN, 1, true);
      limit.set(ValueLayout.JAVA_INT, 4, 32);
      limit.set(ValueLayout.JAVA_INT, 8, 32768);
      memoryType = (MemorySegment) MEMTYPE_CREATE.invokeExact(limit);
      memory = (MemorySegment) MEM_CREATE.invokeExact(memoryType);
      withName("memory", n -> { MOD_ADD_MEM.invokeExact(env, n, memory); });
      register(env, "env");

      MemorySegment wasi = newModule("wasi_snapshot_preview1");
      add(wasi, "args_get", new MemorySegment[] {i32Type, i32Type}, new MemorySegment[] {i32Type},
          (d, f, a, r) -> ret(r, 0));
      add(wasi, "args_sizes_get", new MemorySegment[] {i32Type, i32Type}, new MemorySegment[] {i32Type}, (d, f, a, r) -> {
        MemorySegment a0 = a.reinterpret(2 * WVALUE_BYTES);
        frameSlice(f, (int) a0.get(LE_I64, 0), 4).set(LE_I32, 0, 0);
        frameSlice(f, (int) a0.get(LE_I64, WVALUE_BYTES), 4).set(LE_I32, 0, 0);
        return ret(r, 0);
      });
      add(wasi, "fd_close", new MemorySegment[] {i32Type}, new MemorySegment[] {i32Type}, (d, f, a, r) -> ret(r, EBADF));
      add(wasi, "fd_fdstat_get", new MemorySegment[] {i32Type, i32Type}, new MemorySegment[] {i32Type}, (d, f, a, r) -> ret(r, EBADF));
      add(wasi, "fd_read", new MemorySegment[] {i32Type, i32Type, i32Type, i32Type}, new MemorySegment[] {i32Type}, (d, f, a, r) -> ret(r, EBADF));
      add(wasi, "fd_seek", new MemorySegment[] {i32Type, i64Type, i32Type, i32Type}, new MemorySegment[] {i32Type}, (d, f, a, r) -> ret(r, EBADF));
      add(wasi, "fd_write", new MemorySegment[] {i32Type, i32Type, i32Type, i32Type}, new MemorySegment[] {i32Type}, (d, f, a, r) -> {
        MemorySegment a0 = a.reinterpret(4 * WVALUE_BYTES);
        int iovs = (int) a0.get(LE_I64, WVALUE_BYTES);
        int count = (int) a0.get(LE_I64, 2 * WVALUE_BYTES);
        int total = 0;
        for (int k = 0; k < count; k++) {
          MemorySegment iov = frameSlice(f, iovs + 8 * k, 8);
          int ptr = iov.get(LE_I32, 0);
          int len = iov.get(LE_I32, 4);
          byte[] bytes = frameSlice(f, ptr, len).toArray(ValueLayout.JAVA_BYTE);
          System.err.write(bytes, 0, bytes.length);
          total += len;
        }
        frameSlice(f, (int) a0.get(LE_I64, 3 * WVALUE_BYTES), 4).set(LE_I32, 0, total);
        return ret(r, 0);
      });
      add(wasi, "proc_exit", new MemorySegment[] {i32Type}, new MemorySegment[] {}, (d, f, a, r) -> {
        int code = (int) a.reinterpret(WVALUE_BYTES).get(LE_I64, 0);
        System.err.println("module exited with " + code);
        return termResult;
      });
      add(wasi, "sched_yield", new MemorySegment[] {}, new MemorySegment[] {i32Type}, (d, f, a, r) -> ret(r, 0));
      register(wasi, "wasi_snapshot_preview1");

      MemorySegment threads = newModule("wasi");
      add(threads, "thread-spawn", new MemorySegment[] {i32Type}, new MemorySegment[] {i32Type}, (d, f, a, r) -> ret(r, -1));
      register(threads, "wasi");

      MemorySegment instOut = arena.allocate(ValueLayout.ADDRESS);
      check((MemorySegment) EXEC_INSTANTIATE.invokeExact(alloc, exec, instOut, store, ast), "instantiate");
      instance = instOut.get(ValueLayout.ADDRESS, 0);
    } catch (RuntimeException | Error e) {
      throw e;
    } catch (Throwable t) {
      throw new RuntimeException(t);
    }
  }

  @FunctionalInterface
  private interface NameConsumer {
    void accept(MemorySegment wstring) throws Throwable;
  }

  private void withName(String s, NameConsumer fn) throws Throwable {
    try (Arena local = Arena.ofConfined()) {
      MemorySegment cstr = local.allocateFrom(s);
      MemorySegment ws = (MemorySegment) STR_CREATE.invokeExact((SegmentAllocator) local, cstr);
      try {
        fn.accept(ws);
      } finally {
        STR_DELETE.invokeExact(ws);
      }
    }
  }

  private MemorySegment newModule(String name) throws Throwable {
    final MemorySegment[] out = new MemorySegment[1];
    withName(name, ws -> out[0] = (MemorySegment) MOD_CREATE.invokeExact(ws));
    return out[0];
  }

  private void register(MemorySegment mod, String name) throws Throwable {
    check((MemorySegment) EXEC_REG_IMPORT.invokeExact((SegmentAllocator) arena, exec, store, mod), "register " + name);
    modules.add(mod);
  }

  private MemorySegment frameSlice(MemorySegment frame, int offset, int length) {
    try {
      MemorySegment mem = (MemorySegment) FRAME_GET_MEM.invokeExact(frame, 0);
      MemorySegment ptr = (MemorySegment) MEM_GET_PTR.invokeExact(mem, offset, length);
      return ptr.reinterpret(Integer.toUnsignedLong(length));
    } catch (Throwable t) {
      throw new RuntimeException(t);
    }
  }

  private MemorySegment ret(MemorySegment results, int value) {
    MemorySegment r0 = results.reinterpret(WVALUE_BYTES);
    r0.set(LE_I64, 0, Integer.toUnsignedLong(value));
    r0.set(LE_I64, 8, 0L);
    MemorySegment.copy(i32Type, 0, r0, 16, 8);
    return okResult;
  }

  private void add(MemorySegment mod, String name, MemorySegment[] args, MemorySegment[] results, HostBody body) throws Throwable {
    MethodHandle mh = MethodHandles.lookup().findVirtual(
        HostBody.class, "apply",
        MethodType.methodType(MemorySegment.class, MemorySegment.class, MemorySegment.class, MemorySegment.class, MemorySegment.class))
        .bindTo(body);
    MemorySegment stub = LINKER.upcallStub(mh,
        FunctionDescriptor.of(WRESULT, ValueLayout.ADDRESS, ValueLayout.ADDRESS, ValueLayout.ADDRESS, ValueLayout.ADDRESS),
        arena);
    try (Arena local = Arena.ofConfined()) {
      MemorySegment argTypes = args.length == 0 ? MemorySegment.NULL : local.allocate(WVALTYPE, args.length);
      for (int i = 0; i < args.length; i++) MemorySegment.copy(args[i], 0, argTypes, i * 8L, 8);
      MemorySegment resTypes = results.length == 0 ? MemorySegment.NULL : local.allocate(WVALTYPE, results.length);
      for (int i = 0; i < results.length; i++) MemorySegment.copy(results[i], 0, resTypes, i * 8L, 8);
      MemorySegment ftype = (MemorySegment) FUNTYPE_CREATE.invokeExact(argTypes, args.length, resTypes, results.length);
      MemorySegment finst = (MemorySegment) FUN_CREATE.invokeExact(ftype, stub, MemorySegment.NULL, 0L);
      withName(name, ws -> { MOD_ADD_FUN.invokeExact(mod, ws, finst); });
      FUNTYPE_DELETE.invokeExact(ftype);
    }
  }

  private void check(MemorySegment result, String what) throws Throwable {
    int code = result.get(ValueLayout.JAVA_INT, 0);
    if (code != 0) {
      MemorySegment msg = (MemorySegment) RESULT_MSG.invokeExact(result);
      throw new IllegalStateException(what + ": " + msg.reinterpret(256).getString(0));
    }
  }

  public int call(String name, int... args) {
    try (Arena local = Arena.ofConfined()) {
      final MemorySegment[] fnHolder = new MemorySegment[1];
      withName(name, ws -> fnHolder[0] = (MemorySegment) MOD_FIND_FUN.invokeExact(instance, ws));
      MemorySegment fn = fnHolder[0];
      if (fn.equals(MemorySegment.NULL)) throw new IllegalStateException("no export " + name);
      MemorySegment ftype = (MemorySegment) FUN_GET_TYPE.invokeExact(fn);
      int returns = (int) FUNTYPE_RETURNS.invokeExact(ftype);
      MemorySegment argVals = args.length == 0 ? MemorySegment.NULL : local.allocate(args.length * WVALUE_BYTES, 16);
      for (int i = 0; i < args.length; i++) {
        long base = i * WVALUE_BYTES;
        argVals.set(LE_I64, base, Integer.toUnsignedLong(args[i]));
        argVals.set(LE_I64, base + 8, 0L);
        MemorySegment.copy(i32Type, 0, argVals, base + 16, 8);
      }
      MemorySegment resVals = local.allocate(Math.max(returns, 1) * WVALUE_BYTES, 16);
      check((MemorySegment) EXEC_INVOKE.invokeExact((SegmentAllocator) local, exec, fn, argVals, args.length, resVals, returns), name);
      return returns > 0 ? (int) resVals.get(LE_I64, 0) : 0;
    } catch (RuntimeException | Error e) {
      throw e;
    } catch (Throwable t) {
      throw new RuntimeException(t);
    }
  }

  public byte[] read(int offset, int length) {
    try {
      MemorySegment ptr = (MemorySegment) MEM_GET_PTR.invokeExact(memory, offset, length);
      return ptr.reinterpret(Integer.toUnsignedLong(length)).toArray(ValueLayout.JAVA_BYTE);
    } catch (Throwable t) {
      throw new RuntimeException(t);
    }
  }

  public void write(int offset, byte[] bytes) {
    try {
      MemorySegment ptr = (MemorySegment) MEM_GET_PTR.invokeExact(memory, offset, bytes.length);
      MemorySegment.copy(bytes, 0, ptr.reinterpret(Integer.toUnsignedLong(bytes.length)), ValueLayout.JAVA_BYTE, 0, bytes.length);
    } catch (Throwable t) {
      throw new RuntimeException(t);
    }
  }

  public int readI32(int offset) {
    try {
      MemorySegment ptr = (MemorySegment) MEM_GET_PTR.invokeExact(memory, offset, 4);
      return ptr.reinterpret(4).get(LE_I32, 0);
    } catch (Throwable t) {
      throw new RuntimeException(t);
    }
  }

  public void writeI32(int offset, int value) {
    try {
      MemorySegment ptr = (MemorySegment) MEM_GET_PTR.invokeExact(memory, offset, 4);
      ptr.reinterpret(4).set(LE_I32, 0, value);
    } catch (Throwable t) {
      throw new RuntimeException(t);
    }
  }

  @Override
  public void close() {
    try {
      MOD_DELETE.invokeExact(instance);
      for (MemorySegment m : modules) MOD_DELETE.invokeExact(m);
      MEMTYPE_DELETE.invokeExact(memoryType);
      AST_DELETE.invokeExact(ast);
      STORE_DELETE.invokeExact(store);
      EXEC_DELETE.invokeExact(exec);
      VALIDATOR_DELETE.invokeExact(validator);
      LOADER_DELETE.invokeExact(loader);
      CONF_DELETE.invokeExact(conf);
    } catch (Throwable t) {
      throw new RuntimeException(t);
    } finally {
      arena.close();
    }
  }
}
