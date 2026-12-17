#!/bin/sh
# Copyright 2026 Edgesource Corporation
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
#
# SDN-AP from C#: ./run.sh [module.wasm] [out-dir]
# The SDS 1.276.0 C# binding from the SDS release archives (../sds/fetch.mjs; it repeats each
# included table in every standard's directory, so one copy of each compiles), the
# FlatBuffers runtime (wasm-v26.1.38, 25.12.19) C# runtime sources (../sds/fetch-flatbuffers.mjs) and WasmEdge 0.16.4
# from WASMEDGE_DIR (default ~/.wasmedge). Needs the .NET 10 SDK (C# 14); DOTNET names its dotnet.
set -eu
cd "$(dirname "$0")"
node ../sds/fetch.mjs cs sds
FLATBUFFERS="$(node ../sds/fetch-flatbuffers.mjs)"
if [ ! -d build/sds-src ]; then
  mkdir -p build/sds-src
  for f in sds/*/*.cs; do cp -n "$f" build/sds-src/ 2>/dev/null || true; done
fi
export DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1
# .NET 10 (C# 14): DOTNET, else dotnet on PATH when it has a 10.x SDK, else ~/.dotnet/dotnet
# (the user-local install the dotnet-install script makes).
if [ -z "${DOTNET:-}" ]; then
  if command -v dotnet >/dev/null 2>&1 && dotnet --list-sdks 2>/dev/null | grep -q '^10\.'; then DOTNET=dotnet
  elif [ -x "$HOME/.dotnet/dotnet" ]; then DOTNET="$HOME/.dotnet/dotnet"
  else echo "the C# example needs the .NET 10 SDK" >&2; exit 1; fi
fi
"$DOTNET" build -c Release -nologo -v quiet -p:FlatBuffersDir="$FLATBUFFERS" -o build/bin >&2
"$DOTNET" build/bin/sdn-ap-example.dll "${1:-../module/sdn-ap.wasm}" "${2:-../out}"
