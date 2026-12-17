#!/bin/sh
# Copyright 2026 Edgesource Corporation
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
#
# SDN-AP from Lobster: ./run.sh [module.wasm] [out-dir]
# Lobster has no WebAssembly runtime. This builds Lobster v2026.8 (console build, JIT) from
# source with one more builtin group, wasmedge.* (bridge/wasmedge_builtins.cpp), registered
# through Lobster's native C++ interface: its main.cpp, copied, also calls
# RegisterWasmEdgeBuiltins. WasmEdge 0.16.4 from WASMEDGE_DIR (default ~/.wasmedge). The SDS
# 1.276.0 Lobster binding comes from the SDS release archives (../sds/fetch.mjs), the
# FlatBuffers Lobster runtime from wasm-v26.1.38 (../sds/fetch-flatbuffers.mjs).
set -eu
cd "$(dirname "$0")"
WASMEDGE_DIR="${WASMEDGE_DIR:-$HOME/.wasmedge}"
LOBSTER_TAG=v2026.8
LOBSTER_COMMIT=acc66d71978ae5525be1356aa622fbaa9a57e848
LOBSTER_DIR="$(cd .. && pwd)/.cache/lobster-$LOBSTER_TAG"
if [ ! -d "$LOBSTER_DIR/.git" ]; then
  git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$LOBSTER_TAG" https://github.com/aardappel/lobster "$LOBSTER_DIR"
fi
[ "$(git -C "$LOBSTER_DIR" rev-parse HEAD)" = "$LOBSTER_COMMIT" ] || { echo "lobster $LOBSTER_TAG is not $LOBSTER_COMMIT" >&2; exit 1; }
node ../sds/fetch.mjs lob sds
# SDS 1.276.0's Lobster binding returns the elements of a vector of enums or bools as the raw integer
# (flatc's Lobster generator casts scalar fields, not vector elements), which Lobster's type checker refuses:
# each such accessor is cast here, as the generator casts a scalar field.
perl -0pi -e 's/(\(i:int\) -> (?!int:|float:)(\w+):\n\s+return )(read_u?int\d+_le\(.*?\))\n/$1$2($3)\n/g' sds/*/main_generated.lobster
FLATBUFFERS="$(node ../sds/fetch-flatbuffers.mjs)"
mkdir -p build
if [ ! -x build/lobster-wasmedge ] || [ bridge/wasmedge_builtins.cpp -nt build/lobster-wasmedge ]; then
  perl -pe 's/^(\s*)RegisterCoreLanguageBuiltins\(nfr\);/$1RegisterCoreLanguageBuiltins(nfr);\n$1RegisterWasmEdgeBuiltins(nfr);/; s/^(using namespace lobster;)/$1\nvoid RegisterWasmEdgeBuiltins(NativeRegistry &nfr);/' \
    "$LOBSTER_DIR/dev/src/main.cpp" > build/lobster_main.cpp
  cmake -S bridge -B build -DLOBSTER_DIR="$LOBSTER_DIR" -DWASMEDGE_DIR="$WASMEDGE_DIR" -DCMAKE_BUILD_TYPE=Release >/dev/null
  cmake --build build -j 16 >&2
fi
rel() { perl -MFile::Spec -e 'print File::Spec->abs2rel($ARGV[0])' "$1"; }
build/lobster-wasmedge --import "$(rel "$LOBSTER_DIR/modules")" --import "$(rel "$FLATBUFFERS/lobster")" --import sds \
  main.lobster -- "${1:-../module/sdn-ap.wasm}" "${2:-../out}"
