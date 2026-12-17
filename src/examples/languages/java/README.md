# SDN-AP from Java

This example builds three synthetic `$OCM` element sets (LEO and GEO under SGP4XP, a Molniya-like HEO under SGP4) and a
`$PCF` configuration (`THEORY` UNSPECIFIED, `OUTPUT` TEME at 600 s) with the Java SDS binding, wraps them in a
`$PIV` invoke request (one `TAB` frame per input, port `ocm` or `configuration`, payloads 8-byte aligned in one arena), checks the pinned module's
SHA-256, instantiates it on WasmEdge through Java's Foreign Function and Memory API (`java.lang.foreign`), calls `__wasm_call_ctors`, then `plugin_alloc`, `plugin_invoke_stream` and
`plugin_free` (the module ABI's direct surface), and decodes the `$PIV` response and its three `$OEM` ephemerides
(145 states each) with the binding. It writes `out/java.oem` (each `$OEM`, size-prefixed, in order) and prints a summary;
`node ../run-all.e2e.mjs` checks the file is byte-identical to the JavaScript reference.

`WasmEdgeHost` drives WasmEdge's C API through `java.lang.foreign` with the threads proposal: a shared memory (`env.memory`, 32 to 32,768 pages) is registered on `env`. The SDS Java binding has no package, so `Main` sits in the unnamed package. Maven Central's FlatBuffers Java runtime stops at 25.2.10, older than the binding's version check, so `jvm-deps.sh` compiles the runtime from source with the binding (one copy of each repeated class).

## Run

```sh
./run.sh [module.wasm] [out-dir]
```

Defaults: `../module/sdn-ap.wasm` and `../out`. The first run fetches and builds what it needs; later runs reuse it.

## Toolchain (as run for this gallery)

- OpenJDK 25.0.2 (`java.lang.foreign`)
- WasmEdge 0.16.4 (`WASMEDGE_DIR`, else `~/.wasmedge`)
- SDS 1.276.0 Java binding from the SDS release archives; FlatBuffers Java runtime sources from `wasm-v26.1.38`
- Node

Runtime: WasmEdge 0.16.4, host: WasmEdge C API through `java.lang.foreign`. SDS binding: SDS release archives (Java).

Source: [`Main.java`](Main.java), [`WasmEdgeHost.java`](WasmEdgeHost.java).
