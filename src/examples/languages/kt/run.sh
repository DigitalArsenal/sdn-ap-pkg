#!/bin/sh
# Copyright 2026 Edgesource Corporation
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
#
# SDN-AP from Kotlin: ./run.sh [module.wasm] [out-dir]
# The SDS 1.276.0 Kotlin binding from the SDS release archives (../sds/fetch.mjs; it repeats
# each included table in every standard's directory, so one copy of each compiles), the
# FlatBuffers Java runtime and Chicory from ../java/jvm-deps.sh; kotlinc compiles main.kt with
# the binding.
set -eu
cd "$(dirname "$0")"
CP="$(../java/jvm-deps.sh build runtime)"
node ../sds/fetch.mjs kt sds
if [ ! -d build/sds-src ]; then
  mkdir -p build/sds-src
  for f in sds/*/*.kt; do cp -n "$f" build/sds-src/ 2>/dev/null || true; done
fi
if [ ! -f build/example.jar ] || [ main.kt -nt build/example.jar ]; then
  kotlinc -nowarn -cp "$CP" -include-runtime -d build/example.jar main.kt build/sds-src/*.kt 2>&1 | grep -v '^warning: unable to find kotlin-stdlib.jar' >&2 || true
fi
java --enable-native-access=ALL-UNNAMED -cp "build/example.jar:$CP" MainKt "${1:-../module/sdn-ap.wasm}" "${2:-../out}"
