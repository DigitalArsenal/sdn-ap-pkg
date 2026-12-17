# SDN-AP examples

Use the working copy created by the installed example command. The source
directory inside the SDK contains templates. Build dependencies and the
loadable module belong in your working copy.

```sh
node "$AP_DIR/examples/languages.mjs" sdn-ap-lab
cd sdn-ap-lab/examples
node run-all.e2e.mjs --only js,module
```

The project contains the program sources, a locked dependency list and the
synthetic reference output. The first run downloads toolchain dependencies.

SDN-AP, the Space Data Network advanced propagator, is one WebAssembly module. These examples run it from every
language Space Data Standards (SDS 1.276.0) generates code for. Each one builds three `$OCM` element sets and a `$PCF`
configuration with its language's SDS binding (one `$OCM` per element set is the whole input; the `$PCF` carries no
forces), calls the module's `propagate` method through the module ABI, and decodes the `$OEM` ephemerides it returns.
All of them produce the same bytes.

| Language | Runtime | Example |
| --- | --- | --- |
| C++ | WasmEdge 0.16.4, C API | [cpp](cpp/README.md) |
| C# | WasmEdge 0.16.4, C API through P/Invoke | [cs](cs/README.md) |
| Dart | WasmEdge 0.16.4, C API through dart:ffi | [dart](dart/README.md) |
| Go | wazero 1.12.0 | [go](go/README.md) |
| Java | Chicory 1.7.5 | [java](java/README.md) |
| JavaScript | Node 25 (V8), the reference | [js](js/README.md) |
| Kotlin | Chicory 1.7.5, the SDS Java binding | [kt](kt/README.md) |
| Lobster | WasmEdge 0.16.4 through Lobster's native C++ interface | [lob](lob/README.md) |
| PHP | WasmEdge 0.16.4, C API through FFI | [php](php/README.md) |
| Python | wasmtime-py 50.0.1 | [py](py/README.md) |
| Rust | wasmtime 50.0.0 | [rs](rs/README.md) |
| Swift | WasmEdge 0.16.4, C API | [sw](sw/README.md) |
| TypeScript | Node 25 (V8) | [ts](ts/README.md) |

## How every example calls the module

1. Build the inputs with the SDS binding: three `$OCM` sets (NORAD 90001 to 90003; LEO and GEO under SGP4XP, a
   Molniya-like HEO under SGP4; epoch 2026-10-20T12:00:00 UTC) and one `$PCF` (`THEORY` UNSPECIFIED, so each set runs
   under its own theory; `OUTPUT` in TEME at 600 s steps over the default day; no `FORCES`). Each `$OCM` carries
   `MEAN_ELEMENTS` with `MEAN_ELEMENT_THEORY` written, `PERTURBATIONS` with its theory's forces (SGP4XP: Jacchia 1970
   on the theory's own flux model, no density correction, no gravity terms, EGM-96; SGP4: WGS-72, `WEATHER_SOURCE`
   NONE), `METADATA.NORAD_CAT_ID`, `TRAJ_REF_FRAME` TEMEOFDATE and `ORB_AVERAGING` (BROUWER; KOZAI for SGP4).
2. Wrap them in a `$PIV` request for method `propagate`: one `TAB` frame per input (port `ocm` or `configuration`,
   its type reference, offset and size), the payloads in one arena, each on an 8-byte boundary.
3. Check the module's SHA-256 (`module/sdn-ap.wasm.sha256`), then instantiate it. It is built for
   `wasm32-wasip1-threads`, so the host supplies a shared `env.memory` (32 to 32,768 pages), nine
   `wasi_snapshot_preview1` calls and `wasi.thread-spawn`. `propagate` calls none of the WASI functions;
   `thread-spawn` refuses, and the module computes on the calling thread.
4. Call `__wasm_call_ctors()`, then `plugin_alloc` for the request and a 4-byte length, `plugin_invoke_stream(request,
   size, length)`, which returns the `$PIV` response, and `plugin_free` for each buffer.
5. Decode the response (`STATUS` OK) and its three `$OEM` outputs (145 states each) with the binding.

Each example writes `out/<id>.oem`, the `$OEM` outputs in order, each size-prefixed (a little-endian uint32 length,
then the bytes). The check below reports the length and SHA-256 of [`expected/propagate.oem`](expected/propagate.oem)
and requires every language to reproduce it byte for byte. The inputs are synthetic. This checks interoperability.
Orbit accuracy requires a separate comparison with observations.

## Check them all

```sh
node run-all.e2e.mjs [--only js,ts,module]
```

It runs every example in [`index.json`](index.json) (or those `--only` names), the JavaScript one first as the
reference, checks the reference is `expected/propagate.oem` byte for byte, asserts that each output's SHA-256 is the
reference's, and checks that `module/` is the copy the package ships (`module`), then prints a table of language,
runtime, version, result and time. A language whose toolchain is missing is named with the reason (and fails the run
unless `--allow-missing` is given).

`index.json` describes each example (language, SDS source, runtime, toolchain, source file) for the gallery.

## Data and licenses

The element sets are synthetic. The examples are PolyForm Noncommercial 1.0.0 (© Edgesource Corporation). The module's license and
notices are in [`module/`](module/README.md).
