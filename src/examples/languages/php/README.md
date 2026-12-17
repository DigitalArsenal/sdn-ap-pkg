# SDN-AP from PHP

This example builds three synthetic `$OCM` element sets (LEO and GEO under SGP4XP, a Molniya-like HEO under SGP4) and a
`$PCF` configuration (`THEORY` UNSPECIFIED, `OUTPUT` TEME at 600 s) with the PHP SDS binding, wraps them in a
`$PIV` invoke request (one `TAB` frame per input, port `ocm` or `configuration`, payloads 8-byte aligned in one arena), checks the pinned module's
SHA-256, instantiates it on WasmEdge C API through PHP FFI, calls `__wasm_call_ctors`, then `plugin_alloc`, `plugin_invoke_stream` and
`plugin_free` (the module ABI's direct surface), and decodes the `$PIV` response and its three `$OEM` ephemerides
(145 states each) with the binding. It writes `out/php.oem` (each `$OEM`, size-prefixed, in order) and prints a summary;
`node ../run-all.e2e.mjs` checks the file is byte-identical to the JavaScript reference.

PHP FFI declares the part of WasmEdge's C API the example uses.

## Run

```sh
./run.sh [module.wasm] [out-dir]
```

Defaults: `../module/sdn-ap.wasm` and `../out`. The first run fetches and builds what it needs; later runs reuse it.

## Toolchain (as run for this gallery)

- PHP 8.4.14 with the FFI extension (`run.sh` passes `-d ffi.enable=1`)
- WasmEdge 0.16.4
- SDS 1.276.0 PHP binding from the SDS release archives; FlatBuffers PHP runtime from `wasm-v26.1.38`

Runtime: WasmEdge 0.16.4, host: WasmEdge C API through PHP FFI. SDS binding: SDS release archives (PHP).

Source: [`main.php`](main.php).
