#!/usr/bin/env node
// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// Fetches the FlatBuffers runtime sources that match SDS 1.276.0's generated
// code (C++ headers, Java, C#, PHP, Swift): SDS generates with flatc-wasm
// 26.1.38, built from DigitalArsenal/flatbuffers at tag wasm-v26.1.38 (FlatBuffers
// 25.12.19 plus the fork's changes; its Swift output needs the fork's runtime),
// checked against the commit. Maven Central and NuGet stop at 25.2.10, so the
// JVM and .NET examples compile the runtime from these sources too.
//
//   node sds/fetch-flatbuffers.mjs
//
// Prints the checkout directory (examples/.cache/flatbuffers-wasm-v26.1.38).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TAG = "wasm-v26.1.38";
const COMMIT = "0e85c78b039f694032d1e8db837f101779b332fd";
const PATHS = ["include", "java/src/main/java", "net/FlatBuffers", "php", "swift/Sources", "lobster"];
const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(here, "..", ".cache", `flatbuffers-${TAG}`);
const git = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();

if (!fs.existsSync(path.join(dir, ".git"))) {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  execFileSync("git", ["-c", "advice.detachedHead=false", "clone", "--quiet", "--depth", "1", "--branch", TAG, "--filter=blob:none", "--sparse",
    "https://github.com/DigitalArsenal/flatbuffers.git", dir], { stdio: ["ignore", "ignore", "inherit"] });
  git("sparse-checkout", "set", ...PATHS);
}
const head = git("rev-parse", "HEAD");
if (head !== COMMIT) throw new Error(`flatbuffers ${TAG} is ${head}, expected ${COMMIT}`);
console.log(dir);
