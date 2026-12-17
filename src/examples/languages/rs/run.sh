#!/bin/sh
# Copyright 2026 Edgesource Corporation
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
#
# SDN-AP from Rust: ./run.sh [module.wasm] [out-dir]
# SDS 1.276.0 (spacedatastandards-org) and wasmtime from crates.io (Cargo.toml, Cargo.lock).
set -eu
cd "$(dirname "$0")"
CARGO_TARGET_DIR=build/target cargo run --quiet --release --locked -- "${1:-../module/sdn-ap.wasm}" "${2:-../out}"
