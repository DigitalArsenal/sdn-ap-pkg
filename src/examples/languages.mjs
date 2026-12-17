// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Make a writable project without installing toolchains inside the SDK.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { toLoadableWasmBytes } from "space-data-module-sdk/bundle";
import { MODULES, moduleUrl, verified } from "../modules.mjs";

if (process.argv.length !== 3 || !process.argv[2]) {
  throw new Error("Usage: node languages.mjs NEW_DIRECTORY");
}
const template = fileURLToPath(new URL("./languages/", import.meta.url));
const index = JSON.parse(readFileSync(join(template, "index.json"), "utf8"));
assert.ok(index.examples.every(({ id }) => /^[a-z]+$/.test(id)));
const bundle = await verified("ap", readFileSync(moduleUrl("ap")));
const wasm = toLoadableWasmBytes(bundle);
assert.equal(index.module.id, MODULES.ap.id);
assert.equal(index.module.version, MODULES.ap.version);
assert.equal(index.module.bundleSha256, MODULES.ap.sha256);
assert.equal(index.module.path, "module/sdn-ap.wasm");
assert.equal(createHash("sha256").update(wasm).digest("hex"), index.module.sha256);
assert.ok(WebAssembly.validate(wasm));

const root = resolve(process.argv[2]);
const examples = join(root, "examples");
const packaged = join(root, "package", "wasm");
const filter = (source) => {
  const item = lstatSync(source);
  assert.ok(item.isFile() || item.isDirectory(), "Expected a regular source file or directory");
  return true;
};
// mkdir without recursive is the no-overwrite check, including symlinks.
mkdirSync(root, { mode: 0o700 });
cpSync(template, examples, { recursive: true, filter, force: false, errorOnExist: true });
writeFileSync(join(examples, index.module.path), wasm, { flag: "wx" });
for (const file of [...index.examples.map(({ id }) => id + "/run.sh"), "java/jvm-deps.sh" ]) {
  chmodSync(join(examples, file), 0o755);
}

// Include the installed originals so the standalone check can independently
// compare the signed file, provenance, notices and licenses after extraction.
mkdirSync(packaged, { recursive: true });
const from = (file) => new URL("../../" + file, import.meta.url);
for (const name of ["LICENSE", "NOTICE"]) cpSync(from(name), join(root, name), { filter });
for (const name of ["SHA256SUMS", "sdn-ap.build-provenance.txt", "sdn-ap.NOTICE", "LICENSES"]) {
  cpSync(from("wasm/" + name), join(packaged, name), { recursive: true, filter });
}
writeFileSync(join(packaged, MODULES.ap.file), bundle, { flag: "wx" });
console.log("Prepared", index.examples.length, "language examples in", examples);
console.log("From that directory, run node run-all.e2e.mjs --only js,module");
