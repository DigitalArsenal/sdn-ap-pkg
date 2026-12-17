# SDN-AP from Dart

This example builds three synthetic `$OCM` element sets (LEO and GEO under SGP4XP, a Molniya-like HEO under SGP4) and a
`$PCF` configuration (`THEORY` UNSPECIFIED, `OUTPUT` TEME at 600 s) with the Dart SDS binding, wraps them in a
`$PIV` invoke request (one `TAB` frame per input, port `ocm` or `configuration`, payloads 8-byte aligned in one arena), checks the pinned module's
SHA-256, instantiates it on WasmEdge C API through dart:ffi, calls `__wasm_call_ctors`, then `plugin_alloc`, `plugin_invoke_stream` and
`plugin_free` (the module ABI's direct surface), and decodes the `$PIV` response and its three `$OEM` ephemerides
(145 states each) with the binding. It writes `out/dart.oem` (each `$OEM`, size-prefixed, in order) and prints a summary;
`node ../run-all.e2e.mjs` checks the file is byte-identical to the JavaScript reference.

WasmEdge's C API through `dart:ffi`. `bin/main.dart` imports the SDS package as published (`package:spacedatastandards/<standard>/main_generated.dart`). The Dart builder aligns byte lists to 4; eight zero bytes first put the arena on an 8-byte boundary. Its generated adders pass no default, so every value given is written: `MEAN_ELEMENT_THEORY` (default UNSPECIFIED) is present for SGP4XP (1) and SGP4 (0) alike, and the module refuses a set without it (`mean-element-theory-unspecified`).

## Run

```sh
./run.sh [module.wasm] [out-dir]
```

Defaults: `../module/sdn-ap.wasm` and `../out`. The first run fetches and builds what it needs; later runs reuse it.

## Toolchain (as run for this gallery)

- Dart 3.7.2
- pub `spacedatastandards` 1.276.0, `flat_buffers` 23.5.26, `ffi` 2.1.4, `crypto` 3.0.6 (`pubspec.yaml`, `pubspec.lock`)
- WasmEdge 0.16.4
- Node (to read the package location)

Runtime: WasmEdge 0.16.4, host: WasmEdge C API through dart:ffi. SDS binding: pub.dev spacedatastandards 1.276.0.

Source: [`main.dart`](bin/main.dart).
