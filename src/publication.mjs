// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// A catalog publication signs its generation and the SHA-256 of the complete
// materialized stream in PNM.FILE_ID. This binds all shard windows, including
// each frame length and alignment byte, before any transport compaction.
import { Builder, ByteBuffer } from "flatbuffers";
import { base58btc } from "multiformats/bases/base58";
import { PNM } from "spacedatastandards.org/lib/js/PNM/PNM.js";
import { PNV, PNVT } from "spacedatastandards.org/lib/js/PNV/PNV.js";
import { pnvKeySource } from "spacedatastandards.org/lib/js/PNV/pnvKeySource.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256Hex } from "./modules.mjs";
import { DAY_MS } from "./frames.mjs";

const filePattern = /^sdn-ap:(OMM|OCM|PPE)\.fbs:((\d{13})-sha256-([a-f0-9]{64}))(?::part-\d{6})?$/;
const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");

function identity(entry) {
  const match = filePattern.exec(entry.FILE_ID());
  if (!match) return null;
  const [, standard, batch, timestamp, digest] = match;
  return { peerId: entry.PUBLISHER_PEER_ID(), standard, batch, issued: Number(timestamp), digest };
}

export function noticeStandard(bytes) {
  try {
    const pnv = PNV.getRootAsPNV(new ByteBuffer(bytes));
    if (pnv.entriesLength() < 1) return null;
    return identity(pnv.ENTRIES(0))?.standard ?? null;
  } catch {
    return null;
  }
}

// The gateway reports its verdict. Verify the embedded size-prefixed PNM
// independently, against the publisher, never against the relaying gateway.
export async function verifySignature(entry, publisher) {
  if (!entry.SIGNATURE_VERIFIED() || entry.SIGNATURE_TYPE() !== "Ed25519" ||
      ![pnvKeySource.PeerIdentifier, pnvKeySource.IdentityRecord, pnvKeySource.OperatorTrust].includes(entry.KEY_SOURCE())) {
    throw new Error("unverified catalog publisher");
  }
  const key = entry.publisherKeyArray();
  // libp2p marshaled Ed25519 PublicKey protobuf, type=1, data=32 bytes.
  if (key?.length !== 36 || hex(key.subarray(0, 4)) !== "08011220") throw new Error("invalid catalog publisher key");
  const raw = key.subarray(4), peer = entry.PUBLISHER_PEER_ID();
  if (publisher.peerId !== peer) throw new Error("unexpected catalog publisher");
  if (publisher.signingKeySHA256 !== undefined) {
    if (await sha256Hex(raw) !== publisher.signingKeySHA256) throw new Error("catalog signing key does not match its pin");
  } else {
    // Ed25519 peer IDs use an identity multihash of the protobuf key.
    const id = base58btc.encode(Uint8Array.of(0, key.length, ...key)).slice(1);
    if (id !== peer) throw new Error("catalog signing key is not bound to the publisher peer");
  }
  const signed = entry.pnmBytesArray();
  if (!signed || signed.length < 12 || new DataView(signed.buffer, signed.byteOffset).getUint32(0, true) !== signed.length - 4 ||
      !PNM.bufferHasIdentifier(new ByteBuffer(signed.subarray(4)))) throw new Error("invalid publisher $PNM");
  const pnm = PNM.getSizePrefixedRootAsPNM(new ByteBuffer(signed));
  const signature = entry.signatureArray(), cid = pnm.CID();
  if (!cid || cid !== entry.CID() || pnm.FILE_ID() !== entry.FILE_ID() || pnm.SIGNATURE_TYPE() !== "Ed25519" ||
      signature?.length !== 64 || pnm.SIGNATURE() !== hex(signature)) throw new Error("publication notice disagrees with its signed $PNM");
  return verifyPnmSignature(pnm.FILE_ID(), cid, signature, raw);
}

