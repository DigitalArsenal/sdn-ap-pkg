# SDN-AP from C++

This example builds three synthetic `$OCM` element sets (LEO and GEO under SGP4XP, a Molniya-like HEO under SGP4) and a
`$PCF` configuration (`THEORY` UNSPECIFIED, `OUTPUT` TEME at 600 s) with the C++ SDS binding, wraps them in a
`$PIV` invoke request (one `TAB` frame per input, port `ocm` or `configuration`, payloads 8-byte aligned in one arena), checks the pinned module's
SHA-256, instantiates it on WasmEdge C API, calls `__wasm_call_ctors`, then `plugin_alloc`, `plugin_invoke_stream` and
`plugin_free` (the module ABI's direct surface), and decodes the `$PIV` response and its three `$OEM` ephemerides
(145 states each) with the binding. It writes `out/cpp.oem` (each `$OEM`, size-prefixed, in order) and prints a summary;
`node ../run-all.e2e.mjs` checks the file is byte-identical to the JavaScript reference.

WasmEdge's C API: a `WasmEdge_MemoryInstanceContext` with a shared limit, host modules for `wasi_snapshot_preview1` and `wasi`, `WasmEdge_ExecutorInvoke` for each export. `sha256.hpp` checks the module.

## Run

```sh
./run.sh [module.wasm] [out-dir]
```

Defaults: `../module/sdn-ap.wasm` and `../out`. The first run fetches and builds what it needs; later runs reuse it.

## Toolchain (as run for this gallery)

- Apple clang 21.0.0 (C++17)
- WasmEdge 0.16.4 (`WASMEDGE_DIR`, default `~/.wasmedge`, from the WasmEdge installer)
- SDS 1.276.0 C++ headers from the SDS release archives; FlatBuffers headers from DigitalArsenal/flatbuffers `wasm-v26.1.38` (`../sds/fetch-flatbuffers.mjs`)
- Node (for the fetch scripts)

Runtime: WasmEdge 0.16.4, host: WasmEdge C API. SDS binding: SDS release archives (C++ headers).

Source: [`main.cpp`](main.cpp).
