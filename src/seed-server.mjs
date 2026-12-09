// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// Seeding: serves this runtime's cached window on the same gateway routes it pulls from, so a peer (or another
// harness) pulls it exactly as it pulls from a node. The sets and the publisher's signed $PNV notice are sent as they
// were stored; nothing here signs or alters a record.
import * as flatbuffers from "flatbuffers";
import { DAV, DAVT } from "spacedatastandards.org/lib/js/DAV/DAV.js";
import { NST, NSTT } from "spacedatastandards.org/lib/js/NST/NST.js";
import { NSTNodeT } from "spacedatastandards.org/lib/js/NST/NSTNode.js";
import { concat, sizePrefix, sizePrefixed } from "./frames.mjs";

const prefixedFinish = (finish, table, id) => { const b = new flatbuffers.Builder(256); finish(b, table.pack(b), id); return b.asUint8Array(); };

/// Handler (method, url) -> { status, body } over `sdnAp.seed()`; mount it on any HTTP server.
export function seedRoutes({ sdnAp, peerId }) {
  return (url) => {
    const path = new URL(url, "http://seed.invalid").pathname;
    const seed = sdnAp.seed();
    if (path === "/api/v1/peers") {
      const node = Object.assign(new NSTNodeT(), { PEER_ID: peerId, IS_SELF: true, IS_ONLINE: true, STANDARDS: seed.omm ? ["OMM"] : [] });
      const body = prefixedFinish((b, off, id) => b.finish(off, id), Object.assign(new NSTT(), { NODES: [node], SOURCE_PEER_ID: peerId }), "$NST");
      return { status: 200, body: sizePrefix([body]) };
    }
    if (path === `/api/v1/peers/${peerId}/omm/latest`) {
      if (!seed.omm) return { status: 404, body: new Uint8Array(0) };
      const records = [...sizePrefixed(seed.omm)];
      const dav = Object.assign(new DAVT(), { STANDARD: "omm", SCHEMA_NAME: "OMM.fbs", PROVIDER_ID: peerId, KNOWN: true, AVAILABLE: true, SELF_PUBLISHED: true, FRESH: true, RECORD_COUNT: BigInt(records.length), BYTE_COUNT: BigInt(seed.omm.length) });
      return { status: 200, body: concat([sizePrefix([prefixedFinish((b, off, id) => b.finish(off, id), dav, "$DAV")]), seed.omm]) };
    }
    if (path === `/api/v1/peers/${peerId}/pnm`) {
      return seed.notices.length ? { status: 200, body: sizePrefix([seed.notices.at(-1)]) } : { status: 404, body: new Uint8Array(0) };
    }
    return { status: 404, body: new Uint8Array(0) };
  };
}

/// A Node HTTP server on `port` (0 = any) serving the routes; returns { url, close }.
export async function listenSeedServer({ sdnAp, peerId, port = 0, host = "127.0.0.1" }) {
  const { createServer } = await import("node:http");
  const routes = seedRoutes({ sdnAp, peerId });
  const server = createServer((req, res) => {
    const { status, body } = routes(req.url);
    res.writeHead(status, { "content-type": "application/octet-stream", "content-length": body.length });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(port, host, resolve));
  return { url: `http://${host}:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}
