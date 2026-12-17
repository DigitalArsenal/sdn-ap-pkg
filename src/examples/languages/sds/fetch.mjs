#!/usr/bin/env node
// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// Fetches the Space Data Standards generated code an example needs (OCM, PCF,
// PIV, OEM and the standards they include) for one language, from the SDS
// repository's per-standard archives at the pinned release, checks each
// archive's SHA-256 (sds-1.276.0.json) and unpacks it.
//
//   node sds/fetch.mjs <language> <dest-dir>
//
// Languages with a package registry (JavaScript and TypeScript on npm, Rust on
// crates.io, Dart on pub.dev, Go through the Go module proxy) take SDS from
// there instead; this script serves the others.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pins = JSON.parse(fs.readFileSync(path.join(here, "sds-1.276.0.json"), "utf8"));
const [language, dest] = process.argv.slice(2);
if (!language || !dest || !pins.sha256[language]) {
  console.error(`usage: fetch.mjs <${Object.keys(pins.sha256).join("|")}> <dest-dir>`);
  process.exit(2);
}
const stamp = path.join(dest, ".sds-version");
if (fs.existsSync(stamp) && fs.readFileSync(stamp, "utf8").trim() === `${pins.version} ${language}`) process.exit(0);

const cache = path.join(here, "..", ".cache", "sds", pins.version);
fs.mkdirSync(cache, { recursive: true });
fs.mkdirSync(dest, { recursive: true });
for (const standard of pins.standards) {
  const name = `${standard}.${language}.tar.gz`;
  const file = path.join(cache, name);
  if (!fs.existsSync(file)) {
    const url = pins.url.replace(/\{standard\}/g, standard).replace("{language}", language);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    fs.writeFileSync(`${file}.part`, Buffer.from(await response.arrayBuffer()));
    fs.renameSync(`${file}.part`, file);
  }
  const digest = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  if (digest !== pins.sha256[language][standard]) {
    fs.rmSync(file);
    throw new Error(`${name}: sha256 ${digest}, pinned ${pins.sha256[language][standard]}`);
  }
  execFileSync("tar", ["-xzf", file, "-C", dest]);
}
fs.writeFileSync(stamp, `${pins.version} ${language}\n`);
console.error(`SDS ${pins.version} ${language}: ${pins.standards.join(", ")} in ${dest}`);
