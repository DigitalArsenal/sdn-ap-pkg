#!/bin/sh
# Copyright 2026 Edgesource Corporation
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
#
# SDN-AP from Swift: ./run.sh [module.wasm] [out-dir]
# The FlatBuffers runtime (wasm-v26.1.38, 25.12.19) Swift runtime (../sds/fetch-flatbuffers.mjs) builds as its
# Common and FlatBuffers modules; the SDS 1.276.0 Swift binding (../sds/fetch.mjs: one
# main_generated.swift per standard, renamed per standard so the names stay unique)
# compiles with main.swift; WasmEdge 0.16.4's C API from WASMEDGE_DIR (default ~/.wasmedge)
# imports as CWasmEdge.
set -eu
cd "$(dirname "$0")"
WASMEDGE_DIR="${WASMEDGE_DIR:-$HOME/.wasmedge}"
node ../sds/fetch.mjs sw sds
FLATBUFFERS="$(node ../sds/fetch-flatbuffers.mjs)"
mkdir -p build/sds-src build/CWasmEdge build/modules
if [ ! -f build/modules/FlatBuffers.swiftmodule ]; then
  for module in Common FlatBuffers; do
    swiftc -O -parse-as-library -emit-library -static -suppress-warnings -module-name "$module" -I build/modules \
      -emit-module-path "build/modules/$module.swiftmodule" -o "build/modules/lib$module.a" \
      $(find "$FLATBUFFERS/swift/Sources/$module" -name '*.swift' -not -path '*.docc/*')
  done
fi
for dir in sds/*/; do s="$(basename "$dir")"; cp "$dir/main_generated.swift" "build/sds-src/$s.swift"; done
cat > build/CWasmEdge/module.modulemap <<MAP
module CWasmEdge [system] {
  header "$WASMEDGE_DIR/include/wasmedge/wasmedge.h"
  link "wasmedge"
  export *
}
MAP
if [ ! -x build/sdn-ap-example ] || [ main.swift -nt build/sdn-ap-example ]; then
  swiftc -O -suppress-warnings -I build/modules -I build/CWasmEdge -I "$WASMEDGE_DIR/include" \
    -L build/modules -lFlatBuffers -lCommon -L "$WASMEDGE_DIR/lib" -Xlinker -rpath -Xlinker "$WASMEDGE_DIR/lib" \
    main.swift build/sds-src/*.swift -o build/sdn-ap-example
fi
build/sdn-ap-example "${1:-../module/sdn-ap.wasm}" "${2:-../out}"
