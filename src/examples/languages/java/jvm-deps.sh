#!/bin/sh
# Copyright 2026 Edgesource Corporation
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
#
# The JVM examples' dependencies: ./jvm-deps.sh <build-dir> [runtime] prints a classpath.
# With `runtime` (the Kotlin example, which compiles the SDS Kotlin binding itself) the
# classpath holds the FlatBuffers Java runtime and WasmEdgeHost, without the SDS Java binding.
# - the SDS 1.276.0 Java binding (../sds/fetch.mjs), compiled once with
# - the FlatBuffers runtime (wasm-v26.1.38, 25.12.19) Java runtime sources (../sds/fetch-flatbuffers.mjs; Maven
#   Central stops at 25.2.10, older than the binding's version check), and
# - WasmEdgeHost.java (WasmEdge C API through OpenJDK 25's java.lang.foreign).
# The binding repeats each included table in every standard's directory (identical files
# in the unnamed package): one copy of each is compiled.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
BUILD="$1"
MODE="${2:-}"
mkdir -p "$BUILD"
if [ "$MODE" = runtime ]; then
  if [ ! -f "$BUILD/fb-classes/WasmEdgeHost.class" ] || [ "$HERE/WasmEdgeHost.java" -nt "$BUILD/fb-classes/WasmEdgeHost.class" ]; then
    FLATBUFFERS="$(node "$HERE/../sds/fetch-flatbuffers.mjs")"
    find "$FLATBUFFERS/java/src/main/java/com/google/flatbuffers" -name '*.java' > "$BUILD/fb-sources.txt"
    echo "$HERE/WasmEdgeHost.java" >> "$BUILD/fb-sources.txt"
    javac -nowarn -encoding UTF-8 -d "$BUILD/fb-classes" @"$BUILD/fb-sources.txt" >&2
  fi
  echo "$BUILD/fb-classes"
  exit 0
fi
if [ ! -f "$BUILD/sds-classes/WasmEdgeHost.class" ] || [ "$HERE/WasmEdgeHost.java" -nt "$BUILD/sds-classes/WasmEdgeHost.class" ]; then
  node "$HERE/../sds/fetch.mjs" java "$HERE/sds"
  FLATBUFFERS="$(node "$HERE/../sds/fetch-flatbuffers.mjs")"
  rm -rf "$BUILD/sds-src" && mkdir -p "$BUILD/sds-src"
  for f in "$HERE"/sds/*/*.java; do cp -n "$f" "$BUILD/sds-src/" 2>/dev/null || true; done
  find "$FLATBUFFERS/java/src/main/java/com/google/flatbuffers" -name '*.java' > "$BUILD/sources.txt"
  echo "$HERE/WasmEdgeHost.java" >> "$BUILD/sources.txt"
  ls "$BUILD"/sds-src/*.java >> "$BUILD/sources.txt"
  javac -nowarn -encoding UTF-8 -d "$BUILD/sds-classes" @"$BUILD/sources.txt" >&2
fi
echo "$BUILD/sds-classes"
