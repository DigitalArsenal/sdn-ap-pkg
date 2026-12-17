#!/bin/sh
# Copyright 2026 Edgesource Corporation
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
#
# SDN-AP from TypeScript: ./run.sh [module.wasm] [out-dir]
# Compiles the SDS 1.276.0 TypeScript binding (npm spacedatastandards.org, lib/ts) with
# main.ts, then runs it on Node.
set -eu
cd "$(dirname "$0")"
WASM="${1:-../module/sdn-ap.wasm}"
OUT="${2:-../out}"
[ -d ../node_modules/spacedatastandards.org ] || (cd .. && npm ci --ignore-scripts)
mkdir -p sds
for s in OCM PCF PIV OEM; do rm -rf "sds/$s"; cp -R "../node_modules/spacedatastandards.org/lib/ts/$s" "sds/$s"; done
../node_modules/.bin/tsc -p tsconfig.json
node build/main.js "$WASM" "$OUT"
