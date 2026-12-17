#!/bin/sh
# Copyright 2026 Edgesource Corporation
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
#
# SDN-AP from JavaScript: ./run.sh [module.wasm] [out-dir]
set -eu
cd "$(dirname "$0")"
[ -d ../node_modules/spacedatastandards.org ] || (cd .. && npm ci --ignore-scripts)
node main.mjs "${1:-../module/sdn-ap.wasm}" "${2:-../out}"
