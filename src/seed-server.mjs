// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// A mirror advertises the original publisher and exact signed GP batch.
// The rolling cache can include only a subset of that batch after expiry.
import * as flatbuffers from "flatbuffers";
import { DAV, DAVT } from "spacedatastandards.org/lib/js/DAV/DAV.js";
import { NST, NSTT } from "spacedatastandards.org/lib/js/NST/NST.js";
import { NSTNodeT } from "spacedatastandards.org/lib/js/NST/NSTNode.js";
import { concat, sizePrefix } from "./frames.mjs";

const prefixedFinish = (finish, table, id) => { const b = new flatbuffers.Builder(256); finish(b, table.pack(b), id); return b.asUint8Array(); };

/// Handler returning { status, body } over the most recent verified publication.
export function seedRoutes({ sdnAp, peerId }) {
  return (url) => {
    const path = new URL(url, "http://seed.invalid").pathname;
    const publication = sdnAp.seedPublication();
    if (path === "/api/v1/peers") {
      const node = publication && Object.assign(new NSTNodeT(), { PEER_ID: publication.peerId,
        IS_SELF: publication.peerId === peerId, IS_ONLINE: true, STANDARDS: ["OMM"] });
      const body = prefixedFinish((b, off, id) => b.finish(off, id), Object.assign(new NSTT(), { NODES: node ? [node] : [], SOURCE_PEER_ID: peerId }), "$NST");
      return { status: 200, body: sizePrefix([body]) };
    }
    if (publication && path === `/api/v1/peers/${publication.peerId}/omm/latest`) {
      const dav = Object.assign(new DAVT(), { STANDARD: "omm", SCHEMA_NAME: "OMM.fbs", PUBLISHER_PEER_ID: publication.peerId,
        KNOWN: true, AVAILABLE: true, SELF_PUBLISHED: publication.peerId === peerId, BATCH_ID: publication.batch,
        PNM_CID: publication.cid, PNM_FILE_ID: publication.fileId, PNM_SIGNATURE_VERIFIED: true,
        RECORD_COUNT: BigInt(publication.count), BYTE_COUNT: BigInt(publication.wire.length) });
      return { status: 200, body: concat([sizePrefix([prefixedFinish((b, off, id) => b.finish(off, id), dav, "$DAV")]), publication.wire]) };
    }
    if (publication && path === `/api/v1/peers/${publication.peerId}/pnm`) {
      return { status: 200, body: sizePrefix([publication.notice]) };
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
