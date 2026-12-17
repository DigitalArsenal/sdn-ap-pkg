# SDN-AP from C#

This example builds three synthetic `$OCM` element sets (LEO and GEO under SGP4XP, a Molniya-like HEO under SGP4) and a
`$PCF` configuration (`THEORY` UNSPECIFIED, `OUTPUT` TEME at 600 s) with the C# SDS binding, wraps them in a
`$PIV` invoke request (one `TAB` frame per input, port `ocm` or `configuration`, payloads 8-byte aligned in one arena), checks the pinned module's
SHA-256, instantiates it on WasmEdge C API through P/Invoke, calls `__wasm_call_ctors`, then `plugin_alloc`, `plugin_invoke_stream` and
`plugin_free` (the module ABI's direct surface), and decodes the `$PIV` response and its three `$OEM` ephemerides
(145 states each) with the binding. It writes `out/cs.oem` (each `$OEM`, size-prefixed, in order) and prints a summary;
`node ../run-all.e2e.mjs` checks the file is byte-identical to the JavaScript reference.

The wasmtime .NET binding cannot create a shared memory, so `WasmEdge.cs` drives WasmEdge's C API through P/Invoke. The binding repeats each included table in every standard's directory; `run.sh` compiles one copy of each.

## Run

```sh
./run.sh [module.wasm] [out-dir]
```

Defaults: `../module/sdn-ap.wasm` and `../out`. The first run fetches and builds what it needs; later runs reuse it.

## Toolchain (as run for this gallery)

- .NET SDK 10.0.402 (C# 14; `DOTNET`, else a `dotnet` with a 10.x SDK, else `~/.dotnet/dotnet`)
- WasmEdge 0.16.4
- SDS 1.276.0 C# binding from the SDS release archives; FlatBuffers C# runtime sources from `wasm-v26.1.38`

Runtime: WasmEdge 0.16.4, host: WasmEdge C API through P/Invoke. SDS binding: SDS release archives (C#).

Source: [`Program.cs`](Program.cs).
