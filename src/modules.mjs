// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// The three WASM modules this package ships (wasm/SHA256SUMS): SDN-AP, the SGP4 and SGP4XP propagator bundle; sdn-element-sync,
// the module that decides which element sets the cache and the propagator hold; and FFM, the full force model, a module of its
// own. Each is checked on load against sha256, the whole file its dist is (for a signed dist the bundle: the module section, then the
// signature trailer); canonical is the module's identity, the SHA-256 of the module with its sds.* sections stripped, which is what a signature covers; the SDK host loads the module section; tools/rebundle-modules.mjs rewrites these entries.
export const MODULES = Object.freeze({
  ap: { file: "sdn-ap.wasm", sha256: "86d672f44fc59ba4390896c8fca6ef5d003799974af492a984b11e982e7ae4c8", canonical: "6fce59106facf4456ff62386184170526cac3ec0523765a69e2cd2db9777f321", id: "com.spacedatanetwork.sdn-ap-propagator", version: "0.7.27" },
  sync: { file: "sdn-element-sync.wasm", sha256: "63c8a890499c821d044bbfa72299f3b8220c55a0424d9be00ca02b569bbc37d9", canonical: "516498ce8e6ba0745bc37d872062936d54ec3cc66681ac535fda7e282e04b8f6", id: "com.digitalarsenal.data-source.sdn-element-sync", version: "0.2.2" },
  ffm: { file: "ffm.wasm", sha256: "8d48501cf12c06de0e0d13668fd4339a0c65925b2dd2ddd45e538f850d135274", canonical: "04d9b30ad176fc966bf84ee5edeb9fc77e24d7966deaaf545a7b44241fe08cfb", id: "com.orbpro.ffm", version: "2.5.0" },
});

const call = (methodId, inputs, outputs = {}) => Object.freeze({ methodId, inputs: Object.freeze(inputs), outputs: Object.freeze(outputs) });
/// What the package says to each module: the methods it calls, and per method the port and the type ($ file identifier, without
/// the $) of each record it sends and each it reads back. Every send and read goes through this table (sendPort and received in
/// invoke.mjs), and tools/rebundle-modules.mjs holds each module's manifest to it.
export const CALLS = Object.freeze({
  ap: Object.freeze({
    // the SGP4 lane ($OMM as received) enters flight as $OCM; every flight call takes $OCM frames and at most one $PCF
    ingestOmm: call("ingest_omm", { omm: "OMM" }, { ocm: "OCM" }),
    loadEpochs: call("load_epochs", { configuration: "PCF", ocm: "OCM" }),
    // the same load in parts, for a window larger than one call carries (SPEC 14.1.1)
    loadEpochsOpen: call("load_epochs_open", { configuration: "PCF" }),
    loadEpochsPart: call("load_epochs_part", { ocm: "OCM" }),
    loadEpochsClose: call("load_epochs_close", {}),
    propagateEpochs: call("propagate_epochs", { configuration: "PCF", ocm: "OCM" }, { ephemeris: "OEM" }),
  }),
  sync: Object.freeze({
    // two lanes: SGP4 sets as $OMM, SGP4XP and AP sets as $OCM; expire and summary carry one frame per lane, OMM first
    merge: call("merge", { window: "QRP", cached: "OMM", pulled: "OMM", cached_ocm: "OCM", pulled_ocm: "OCM", notice: "PNV" }, { omm: "OMM", ocm: "OCM", notice: "PNV", summary: "QRP", expire: "QRP" }),
  }),
  ffm: Object.freeze({
    invoke: call("invoke", { request: "PRW", kernel: "PRW", earth_orientation: "PRW", space_weather: "PRW" }, { response: "PRW" }),
  }),
});
/// How the package runs the modules: the invoke surface it opens each on, the targets they serve, and the thread model each manifest names.
// SDN-AP returns the complete catalog response through the direct ABI. The
// threaded command host has a 16 MiB stdout buffer shared by all series.
export const HOSTING = Object.freeze({
  surfaces: Object.freeze({ ap: "direct", sync: "command", ffm: "command" }),
  targets: Object.freeze(["browser", "wasmedge"]),
  threadModels: Object.freeze({ ap: "wasi-threads", sync: null, ffm: "wasi-sequential" }),
});

export const moduleUrl = (name) => new URL(`../wasm/${MODULES[name].file}`, import.meta.url);

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const rotr = (x, n) => (x >>> n) | (x << (32 - n));

// Pure-JS FIPS-180-4 SHA-256 over Uint8Array so verification works identically in Node, WasmEdge, and non-HTTPS browsers.
export async function sha256Hex(bytes) {
  const src = bytes instanceof Uint8Array ? bytes : ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes);
  const len = src.length;
  const padded = new Uint8Array((len + 9 + 63) & ~63);
  padded.set(src);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(len / 0x20000000), false);
  view.setUint32(padded.length - 4, (len << 3) >>> 0, false);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + SHA256_K[i] + w[i]) | 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => (v >>> 0).toString(16).padStart(8, "0")).join("");
}

export async function verified(name, bytes) {
  const hex = await sha256Hex(bytes);
  if (hex !== MODULES[name].sha256) throw new Error(`${MODULES[name].file}: sha256 ${hex}, expected ${MODULES[name].sha256}`);
  return bytes;
}
