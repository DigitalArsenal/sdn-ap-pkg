# SDN-AP from Swift

This example builds three synthetic `$OCM` element sets (LEO and GEO under SGP4XP, a Molniya-like HEO under SGP4) and a
`$PCF` configuration (`THEORY` UNSPECIFIED, `OUTPUT` TEME at 600 s) with the Swift SDS binding, wraps them in a
`$PIV` invoke request (one `TAB` frame per input, port `ocm` or `configuration`, payloads 8-byte aligned in one arena), checks the pinned module's
SHA-256, instantiates it on WasmEdge C API (CWasmEdge module map), calls `__wasm_call_ctors`, then `plugin_alloc`, `plugin_invoke_stream` and
`plugin_free` (the module ABI's direct surface), and decodes the `$PIV` response and its three `$OEM` ephemerides
(145 states each) with the binding. It writes `out/sw.oem` (each `$OEM`, size-prefixed, in order) and prints a summary;
`node ../run-all.e2e.mjs` checks the file is byte-identical to the JavaScript reference.

WasmEdge's C API through a `CWasmEdge` module map. The FlatBuffers Swift runtime builds as its `Common` and `FlatBuffers` modules.

## Run

```sh
./run.sh [module.wasm] [out-dir]
```

Defaults: `../module/sdn-ap.wasm` and `../out`. The first run fetches and builds what it needs; later runs reuse it.

## Toolchain (as run for this gallery)

- Swift 6.3.3 (swiftlang-6.3.3.1.3), macOS
- WasmEdge 0.16.4
- SDS 1.276.0 Swift binding from the SDS release archives; FlatBuffers Swift runtime from `wasm-v26.1.38`

Runtime: WasmEdge 0.16.4, host: WasmEdge C API (CWasmEdge module map). SDS binding: SDS release archives (Swift).

Source: [`main.swift`](main.swift).
