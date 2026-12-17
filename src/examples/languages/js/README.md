# SDN-AP from JavaScript

This example builds three synthetic `$OCM` element sets (LEO and GEO under SGP4XP, a Molniya-like HEO under SGP4) and a
`$PCF` configuration (`THEORY` UNSPECIFIED, `OUTPUT` TEME at 600 s) with the JavaScript SDS binding, wraps them in a
`$PIV` invoke request (one `TAB` frame per input, port `ocm` or `configuration`, payloads 8-byte aligned in one arena), checks the pinned module's
SHA-256, instantiates it on WebAssembly (V8), calls `__wasm_call_ctors`, then `plugin_alloc`, `plugin_invoke_stream` and
`plugin_free` (the module ABI's direct surface), and decodes the `$PIV` response and its three `$OEM` ephemerides
(145 states each) with the binding. It writes `out/js.oem` (each `$OEM`, size-prefixed, in order) and prints a summary;
`node ../run-all.e2e.mjs` checks the file is byte-identical to the JavaScript reference.

The host is about 40 lines: a shared `WebAssembly.Memory`, nine `wasi_snapshot_preview1` stubs (`fd_write` forwards diagnostics to stderr, the rest return EBADF) and a `wasi.thread-spawn` that refuses, so the module runs single-threaded. This example is the reference the others are compared with; its output matches the Module SDK's own browser host byte for byte.

## Run

```sh
./run.sh [module.wasm] [out-dir]
```

Defaults: `../module/sdn-ap.wasm` and `../out`. The first run fetches and builds what it needs; later runs reuse it.

## Toolchain (as run for this gallery)

- Node 25.4.0
- npm `spacedatastandards.org` 1.276.0, `flatbuffers` 25.9.23 (`../package.json`)

Runtime: Node 25.4.0, host: WebAssembly (V8). SDS binding: npm spacedatastandards.org 1.276.0.

Source: [`main.mjs`](main.mjs).
