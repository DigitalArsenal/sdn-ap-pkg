// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// The transport: how current element sets reach this runtime from SDN. It reads an SDN node's gateway, the route the
// console uses for retrieval, so no module makes a network call and the node does the peer-to-peer work:
//   GET /api/v1/peers                          -> $NST   (which peers hold $OMM)
//   GET /api/v1/peers/<peer>/omm/latest        -> [$DAV][$OMM ...]  (size-prefixed stream)
//   GET /api/v1/peers/<peer>/pnm?limit=1       -> $PNV   (the signed publication notice, PNM bytes inside)
// A transport is { pull() -> { omm, notice, peerId } | null }. Anything else that moves these bytes can stand in: an
// sdn-js datasync session, a file, a test double.
import * as flatbuffers from "flatbuffers";
import { DAV } from "spacedatastandards.org/lib/js/DAV/DAV.js";
import { NST } from "spacedatastandards.org/lib/js/NST/NST.js";
import { concat, sizePrefix, sizePrefixed } from "./frames.mjs";

/// The gateways tried when none is configured: the catalog node over SDN, at its peer-label subdomain.
export const DEFAULT_GATEWAYS = Object.freeze(["https://kzwfwjn5ji4purkaknrwvpronfvibl14m4uj4zvolmjz02gajewxm0fo7nsyagx.spacedatanetwork.org"]);

async function get(fetchImpl, url, timeoutMs) {
  const res = await fetchImpl(url, { headers: { accept: "application/octet-stream" }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

const hasId = (bytes, at, id) => bytes.length >= at + 4 && String.fromCharCode(...bytes.subarray(at, at + 4)) === id;

export function gatewayTransport({ gateways = DEFAULT_GATEWAYS, peers, standard = "omm", fetch: fetchImpl = globalThis.fetch, timeoutMs = 20_000 } = {}) {
  const discover = async (gateway) => {
    const nst = NST.getRootAsNST(new flatbuffers.ByteBuffer(firstRecord(await get(fetchImpl, `${gateway}/api/v1/peers`, timeoutMs), "$NST"))).unpack();
    return (nst.NODES ?? [])
      .filter((n) => n.PEER_ID && (n.STANDARDS ?? []).some((s) => s.toLowerCase() === standard))
      .sort((a, b) => Number(b.IS_ONLINE) - Number(a.IS_ONLINE) || (a.LATENCY_MS || 1e9) - (b.LATENCY_MS || 1e9))
      .map((n) => n.PEER_ID);
  };
  return {
    kind: "gateway",
    async pull() {
      let lastError = null;
      for (const gateway of gateways) {
        try {
          for (const peerId of peers ?? (await discover(gateway))) {
            const frames = [...sizePrefixed(await get(fetchImpl, `${gateway}/api/v1/peers/${peerId}/${standard}/latest`, timeoutMs))];
            if (!frames.length || !hasId(frames[0], 4, "$DAV")) continue;
            const dav = DAV.getRootAsDAV(new flatbuffers.ByteBuffer(frames[0]));
            if (!dav.AVAILABLE() || frames.length < 2) continue;
            const notice = firstRecord(await get(fetchImpl, `${gateway}/api/v1/peers/${peerId}/pnm?limit=1`, timeoutMs), "$PNV");
            return { omm: sizePrefix(frames.slice(1)), notice, peerId, gateway };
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
