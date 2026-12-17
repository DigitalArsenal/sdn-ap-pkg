#!/usr/bin/env node
// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// The examples' end-to-end check: runs the examples in index.json against the
// pinned module, the JavaScript reference first. The reference's output (the
// module's $OEM outputs, size-prefixed, in order) must equal expected/propagate.oem
// byte for byte; its SHA-256, computed once, is asserted for every other example's
// output. `module` checks that module/ is the copy the package ships: the
// sdn-ap.wasm of ../package/wasm/SHA256SUMS, its provenance file, its NOTICE
// and the license texts of its LICENSES/.
//
//   node run-all.e2e.mjs [--only id,id] [--allow-missing]
//
// --only takes example ids and `module` (the reference always runs). Prints a
// table: language, runtime, version, result, time. A language whose toolchain is
// missing here is named with the reason; it fails the run unless --allow-missing
// is given. Any output that differs from the reference fails it.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const index = JSON.parse(fs.readFileSync(path.join(here, "index.json"), "utf8"));
const argv = process.argv.slice(2);
const only = argv.includes("--only") ? new Set((argv[argv.indexOf("--only") + 1] ?? "").split(",").filter(Boolean)) : null;
const allowMissing = argv.includes("--allow-missing");
const known = new Set([...index.examples.map((e) => e.id), "module"]);
const unknown = only ? [...only].filter((id) => !known.has(id)) : [];
if ((only && !only.size) || unknown.length) {
  console.error(`run-all.e2e.mjs: --only takes ${[...known].join(", ")}${unknown.length ? `; not one: ${unknown.join(", ")}` : ""}`);
  process.exit(2);
}
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const TIMEOUT_MS = 15 * 60 * 1000;

// The pinned module first: every example checks it too, but a wrong copy fails here by name.
const wasmPath = path.join(here, index.module.path);
const pinned = fs.readFileSync(path.join(here, "module", "sdn-ap.wasm.sha256"), "utf8").split(/\s+/)[0];
const moduleDigest = sha256(fs.readFileSync(wasmPath));
if (moduleDigest !== pinned || pinned !== index.module.sha256) {
  console.error(`module/sdn-ap.wasm sha256 ${moduleDigest}; sdn-ap.wasm.sha256 ${pinned}; index.json ${index.module.sha256}`);
  process.exit(1);
}

// `module`: the copy is the package's sdn-ap.wasm before any signature trailer (the whole file when it is not signed; its SHA256SUMS line names the file) with the package's provenance record, NOTICE and license texts.
function moduleCopy() {
  const packaged = path.join(here, "..", "package", "wasm");
  const sums = fs.readFileSync(path.join(packaged, "SHA256SUMS"), "utf8");
  const shipped = /^([0-9a-f]{64}) {2}sdn-ap\.wasm$/m.exec(sums)?.[1];
  const provenance = fs.readFileSync(path.join(here, "module", "build-provenance.txt"));
  const record = Object.fromEntries(provenance.toString("utf8").trim().split("\n").map((line) => line.split(" ", 2)));
  const { version, module: id, variant } = record;
  const bundle = fs.readFileSync(path.join(packaged, "sdn-ap.wasm"));
  const licenses = fs.readdirSync(path.join(packaged, "LICENSES")).sort();
  const same = (file, packagedFile) => fs.readFileSync(path.join(here, "module", file)).equals(fs.readFileSync(path.join(packaged, packagedFile)));
  const faults = [
    shipped !== index.module.bundleSha256 && `package/wasm/SHA256SUMS names sdn-ap.wasm ${shipped ?? "nowhere"}, index.json the bundle ${index.module.bundleSha256}`,
    sha256(bundle) !== shipped && "package/wasm/sdn-ap.wasm differs from the bundle digest in SHA256SUMS",
    (variant !== "evaluate" || id !== index.module.id) && "expected the SDN-AP evaluator in build-provenance.txt",
    (!/^[0-9a-f]{40}$/.test(index.module.modulesCommit) || record["modules.commit"] !== index.module.modulesCommit) && "modules commit differs from build-provenance.txt",
    !fs.readFileSync(wasmPath).equals(bundle.subarray(0, fs.statSync(wasmPath).size)) && "module/sdn-ap.wasm is not package/wasm/sdn-ap.wasm before any signature trailer",
    !provenance.equals(fs.readFileSync(path.join(packaged, "sdn-ap.build-provenance.txt"))) && "build-provenance.txt is not package/wasm/sdn-ap.build-provenance.txt",
    version !== index.module.version && `the provenance says version ${version}, index.json ${index.module.version}`,
    !same("NOTICE", "sdn-ap.NOTICE") && "NOTICE is not package/wasm/sdn-ap.NOTICE",
    (fs.readdirSync(path.join(here, "module", "LICENSES")).sort().join() !== licenses.join() || !licenses.every((f) => same(`LICENSES/${f}`, `LICENSES/${f}`))) && "LICENSES/ is not package/wasm/LICENSES/",
  ].filter(Boolean);
  return { result: faults.length ? "FAIL" : "PASS", version: index.module.version,
    detail: faults.length ? faults.join("; ") : `${moduleDigest.slice(0, 12)} = package/wasm/sdn-ap.wasm (${shipped.slice(0, 12)}) before any signature trailer; provenance, NOTICE and ${licenses.length} license texts equal` };
}

const outDir = path.join(here, "out", "e2e");
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const onPath = (command) => spawnSync("sh", ["-c", `command -v ${command}`], { stdio: "ignore" }).status === 0;
const wasmedgeDir = process.env.WASMEDGE_DIR ?? path.join(os.homedir(), ".wasmedge");
const wasmedgeLib = path.join(wasmedgeDir, "lib", process.platform === "darwin" ? "libwasmedge.dylib" : "libwasmedge.so");

