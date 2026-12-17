# SDN-AP from Kotlin

This example builds three synthetic `$OCM` element sets (LEO and GEO under SGP4XP, a Molniya-like HEO under SGP4) and a
`$PCF` configuration (`THEORY` UNSPECIFIED, `OUTPUT` TEME at 600 s) with the Java SDS binding, wraps them in a
`$PIV` invoke request (one `TAB` frame per input, port `ocm` or `configuration`, payloads 8-byte aligned in one arena), checks the pinned module's
SHA-256, instantiates it on WasmEdge through Java's Foreign Function and Memory API (`java.lang.foreign`), calls `__wasm_call_ctors`, then `plugin_alloc`, `plugin_invoke_stream` and
`plugin_free` (the module ABI's direct surface), and decodes the `$PIV` response and its three `$OEM` ephemerides
(145 states each) with the binding. It writes `out/kt.oem` (each `$OEM`, size-prefixed, in order) and prints a summary;
`node ../run-all.e2e.mjs` checks the file is byte-identical to the JavaScript reference.

The example builds its inputs and reads the response with the SDS Kotlin binding, compiled with `main.kt` on the FlatBuffers Java runtime, and runs the module on WasmEdge through `../java/WasmEdgeHost.java`.

## Run

```sh
./run.sh [module.wasm] [out-dir]
```

Defaults: `../module/sdn-ap.wasm` and `../out`. The first run fetches and builds what it needs; later runs reuse it.

## Toolchain (as run for this gallery)

- Kotlin 2.2.20 (`kotlinc`), OpenJDK 25.0.2 (`java.lang.foreign`)
- WasmEdge 0.16.4 (`WASMEDGE_DIR`, else `~/.wasmedge`)
- SDS 1.276.0 Kotlin binding from the SDS release archives (`../sds/fetch.mjs`); `WasmEdgeHost` and the FlatBuffers Java runtime through `../java/jvm-deps.sh`

Runtime: WasmEdge 0.16.4, host: WasmEdge C API through `java.lang.foreign`. SDS binding: SDS release archives (Kotlin).

Source: [`main.kt`](main.kt).
