#!/bin/sh
# Copyright 2026 Edgesource Corporation
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
#
# SDN-AP from C++: ./run.sh [module.wasm] [out-dir]
# The SDS 1.276.0 C++ headers from the SDS release archives (../sds/fetch.mjs), the
# FlatBuffers runtime (wasm-v26.1.38, 25.12.19) headers (../sds/fetch-flatbuffers.mjs) and WasmEdge 0.16.4's C API
# from WASMEDGE_DIR (default ~/.wasmedge, the WasmEdge installer's location).
set -eu
cd "$(dirname "$0")"
WASMEDGE_DIR="${WASMEDGE_DIR:-$HOME/.wasmedge}"
node ../sds/fetch.mjs cpp sds
FLATBUFFERS="$(node ../sds/fetch-flatbuffers.mjs)"
mkdir -p build
if [ ! -x build/sdn-ap-example ] || [ main.cpp -nt build/sdn-ap-example ]; then
  c++ -std=c++17 -O2 -Wall -I sds -I "$FLATBUFFERS/include" -I "$WASMEDGE_DIR/include" main.cpp \
    -L "$WASMEDGE_DIR/lib" -lwasmedge -Wl,-rpath,"$WASMEDGE_DIR/lib" -o build/sdn-ap-example
fi
build/sdn-ap-example "${1:-../module/sdn-ap.wasm}" "${2:-../out}"
