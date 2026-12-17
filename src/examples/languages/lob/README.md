# SDN-AP from Lobster

This example builds three synthetic `$OCM` element sets (LEO and GEO under SGP4XP, a Molniya-like HEO under SGP4) and
a `$PCF` configuration (`THEORY` UNSPECIFIED, `OUTPUT` TEME at 600 s) with the Lobster SDS binding, wraps them in a
`$PIV` invoke request (one `TAB` frame per input, port `ocm` or `configuration`, payloads 8-byte aligned in one arena), checks the pinned module's
SHA-256, instantiates it on WasmEdge, calls `__wasm_call_ctors`, then `plugin_alloc`, `plugin_invoke_stream` and
`plugin_free` (the module ABI's direct surface), and decodes the `$PIV` response and its three `$OEM` ephemerides
(145 states each) with the binding. It writes `out/lob.oem` (each `$OEM`, size-prefixed, in order) and prints a summary;
`node ../run-all.e2e.mjs` checks the file is byte-identical to the JavaScript reference.

Lobster has no WebAssembly runtime, so `run.sh` builds Lobster v2026.8 (console build with its JIT) from source with one
more builtin group, `wasmedge.*` ([`bridge/wasmedge_builtins.cpp`](bridge/wasmedge_builtins.cpp)): `BUILTIN`
definitions in a builtin group, Lobster's native C++ interface, registered by a copy of Lobster's `main.cpp` that also
calls `RegisterWasmEdgeBuiltins`. The builtins load the module on WasmEdge's C API (the shared memory, the WASI calls
and `wasi.thread-spawn` live in the bridge), call exports with i32 arguments, read and write the module's memory, and
hash bytes. Everything else (the SDS binding, the `$PIV` envelope, the ABI calls, the decoding) is Lobster in
[`main.lobster`](main.lobster).

Two things need care:

- The FlatBuffers Lobster builder resets its largest alignment in `StartObject`, so a buffer whose 8-byte fields come
  before its last table finishes 4-aligned and fails the module's verifier. `finish()` in `main.lobster` restores the
  alignment before the builder pads the buffer.
- SDS 1.276.0's Lobster binding returns the elements of a vector of enums or bools as the raw integer (flatc's Lobster
  generator casts scalar fields, not vector elements; eight accessors in OCM, PCF and PRW), which Lobster's type checker
  refuses. `run.sh` casts each such accessor as the generator casts a scalar field.

The Lobster builder skips a value equal to its field's default: `MEAN_ELEMENT_THEORY` defaults to UNSPECIFIED, so
SGP4XP (1) and SGP4 (0) are both written, and the module refuses a set without it (`mean-element-theory-unspecified`).

## Run

```sh
./run.sh [module.wasm] [out-dir]
```

Defaults: `../module/sdn-ap.wasm` and `../out`. The first run clones and builds Lobster (about a minute on 16 jobs);
later runs reuse `build/lobster-wasmedge`.

## Toolchain (as run for this gallery)

- Lobster v2026.8 (`acc66d71978ae5525be1356aa622fbaa9a57e848`), built from source with the bridge: CMake 4.0.0,
  Apple clang 21.0.0 (C++20)
- WasmEdge 0.16.4 (`WASMEDGE_DIR`, default `~/.wasmedge`)
- SDS 1.276.0 Lobster binding from the SDS release archives (`../sds/fetch.mjs`); the FlatBuffers Lobster runtime from
  DigitalArsenal/flatbuffers `wasm-v26.1.38` (`../sds/fetch-flatbuffers.mjs`)
- git, Node (for the fetch scripts)

Runtime: WasmEdge 0.16.4, host: WasmEdge C API through Lobster's native C++ interface. SDS binding: SDS release
archives (Lobster).

Source: [`main.lobster`](main.lobster), [`bridge/wasmedge_builtins.cpp`](bridge/wasmedge_builtins.cpp),
[`bridge/CMakeLists.txt`](bridge/CMakeLists.txt).