// A direct FlatSQL reader verifies the publisher's envelope before it can
// describe the result as a verified entry in its own local PNV.
export function verifyPnmSignature(fileId, cid, signature, rawPublicKey) {
  if (!fileId || !cid || fileId.includes("\0") || cid.includes("\0")) throw new Error("invalid catalog publication subject");
  const payload = new TextEncoder().encode("SDN-DPM-PNM\0" + fileId + "\0" + cid);
  if (!ed25519.verify(signature, payload, rawPublicKey, { zip215: false })) throw new Error("invalid catalog publication signature");
  return true;
}

// Keep only this lane's attestation. Every byte of PNM_BYTES is retained.
// A gateway history may contain unrelated announcements for other datasets.
function selectNotice(history, entry, bytes) {
  if (history.entriesLength() === 1) return bytes;
  const result = Object.assign(new PNVT(), { VERIFIER_PEER_ID: history.VERIFIER_PEER_ID(),
    GENERATED_AT_MS: history.GENERATED_AT_MS(), ENTRIES: [entry.unpack()] });
  const b = new Builder(1024);
  PNV.finishPNVBuffer(b, result.pack(b));
  return b.asUint8Array();
}

export async function verifyPublication({ wire, notice, peerId, standard, dav, publisher, nowMs, cacheDays, cached }) {
  const history = PNV.getRootAsPNV(new ByteBuffer(notice));
  const lane = standard.toUpperCase(), schema = lane + ".fbs";
  // Select the newest advertised generation first. A stale body cannot
  // choose an older matching notice even on a completely cold start.
  const latest = [];
  for (let i = 0; i < history.entriesLength(); i++) {
    const entry = history.ENTRIES(i), issue = identity(entry);
    if (!issue || issue.peerId !== peerId || issue.standard !== lane ||
        entry.STANDARD()?.toUpperCase() !== lane || entry.SCHEMA_NAME() !== schema) continue;
    if (latest.length && issue.issued < latest[0].issue.issued) continue;
    if (latest.length && issue.issued > latest[0].issue.issued) latest.length = 0;
    latest.push({ issue, entry });
  }
  const selected = latest.find(({ entry, issue }) => !dav ||
    (dav.PUBLISHER_PEER_ID() === peerId && dav.SCHEMA_NAME() === schema && dav.BATCH_ID() === issue.batch &&
      dav.PNM_CID() === entry.CID() && dav.PNM_FILE_ID() === entry.FILE_ID() && dav.PNM_SIGNATURE_VERIFIED()));
  if (!selected || selected.issue.digest !== await sha256Hex(wire))
    throw new Error("no matching signed publication for " + schema);
  const { issue, entry } = selected;
  if (latest.some(candidate => candidate.issue.digest !== issue.digest))
    throw new Error("conflicting publications for the same generation");
  await verifySignature(entry, publisher);
  if (!Number.isFinite(nowMs) || !Number.isFinite(cacheDays) || cacheDays <= 0 ||
      issue.issued > nowMs || issue.issued < nowMs - cacheDays * DAY_MS)
    throw new Error("catalog generation outside the signed issue window");
  const isRolling = lane === "PPE";
  for (const bytes of cached) {
    const previous = PNV.getRootAsPNV(new ByteBuffer(bytes));
    for (let j = 0; j < previous.entriesLength(); j++) {
      const prior = identity(previous.ENTRIES(j));
      if (!prior) continue;
      if (prior.peerId !== issue.peerId) throw new Error("catalog publisher changed");
      const sameClock = isRolling ? prior.standard === "PPE" : prior.standard !== "PPE";
      if (sameClock && prior.issued > issue.issued) throw new Error("older catalog generation refused");
      if (prior.standard === lane && prior.issued === issue.issued && prior.digest !== issue.digest)
        throw new Error("catalog generation conflicts with the cached publication");
    }
  }
  return { ...issue, notice: selectNotice(history, entry, notice), cid: entry.CID(), fileId: entry.FILE_ID() };
}
