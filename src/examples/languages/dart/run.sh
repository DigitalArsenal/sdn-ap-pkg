#!/bin/sh
# Copyright 2026 Edgesource Corporation
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
#
# SDN-AP from Dart: ./run.sh [module.wasm] [out-dir]
# SDS 1.276.0 from pub.dev (spacedatastandards) and WasmEdge 0.16.4 from WASMEDGE_DIR
# (default ~/.wasmedge) through dart:ffi.
set -eu
cd "$(dirname "$0")"
dart pub get --offline >/dev/null 2>&1 || dart pub get >/dev/null
dart run bin/main.dart "${1:-../module/sdn-ap.wasm}" "${2:-../out}"
