# SDN-AP from Rust

This example builds three synthetic `$OCM` element sets (LEO and GEO under SGP4XP, a Molniya-like HEO under SGP4) and a
`$PCF` configuration (`THEORY` UNSPECIFIED, `OUTPUT` TEME at 600 s) with the Rust SDS binding, wraps them in a
`$PIV` invoke request (one `TAB` frame per input, port `ocm` or `configuration`, payloads 8-byte aligned in one arena), checks the pinned module's
SHA-256, instantiates it on wasmtime (Cranelift), calls `__wasm_call_ctors`, then `plugin_alloc`, `plugin_invoke_stream` and
`plugin_free` (the module ABI's direct surface), and decodes the `$PIV` response and its three `$OEM` ephemerides
(145 states each) with the binding. It writes `out/rs.oem` (each `$OEM`, size-prefixed, in order) and prints a summary;
`node ../run-all.e2e.mjs` checks the file is byte-identical to the JavaScript reference.

wasmtime with the `threads` feature; `SharedMemory::new` provides `env.memory`. The arena is started with a marker `Push` type that declares 8-byte alignment.

## Run

```sh
./run.sh [module.wasm] [out-dir]
```

Defaults: `../module/sdn-ap.wasm` and `../out`. The first run fetches and builds what it needs; later runs reuse it.

## Toolchain (as run for this gallery)

- Rust 1.99.0 (cargo 1.99.0)
- crates `wasmtime` 50.0.0 (features cranelift, runtime, std, threads), `spacedatastandards-org` 1.276.0, `flatbuffers` 25.12.19, `sha2` 0.10.9 (`Cargo.toml`, `Cargo.lock`)

Runtime: wasmtime 50.0.0, host: wasmtime (Cranelift). SDS binding: crates.io spacedatastandards-org 1.276.0.

Source: [`main.rs`](src/main.rs).
