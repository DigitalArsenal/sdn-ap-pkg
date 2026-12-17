# The pinned SDN-AP module

Each example loads the `evaluate` build of SDN-AP for `wasm32-wasip1-threads`.
The examples run it on one thread. They verify the loadable bytes against the
pinned SHA-256 before calling WebAssembly. This checks file integrity only.

[The manifest](../index.json) identifies the module, version, source commit and
both file digests. [The build record](build-provenance.txt) gives the inputs
and the last change in the [modules repository](https://github.com/DigitalArsenal/space-data-network-modules).
[The checksum](sdn-ap.wasm.sha256) covers the WebAssembly bytes after removing
the signature trailer from the package bundle.

The installed example command extracts this module from the package and
keeps the original bundle in the project's `package/wasm` directory. Run
`node run-all.e2e.mjs` from the project's `examples` directory to compare
both files, provenance, notices, licenses and all program outputs against
the fixed reference.

## License

The module is PolyForm Noncommercial 1.0.0 (versions released before 2026-11-08 stay under Apache-2.0). Its SGP4/SDP4 base is written clean room from Spacetrack Report No. 3 (Hoots and Roehrich
1980) and the corrections documented in Vallado, Crawford, Hujsak and Kelso (2006). [NOTICE](NOTICE) lists every
third-party input the module embeds and the terms of each; the license texts it names are in [LICENSES](LICENSES).
