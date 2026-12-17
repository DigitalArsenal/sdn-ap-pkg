# SDN-AP from Go

This example builds three synthetic `$OCM` element sets (LEO and GEO under SGP4XP, a Molniya-like HEO under SGP4) and a
`$PCF` configuration (`THEORY` UNSPECIFIED, `OUTPUT` TEME at 600 s) with the Go SDS binding, wraps them in a
`$PIV` invoke request (one `TAB` frame per input, port `ocm` or `configuration`, payloads 8-byte aligned in one arena), checks the pinned module's
SHA-256, instantiates it on wazero (pure Go, threads feature), calls `__wasm_call_ctors`, then `plugin_alloc`, `plugin_invoke_stream` and
`plugin_free` (the module ABI's direct surface), and decodes the `$PIV` response and its three `$OEM` ephemerides
(145 states each) with the binding. It writes `out/go.oem` (each `$OEM`, size-prefixed, in order) and prints a summary;
`node ../run-all.e2e.mjs` checks the file is byte-identical to the JavaScript reference.

wazero has no host-side shared memory: a 21-byte module exporting one (shared, 32 to 32,768 pages) is instantiated as `env`. SDS tables and enumerations with lowercase names are unexported in Go; the exported `Enum` maps and a one-line generic helper reach them. `MEAN_ELEMENT_THEORY` defaults to UNSPECIFIED, so Go's builder, which skips a value equal to its default, writes SGP4XP (1) and SGP4 (0) alike; the module refuses a set whose theory is not written (`mean-element-theory-unspecified`).

## Run

```sh
./run.sh [module.wasm] [out-dir]
```

Defaults: `../module/sdn-ap.wasm` and `../out`. The first run fetches and builds what it needs; later runs reuse it.

## Toolchain (as run for this gallery)

- Go 1.26.1
- `github.com/tetratelabs/wazero` v1.12.0, `github.com/DigitalArsenal/spacedatastandards.org/lib/go` v1.276.0, `github.com/google/flatbuffers` v25.12.19+incompatible (`go.mod`, `go.sum`)

Runtime: wazero 1.12.0, host: wazero (pure Go, threads feature). SDS binding: Go module github.com/DigitalArsenal/spacedatastandards.org/lib/go v1.276.0.

Source: [`main.go`](main.go).