function missing(example) {
  const absent = example.requires.filter((command) => !onPath(command));
  if (absent.length) return `not on PATH: ${absent.join(", ")}`;
  if (example.runtime === "WasmEdge" && !fs.existsSync(wasmedgeLib)) return `WasmEdge ${example.runtimeVersion} not found (${wasmedgeLib}; set WASMEDGE_DIR)`;
  return null;
}

function run(example) {
  const script = path.join(here, example.run);
  if (!fs.existsSync(script)) return { result: "FAIL", detail: `${example.run} is missing` };
  const absent = missing(example);
  if (absent) return { result: "NOT RUN", detail: absent };
  const started = performance.now();
  const child = spawnSync(script, [wasmPath, outDir], { cwd: path.dirname(script), encoding: "utf8", timeout: TIMEOUT_MS, maxBuffer: 64 << 20 });
  const seconds = (performance.now() - started) / 1000;
  const stdout = child.stdout ?? "";
  const banner = stdout.split("\n").find((line) => line.startsWith("SDN-AP ")) ?? "";
  const version = /runtime (.+?)(?: \(|$)/.exec(banner)?.[1] ?? "";
  const propagate = /propagate ([\d.]+) ms/.exec(stdout)?.[1];
  const base = { seconds, version, propagate, log: `${stdout}${child.stderr ?? ""}` };
  if (child.error || child.status !== 0) {
    return { ...base, result: "FAIL", detail: child.error ? child.error.message : `exit ${child.status}` };
  }
  const file = path.join(outDir, `${example.id}.oem`);
  if (!fs.existsSync(file)) return { ...base, result: "FAIL", detail: `no ${example.id}.oem` };
  return { ...base, result: "RAN", bytes: fs.readFileSync(file) };
}

const examples = index.examples.filter((e) => !only || only.has(e.id) || e.id === index.reference);
const reference = examples.find((e) => e.id === index.reference);
const order = [reference, ...examples.filter((e) => e !== reference)];
const expected = fs.readFileSync(path.join(here, index.expected));
const rows = [];
let digest = null;
for (const example of order) {
  process.stderr.write(`${example.language} ... `);
  const r = run(example);
  if (r.result === "RAN") {
    if (example === reference) {
      // The reference must be the recorded output byte for byte; its digest is then the one every example is held to.
      if (Buffer.compare(r.bytes, expected) === 0) {
        digest = sha256(r.bytes);
        r.result = "REFERENCE";
        r.detail = `${r.bytes.length} bytes = ${index.expected}, sha256 ${digest.slice(0, 16)}`;
      } else {
        r.result = "FAIL";
        r.detail = `${r.bytes.length} bytes, sha256 ${sha256(r.bytes)}; ${index.expected} is ${expected.length} bytes, ${sha256(expected)}`;
      }
    } else if (!digest) {
      r.result = "FAIL";
      r.detail = "no reference output";
    } else if (sha256(r.bytes) === digest) {
      r.result = "PASS";
      r.detail = "byte-identical";
    } else {
      let at = 0;
      while (at < Math.min(r.bytes.length, expected.length) && r.bytes[at] === expected[at]) at += 1;
      r.result = "FAIL";
      r.detail = `sha256 ${sha256(r.bytes).slice(0, 16)}, differs at byte ${at} (${r.bytes.length} against ${expected.length} bytes)`;
    }
  }
  process.stderr.write(`${r.result}\n`);
  if (r.result === "FAIL" && r.log) process.stderr.write(r.log.split("\n").slice(-15).join("\n") + "\n");
  rows.push({ example, ...r });
}
if (!only || only.has("module")) {
  const r = moduleCopy();
  process.stderr.write(`module copy ... ${r.result}\n`);
  rows.push({ example: { language: "module", host: index.module.path }, ...r });
}

const table = [["language", "runtime", "version", "result", "time", "propagate", "detail"]];
for (const r of rows) {
  table.push([
    r.example.language,
    r.example.host,
    r.version || r.example.runtimeVersion,
    r.result,
    r.seconds !== undefined ? `${r.seconds.toFixed(1)} s` : "",
    r.propagate !== undefined ? `${r.propagate} ms` : "",
    r.detail ?? "",
  ]);
}
const widths = table[0].map((_, c) => Math.max(...table.map((row) => row[c].length)));
for (const [k, row] of table.entries()) {
  console.log(row.map((cell, c) => cell.padEnd(widths[c])).join("  ").trimEnd());
  if (k === 0) console.log(widths.map((w) => "-".repeat(w)).join("  "));
}
const failed = rows.filter((r) => r.result === "FAIL");
const notRun = rows.filter((r) => r.result === "NOT RUN");
const languages = rows.filter((r) => r.example.id);
const identical = languages.filter((r) => r.result === "PASS" || r.result === "REFERENCE").length;
console.log(`\nmodule ${moduleDigest.slice(0, 12)}: ${identical} of ${languages.length} languages byte-identical to the ${reference.language} reference` +
  `${digest ? ` (${index.expected}, ${expected.length} bytes, sha256 ${digest})` : ""}` +
  `${failed.length ? `; failed: ${failed.map((r) => r.example.language).join(", ")}` : ""}` +
  `${notRun.length ? `; not run here: ${notRun.map((r) => `${r.example.language} (${r.detail})`).join(", ")}` : ""}`);
process.exit(failed.length || !digest || (notRun.length && !allowMissing) ? 1 : 0);
