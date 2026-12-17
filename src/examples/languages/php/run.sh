#!/bin/sh
# Copyright 2026 Edgesource Corporation
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
#
# SDN-AP from PHP: ./run.sh [module.wasm] [out-dir]
# The SDS 1.276.0 PHP binding from the SDS release archives (../sds/fetch.mjs), the
# FlatBuffers runtime (wasm-v26.1.38, 25.12.19) PHP runtime (../sds/fetch-flatbuffers.mjs) and WasmEdge 0.16.4 from
# WASMEDGE_DIR (default ~/.wasmedge) through the FFI extension (ffi.enable=preload or on: the
# CLI may use it).
set -eu
cd "$(dirname "$0")"
node ../sds/fetch.mjs php sds
FLATBUFFERS_DIR="$(node ../sds/fetch-flatbuffers.mjs)" php -d ffi.enable=1 main.php "${1:-../module/sdn-ap.wasm}" "${2:-../out}"
