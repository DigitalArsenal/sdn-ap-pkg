// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// The host for the module: WasmEdge's C API (libwasmedge 0.16.4) through P/Invoke.
// It supplies the imports a wasm32-wasip1-threads module expects: a shared memory
// (env.memory, 32 to 32,768 pages), nine WASI preview1 calls and wasi.thread-spawn.
// The propagate path calls none of the WASI functions; fd_write forwards diagnostics to
// stderr, the rest report EBADF. thread-spawn refuses, so the module runs single-threaded.
using System.Runtime.InteropServices;

sealed unsafe class WasmEdgeHost : IDisposable
{
    const string Lib = "wasmedge";
    const int ProposalThreads = 16; // WasmEdge_Proposal_Threads
    const int Ebadf = 8;

    [StructLayout(LayoutKind.Sequential)] struct WString { public uint Length; public IntPtr Buf; }
    [StructLayout(LayoutKind.Sequential)] struct WResult { public uint Code; }
    [StructLayout(LayoutKind.Sequential)] struct WLimit { public byte HasMax; public byte Shared; public uint Min; public uint Max; }
    [StructLayout(LayoutKind.Sequential)] struct WValType { public ulong Data; }
    // WasmEdge_Value: a uint128_t value (16-byte aligned) and its type, 32 bytes in all.
    [StructLayout(LayoutKind.Explicit, Size = 32)] struct WValue { [FieldOffset(0)] public ulong Lo; [FieldOffset(8)] public ulong Hi; [FieldOffset(16)] public WValType Type; }
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] delegate WResult HostFunc(IntPtr data, IntPtr frame, WValue* args, WValue* results);
    delegate WResult Body(IntPtr frame, WValue* args, WValue* results);

    [DllImport(Lib)] static extern IntPtr WasmEdge_VersionGet();
    [DllImport(Lib)] static extern IntPtr WasmEdge_ConfigureCreate();
    [DllImport(Lib)] static extern void WasmEdge_ConfigureAddProposal(IntPtr conf, int proposal);
    [DllImport(Lib)] static extern void WasmEdge_ConfigureDelete(IntPtr conf);
    [DllImport(Lib)] static extern IntPtr WasmEdge_LoaderCreate(IntPtr conf);
    [DllImport(Lib)] static extern WResult WasmEdge_LoaderParseFromBuffer(IntPtr loader, out IntPtr ast, byte[] buf, uint size);
    [DllImport(Lib)] static extern void WasmEdge_LoaderDelete(IntPtr loader);
    [DllImport(Lib)] static extern IntPtr WasmEdge_ValidatorCreate(IntPtr conf);
    [DllImport(Lib)] static extern WResult WasmEdge_ValidatorValidate(IntPtr validator, IntPtr ast);
    [DllImport(Lib)] static extern void WasmEdge_ValidatorDelete(IntPtr validator);
    [DllImport(Lib)] static extern IntPtr WasmEdge_ExecutorCreate(IntPtr conf, IntPtr stat);
    [DllImport(Lib)] static extern void WasmEdge_ExecutorDelete(IntPtr exec);
    [DllImport(Lib)] static extern IntPtr WasmEdge_StoreCreate();
    [DllImport(Lib)] static extern void WasmEdge_StoreDelete(IntPtr store);
    [DllImport(Lib)] static extern void WasmEdge_ASTModuleDelete(IntPtr ast);
    [DllImport(Lib)] static extern WString WasmEdge_StringCreateByCString([MarshalAs(UnmanagedType.LPUTF8Str)] string s);
    [DllImport(Lib)] static extern void WasmEdge_StringDelete(WString s);
    [DllImport(Lib)] static extern IntPtr WasmEdge_ModuleInstanceCreate(WString name);
    [DllImport(Lib)] static extern void WasmEdge_ModuleInstanceDelete(IntPtr module);
    [DllImport(Lib)] static extern IntPtr WasmEdge_MemoryTypeCreate(WLimit limit);
    [DllImport(Lib)] static extern void WasmEdge_MemoryTypeDelete(IntPtr type);
    [DllImport(Lib)] static extern IntPtr WasmEdge_MemoryInstanceCreate(IntPtr type);
    [DllImport(Lib)] static extern IntPtr WasmEdge_MemoryInstanceGetPointer(IntPtr memory, uint offset, uint length);
    [DllImport(Lib)] static extern IntPtr WasmEdge_CallingFrameGetMemoryInstance(IntPtr frame, uint index);
    [DllImport(Lib)] static extern void WasmEdge_ModuleInstanceAddMemory(IntPtr module, WString name, IntPtr memory);
    [DllImport(Lib)] static extern WValType WasmEdge_ValTypeGenI32();
    [DllImport(Lib)] static extern WValType WasmEdge_ValTypeGenI64();
    [DllImport(Lib)] static extern IntPtr WasmEdge_FunctionTypeCreate(WValType[] args, uint argCount, WValType[] results, uint resultCount);
    [DllImport(Lib)] static extern void WasmEdge_FunctionTypeDelete(IntPtr type);
    [DllImport(Lib)] static extern IntPtr WasmEdge_FunctionInstanceCreate(IntPtr type, IntPtr func, IntPtr data, ulong cost);
    [DllImport(Lib)] static extern void WasmEdge_ModuleInstanceAddFunction(IntPtr module, WString name, IntPtr func);
    [DllImport(Lib)] static extern WResult WasmEdge_ExecutorRegisterImport(IntPtr exec, IntPtr store, IntPtr module);
    [DllImport(Lib)] static extern WResult WasmEdge_ExecutorInstantiate(IntPtr exec, out IntPtr instance, IntPtr store, IntPtr ast);
    [DllImport(Lib)] static extern IntPtr WasmEdge_ModuleInstanceFindFunction(IntPtr instance, WString name);
    [DllImport(Lib)] static extern WResult WasmEdge_ExecutorInvoke(IntPtr exec, IntPtr func, WValue* args, uint argCount, WValue* results, uint resultCount);
    [DllImport(Lib)] static extern IntPtr WasmEdge_ResultGetMessage(WResult result);
    [DllImport(Lib)] static extern IntPtr WasmEdge_FunctionInstanceGetFunctionType(IntPtr func);
    [DllImport(Lib)] static extern uint WasmEdge_FunctionTypeGetReturnsLength(IntPtr type);

    // libwasmedge from WASMEDGE_DIR/lib, else ~/.wasmedge/lib (the WasmEdge installer's location).
    static WasmEdgeHost()
    {
        NativeLibrary.SetDllImportResolver(typeof(WasmEdgeHost).Assembly, (name, assembly, path) =>
        {
            if (name != Lib) return IntPtr.Zero;
            string dir = Environment.GetEnvironmentVariable("WASMEDGE_DIR") ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".wasmedge");
            string file = OperatingSystem.IsMacOS() ? "libwasmedge.dylib" : OperatingSystem.IsWindows() ? "wasmedge.dll" : "libwasmedge.so";
            return NativeLibrary.Load(Path.Combine(dir, OperatingSystem.IsWindows() ? "bin" : "lib", file));
        });
    }

    public static string Version => Marshal.PtrToStringUTF8(WasmEdge_VersionGet()) ?? "";

    readonly IntPtr _conf, _loader, _validator, _exec, _store, _ast, _memory, _memoryType, _instance;
    readonly List<IntPtr> _modules = [];
    readonly List<HostFunc> _keepAlive = [];
    readonly WValType _i32 = WasmEdge_ValTypeGenI32(), _i64 = WasmEdge_ValTypeGenI64();

    static void Check(WResult result, string what)
    {
        if (result.Code != 0) throw new InvalidOperationException($"{what}: {Marshal.PtrToStringUTF8(WasmEdge_ResultGetMessage(result))}");
    }

    static WString Name(string s) => WasmEdge_StringCreateByCString(s);

    public WasmEdgeHost(byte[] wasm)
    {
        _conf = WasmEdge_ConfigureCreate();
        WasmEdge_ConfigureAddProposal(_conf, ProposalThreads);
        _loader = WasmEdge_LoaderCreate(_conf);
        _validator = WasmEdge_ValidatorCreate(_conf);
        _exec = WasmEdge_ExecutorCreate(_conf, IntPtr.Zero);
        _store = WasmEdge_StoreCreate();
        Check(WasmEdge_LoaderParseFromBuffer(_loader, out _ast, wasm, (uint)wasm.Length), "parse");
        Check(WasmEdge_ValidatorValidate(_validator, _ast), "validate");

        var env = WasmEdge_ModuleInstanceCreate(Name("env"));
        _memoryType = WasmEdge_MemoryTypeCreate(new WLimit { HasMax = 1, Shared = 1, Min = 32, Max = 32768 });
        _memory = WasmEdge_MemoryInstanceCreate(_memoryType);
        WasmEdge_ModuleInstanceAddMemory(env, Name("memory"), _memory);
        Register(env, "env");

        var wasi = WasmEdge_ModuleInstanceCreate(Name("wasi_snapshot_preview1"));
        WValType i32 = _i32, i64 = _i64;
        Add(wasi, "args_get", [i32, i32], [i32], (f, a, r) => Return(r, 0));
        Add(wasi, "args_sizes_get", [i32, i32], [i32], (f, a, r) =>
        {
            *(uint*)At(f, (uint)a[0].Lo, 4) = 0;
            *(uint*)At(f, (uint)a[1].Lo, 4) = 0;
            return Return(r, 0);
        });
        Add(wasi, "fd_close", [i32], [i32], (f, a, r) => Return(r, Ebadf));
        Add(wasi, "fd_fdstat_get", [i32, i32], [i32], (f, a, r) => Return(r, Ebadf));
        Add(wasi, "fd_read", [i32, i32, i32, i32], [i32], (f, a, r) => Return(r, Ebadf));
        Add(wasi, "fd_seek", [i32, i64, i32, i32], [i32], (f, a, r) => Return(r, Ebadf));
        Add(wasi, "fd_write", [i32, i32, i32, i32], [i32], (f, a, r) =>
        {
            uint iovs = (uint)a[1].Lo, count = (uint)a[2].Lo, total = 0;
            using var stderr = Console.OpenStandardError();
            for (uint k = 0; k < count; k++)
            {
                uint* iov = (uint*)At(f, iovs + 8 * k, 8);
                stderr.Write(new ReadOnlySpan<byte>(At(f, iov[0], iov[1]), (int)iov[1]));
                total += iov[1];
            }
            *(uint*)At(f, (uint)a[3].Lo, 4) = total;
            return Return(r, 0);
        });
        Add(wasi, "proc_exit", [i32], [], (f, a, r) =>
        {
            Console.Error.WriteLine($"module exited with {(int)a[0].Lo}");
            return new WResult { Code = 1 }; // WasmEdge_Result_Terminate
        });
        Add(wasi, "sched_yield", [], [i32], (f, a, r) => Return(r, 0));
        Register(wasi, "wasi_snapshot_preview1");

        var threads = WasmEdge_ModuleInstanceCreate(Name("wasi"));
        Add(threads, "thread-spawn", [i32], [i32], (f, a, r) => Return(r, -1));
        Register(threads, "wasi");

        Check(WasmEdge_ExecutorInstantiate(_exec, out _instance, _store, _ast), "instantiate");
    }

    void Register(IntPtr module, string name)
    {
        Check(WasmEdge_ExecutorRegisterImport(_exec, _store, module), $"register {name}");
        _modules.Add(module);
    }

    void Add(IntPtr module, string name, WValType[] args, WValType[] results, Body body)
    {
        HostFunc fn = (data, frame, a, r) => body(frame, a, r);
        _keepAlive.Add(fn);
        var type = WasmEdge_FunctionTypeCreate(args, (uint)args.Length, results, (uint)results.Length);
        WasmEdge_ModuleInstanceAddFunction(module, Name(name), WasmEdge_FunctionInstanceCreate(type, Marshal.GetFunctionPointerForDelegate(fn), IntPtr.Zero, 0));
        WasmEdge_FunctionTypeDelete(type);
    }

    WResult Return(WValue* results, int value)
    {
        results[0] = new WValue { Lo = (uint)value, Hi = 0, Type = _i32 };
        return new WResult { Code = 0 };
    }

    static byte* At(IntPtr frame, uint offset, uint length) =>
        (byte*)WasmEdge_MemoryInstanceGetPointer(WasmEdge_CallingFrameGetMemoryInstance(frame, 0), offset, length);

    /// Calls an export with i32 arguments; returns its i32 result, or 0 when it returns none.
    public int Call(string name, params uint[] args)
    {
        var fn = WasmEdge_ModuleInstanceFindFunction(_instance, Name(name));
        if (fn == IntPtr.Zero) throw new InvalidOperationException($"no export {name}");
        var values = args.Select(v => new WValue { Lo = v, Hi = 0, Type = _i32 }).ToArray();
        uint returns = WasmEdge_FunctionTypeGetReturnsLength(WasmEdge_FunctionInstanceGetFunctionType(fn));
        var results = new WValue[Math.Max(returns, 1)];
        fixed (WValue* a = values, r = results)
            Check(WasmEdge_ExecutorInvoke(_exec, fn, a, (uint)values.Length, r, returns), name);
        return returns > 0 ? (int)(uint)results[0].Lo : 0;
    }

    public byte[] Read(uint offset, uint length) => new ReadOnlySpan<byte>((byte*)WasmEdge_MemoryInstanceGetPointer(_memory, offset, length), (int)length).ToArray();

    public void Write(uint offset, byte[] bytes) => bytes.CopyTo(new Span<byte>((byte*)WasmEdge_MemoryInstanceGetPointer(_memory, offset, (uint)bytes.Length), bytes.Length));

    public void Dispose()
    {
        WasmEdge_ModuleInstanceDelete(_instance);
        foreach (var module in _modules) WasmEdge_ModuleInstanceDelete(module);
        WasmEdge_MemoryTypeDelete(_memoryType);
        WasmEdge_ASTModuleDelete(_ast);
        WasmEdge_StoreDelete(_store);
        WasmEdge_ExecutorDelete(_exec);
        WasmEdge_ValidatorDelete(_validator);
        WasmEdge_LoaderDelete(_loader);
        WasmEdge_ConfigureDelete(_conf);
    }
}
