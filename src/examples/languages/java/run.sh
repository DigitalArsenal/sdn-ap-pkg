#!/bin/sh
# Copyright 2026 Edgesource Corporation
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
#
# SDN-AP from Java: ./run.sh [module.wasm] [out-dir]
set -eu
cd "$(dirname "$0")"
CP="$(./jvm-deps.sh build)"
javac -encoding UTF-8 -cp "$CP" -d build/classes Main.java
java --enable-native-access=ALL-UNNAMED -cp "build/classes:$CP" Main "${1:-../module/sdn-ap.wasm}" "${2:-../out}"
