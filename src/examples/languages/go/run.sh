#!/bin/sh
# Copyright 2026 Edgesource Corporation
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
#
# SDN-AP from Go: ./run.sh [module.wasm] [out-dir]
# SDS 1.276.0 and wazero through the Go module proxy (go.mod, go.sum).
set -eu
cd "$(dirname "$0")"
go run . "${1:-../module/sdn-ap.wasm}" "${2:-../out}"
