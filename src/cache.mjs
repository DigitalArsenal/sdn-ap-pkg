// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// The rolling cache: the module's window snapshot, one size-prefixed stream per catalog lane (the $OMM lane and the $OCM lane,
// each already sorted and expired by epoch, as the element-sync module returned them), and the signed $PNV notices that came
// with them, in whatever storage the runtime has. The $OCM SDN-AP derives from the $OMM lane is never cached. Backends share
// one shape,
//   read() -> { omm: Uint8Array|null, ocm: Uint8Array|null, notices: Uint8Array[] }     write({ omm, ocm, notices })     clear()
// The window is replaced as a whole, so expiry by epoch is the module's merge, not a sweep over stored rows.
import { concat, sizePrefix, sizePrefixed } from "./frames.mjs";

const EMPTY = Object.freeze({ omm: null, ocm: null, notices: [] });
export function memoryCache() {
  let held = EMPTY;
  return { kind: "memory", async read() { return held; }, async write(next) { held = { omm: next.omm, ocm: next.ocm, notices: [...next.notices] }; }, async clear() { held = EMPTY; } };
}

// one blob: the two lane lengths (uint32, little-endian), the $OMM lane, the $OCM lane, then the notices size-prefixed, so a
// half-written cache can never pair a window with other notices and an empty lane keeps its place
const lane = (bytes) => bytes ?? new Uint8Array(0);
function blob({ omm, ocm, notices }) {
  const head = new Uint8Array(8);
  new DataView(head.buffer).setUint32(0, lane(omm).length, true);
  new DataView(head.buffer).setUint32(4, lane(ocm).length, true);
  return concat([head, lane(omm), lane(ocm), sizePrefix(notices)]);
}
function unpack(bytes) {
  if (bytes.length < 8) throw new Error("the cache blob is shorter than its header");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ommLength = view.getUint32(0, true), ocmLength = view.getUint32(4, true);
  if (8 + ommLength + ocmLength > bytes.length) throw new Error("the cache blob is truncated");
  const part = (at, n) => (n ? new Uint8Array(bytes.subarray(at, at + n)) : null);
  return { omm: part(8, ommLength), ocm: part(8 + ommLength, ocmLength), notices: [...sizePrefixed(bytes.subarray(8 + ommLength + ocmLength))].map((f) => new Uint8Array(f)) };
}

export function indexedDbCache({ name = "sdn-ap-cache", indexedDB = globalThis.indexedDB } = {}) {
  const open = () => new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 2);
    req.onupgradeneeded = () => req.result.createObjectStore("lanes");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const tx = async (mode, fn) => {
    const db = await open();
    try {
      return await new Promise((resolve, reject) => {
        const t = db.transaction("lanes", mode);
        const r = fn(t.objectStore("lanes"));
        t.oncomplete = () => resolve(r?.result);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      });
    } finally { db.close(); }
  };
  return {
    kind: "indexeddb",
    async read() { const v = await tx("readonly", (s) => s.get("current")); return v ? unpack(new Uint8Array(v)) : EMPTY; },
    async write(next) { const b = blob(next); await tx("readwrite", (s) => s.put(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength), "current")); },
    async clear() { await tx("readwrite", (s) => s.delete("current")); },
  };
}

export function opfsCache({ name = "sdn-ap-lanes.bin", storage = globalThis.navigator?.storage } = {}) {
  const file = async (create) => (await storage.getDirectory()).getFileHandle(name, { create });
  return {
    kind: "opfs",
    async read() { try { return unpack(new Uint8Array(await (await (await file(false)).getFile()).arrayBuffer())); } catch (e) { if (e?.name === "NotFoundError") return EMPTY; throw e; } },
    async write(next) {
      const w = await (await file(true)).createWritable();
      await w.write(blob(next));
      await w.close();
    },
    async clear() { try { await (await storage.getDirectory()).removeEntry(name); } catch (e) { if (e?.name !== "NotFoundError") throw e; } },
  };
}

/// Files under a directory (Node and WasmEdge hosts); the window is written to a temp name and renamed in one step.
export function fileCache({ directory, fs, path }) {
  const target = () => path.join(directory, "lanes.sdnap");
  return {
    kind: "files",
    async read() { try { return unpack(new Uint8Array(await fs.readFile(target()))); } catch (e) { if (e?.code === "ENOENT") return EMPTY; throw e; } },
    async write(next) {
      await fs.mkdir(directory, { recursive: true });
      const tmp = `${target()}.${process.pid}.tmp`;
      await fs.writeFile(tmp, blob(next));
      await fs.rename(tmp, target());
    },
    async clear() { await fs.rm(target(), { force: true }); },
  };
}
