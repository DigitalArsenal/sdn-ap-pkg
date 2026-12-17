# SDN-AP from Python

This example builds three synthetic `$OCM` element sets (LEO and GEO under SGP4XP, a Molniya-like HEO under SGP4) and a
`$PCF` configuration (`THEORY` UNSPECIFIED, `OUTPUT` TEME at 600 s) with the Python SDS binding, wraps them in a
`$PIV` invoke request (one `TAB` frame per input, port `ocm` or `configuration`, payloads 8-byte aligned in one arena), checks the pinned module's
SHA-256, instantiates it on wasmtime (Cranelift), calls `__wasm_call_ctors`, then `plugin_alloc`, `plugin_invoke_stream` and
`plugin_free` (the module ABI's direct surface), and decodes the `$PIV` response and its three `$OEM` ephemerides
(145 states each) with the binding. It writes `out/py.oem` (each `$OEM`, size-prefixed, in order) and prints a summary;
`node ../run-all.e2e.mjs` checks the file is byte-identical to the JavaScript reference.

wasmtime-py creates the shared memory (`SharedMemory`, threads enabled). wasmtime-py 50.0.1's `SharedMemory._as_extern` wraps its handle in one pointer too many, so `main.py` subclasses it to hand the linker the handle itself.

## Run

```sh
./run.sh [module.wasm] [out-dir]
```

Defaults: `../module/sdn-ap.wasm` and `../out`. The first run fetches and builds what it needs; later runs reuse it.

## Toolchain (as run for this gallery)

- Python 3.14.7
- PyPI `wasmtime` 50.0.1, `flatbuffers` 25.12.19 (`requirements.txt`, in `build/venv`)
- SDS 1.276.0 Python binding from the SDS release archives (`../sds/fetch.mjs`)

Runtime: wasmtime-py 50.0.1, host: wasmtime (Cranelift). SDS binding: SDS release archives (Python).

Source: [`main.py`](main.py).
