# SDN-AP from TypeScript

This example builds three synthetic `$OCM` element sets (LEO and GEO under SGP4XP, a Molniya-like HEO under SGP4) and a
`$PCF` configuration (`THEORY` UNSPECIFIED, `OUTPUT` TEME at 600 s) with the TypeScript SDS binding, wraps them in a
`$PIV` invoke request (one `TAB` frame per input, port `ocm` or `configuration`, payloads 8-byte aligned in one arena), checks the pinned module's
SHA-256, instantiates it on WebAssembly (V8), calls `__wasm_call_ctors`, then `plugin_alloc`, `plugin_invoke_stream` and
`plugin_free` (the module ABI's direct surface), and decodes the `$PIV` response and its three `$OEM` ephemerides
(145 states each) with the binding. It writes `out/ts.oem` (each `$OEM`, size-prefixed, in order) and prints a summary;
`node ../run-all.e2e.mjs` checks the file is byte-identical to the JavaScript reference.

Same host as the JavaScript example, typed. The SDS TypeScript sources (npm `spacedatastandards.org/lib/ts`) compile with `main.ts` under `tsc`.

## Run

```sh
./run.sh [module.wasm] [out-dir]
```

Defaults: `../module/sdn-ap.wasm` and `../out`. The first run fetches and builds what it needs; later runs reuse it.

## Toolchain (as run for this gallery)

- Node 25.4.0
- TypeScript 5.9.3, `@types/node` 25.9.9
- npm `spacedatastandards.org` 1.276.0 (`lib/ts`), `flatbuffers` 25.9.23

Runtime: Node 25.4.0, host: WebAssembly (V8). SDS binding: npm spacedatastandards.org 1.276.0 (lib/ts).

Source: [`main.ts`](main.ts).
