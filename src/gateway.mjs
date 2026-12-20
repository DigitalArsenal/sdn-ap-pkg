// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// The transport: how current element sets reach this runtime from SDN. It reads an SDN node's gateway, the route the
// console uses for retrieval, so no module makes a network call and the node does the peer-to-peer work:
//   GET /api/v1/peers                          -> $NST   (which peers hold the requested standard)
//   GET /api/v1/peers/<peer>/<standard>/latest -> size-prefixed records, with a leading $DAV on inline delivery
//   GET /api/v1/peers/<peer>/pnm?limit=100     -> $PNV   (history, filtered by signed batch identity)
// A transport is { pull() -> { omm, notice, peerId } | null }. Anything else that moves these bytes can stand in: an
// sdn-js datasync session, a file, a test double.
import * as flatbuffers from "flatbuffers";
import { DAV } from "spacedatastandards.org/lib/js/DAV/DAV.js";
import { NST } from "spacedatastandards.org/lib/js/NST/NST.js";
import { concat, sizePrefix, sizePrefixed } from "./frames.mjs";
import { verifyPublication } from "./publication.mjs";

/// The gateways tried when none is configured: the catalog node over SDN, at its peer-label subdomain.
export const DEFAULT_GATEWAYS = Object.freeze(["https://kzwfwjn5ji4purkaknrwvpronfvibl14m4uj4zvolmjz02gajewxm0fo7nsyagx.spacedatanetwork.org"]);
// The catalog publisher behind the gateway. SHA-256 of its public Ed25519
// EPM signing key (stack #1698, SpaceAware-UI sdnEndpoint.ts).
export const CATALOG_PUBLISHER = Object.freeze({
  peerId: "16Uiu2HAmAYDVoKL1iwucBbuPG93ofBY5q4goT3qeyiqQHtb93ZeW",
  signingKeyHex: "a13a8c2a32807e3773f5c73255b9edb23292c76d4aaafcd8c6a4246538526908",
  signingKeySHA256: "0696c426499ec8c979ef5f994e82630b1467e955c3f019aa55d3906eb2379d72",
});

