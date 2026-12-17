#!/bin/sh
# Copyright 2026 Edgesource Corporation
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
#
# SDN-AP from Python: ./run.sh [module.wasm] [out-dir]
# A virtual environment in build/venv with wasmtime and flatbuffers from PyPI; the SDS
# 1.276.0 Python binding from the SDS release archives (../sds/fetch.mjs).
set -eu
cd "$(dirname "$0")"
WASM="${1:-../module/sdn-ap.wasm}"
OUT="${2:-../out}"
node ../sds/fetch.mjs py sds
if [ ! -x build/venv/bin/python ]; then
  python3 -m venv build/venv
  build/venv/bin/pip install --quiet --disable-pip-version-check -r requirements.txt
fi
build/venv/bin/python main.py "$WASM" "$OUT"