async function request(fetchImpl, url, timeoutMs) {
  const res = await fetchImpl(url, { headers: { accept: "application/octet-stream" }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res;
}

const bytes = async (res) => new Uint8Array(await res.arrayBuffer());
const hasId = (bytes, at, id) => bytes.length >= at + 4 && String.fromCharCode(...bytes.subarray(at, at + 4)) === id;

// A host body reference resolves to the published record stream itself. An
// inline response carries the availability descriptor ahead of that stream.
// The publication notice still goes to the sync module for verification.
async function readBatch(res, standard) {
  const body = await bytes(res);
  if (body.length % 4) throw new Error("truncated catalog stream");
  const id = "$" + standard.toUpperCase();
  let dav, start = 0, end = 0, written = 0;
  const records = [];
  // The store can align records to eight bytes. The merge port consumes
  // adjacent frames, so compact any inter-record padding in the response.
  const checkGap = next => {
    if (next !== end && !(records.length && next === end + 4 && (end - start) % 8 === 4))
      throw new Error("empty record in catalog stream");
  };
  for (const record of sizePrefixed(body)) {
    const from = record.byteOffset - body.byteOffset - 4;
    checkGap(from);
    end = from + 4 + record.length;
    if (!dav && !records.length && hasId(record, 4, "$DAV")) {
      dav = DAV.getRootAsDAV(new flatbuffers.ByteBuffer(record));
      if (!dav.AVAILABLE()) return null;
      start = end;
      continue;
    }
    // Shard export adds one frame length even for an already prefixed record.
    const inner = !hasId(record, 4, id) && hasId(record, 8, id) &&
      new DataView(record.buffer, record.byteOffset).getUint32(0, true) === record.length - 4 ? record.subarray(4) : record;
    if (inner.length % 4 || !hasId(inner, 4, id)) throw new Error("expected a batch of " + id + " records");
    records.push(inner);
    written += 4 + inner.length;
  }
  checkGap(body.length);
  if (!body.length) return null;
  const count = records.length;
  const declared = res.headers.get("x-sdn-record-count");
  if (dav) {
    if (!count || dav.STANDARD()?.toLowerCase() !== standard || dav.RECORD_COUNT() !== BigInt(count) ||
        (dav.BYTE_COUNT() && dav.BYTE_COUNT() !== BigInt(body.length - start)))
      throw new Error("catalog availability disagrees with the requested batch");
  } else {
    const media = res.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
    if (media !== "application/vnd.sdn.flatbuffers.stream") throw new Error("expected an SDN catalog stream");
    // CORS hides the count unless Access-Control-Expose-Headers names it.
    if (declared === null && res.type !== "cors") throw new Error("missing catalog record count");
  }
  if (declared !== null && declared !== String(count)) throw new Error("incorrect catalog record count");
  const wire = body.subarray(start);
  return { wire, dav, count, compact: () => wire.length === written ? wire : sizePrefix(records) };
}

export function gatewayTransport({ gateways = DEFAULT_GATEWAYS, peers, publisher = CATALOG_PUBLISHER, standard = "omm", fetch: fetchImpl = globalThis.fetch, timeoutMs = 20_000 } = {}) {
  if (!["omm", "ocm", "ppe"].includes(standard)) throw new Error("expected omm, ocm or ppe");
  if (!publisher?.peerId) throw new Error("a trusted catalog publisher is required");
  const get = url => request(fetchImpl, url, timeoutMs);
  const readRecord = async (url, id) => firstRecord(await bytes(await get(url)), id);
  const discover = async (gateway) => {
    const nst = NST.getRootAsNST(new flatbuffers.ByteBuffer(await readRecord(`${gateway}/api/v1/peers`, "$NST"))).unpack();
    return (nst.NODES ?? [])
      .filter((n) => n.PEER_ID && (n.STANDARDS ?? []).some((s) => s.toLowerCase() === standard))
      .sort((a, b) => Number(b.IS_ONLINE) - Number(a.IS_ONLINE) || (a.LATENCY_MS || 1e9) - (b.LATENCY_MS || 1e9))
      .map((n) => n.PEER_ID);
  };
  return {
    kind: "gateway",
    async pull({ now = Date.now, cacheDays = 7, cached = [] } = {}) {
      let lastError = null;
      for (const gateway of gateways) {
        try {
          for (const peerId of peers ?? (await discover(gateway))) {
            if (publisher.peerId !== peerId) continue;
            if (!/^[1-9A-HJ-NP-Za-km-z]{16,128}$/.test(peerId)) continue;
            const base = `${gateway}/api/v1/peers/${peerId}`;
            try {
              const batch = await readBatch(await get(`${base}/${standard}/latest`), standard);
              if (!batch) continue;
              const notice = await readRecord(`${base}/pnm?limit=100`, "$PNV");
              const publication = await verifyPublication({ ...batch, notice, peerId, standard, publisher,
                nowMs: now(), cacheDays, cached });
              const seed = standard === "omm" ? { ...publication, wire: batch.wire, count: batch.count } : null;
              const records = batch.compact();
              return { [standard]: records, ...(standard === "ppe" ? {} : { omm: records }), notice: publication.notice, issued: publication.issued, peerId, gateway, seed };
            } catch (error) { lastError = error; }
          }
        } catch (error) { lastError = error; }
      }
      if (lastError) throw lastError;
      return null;
    },
  };
}

/// The first record of a response: a size-prefixed stream, or one bare record.
export function firstRecord(bytes, id) {
  if (hasId(bytes, 4, id)) return bytes;
  const [first] = sizePrefixed(bytes);
  if (!first || !hasId(first, 4, id)) throw new Error(`response holds no ${id} record`);
  return first;
}
export { concat };
