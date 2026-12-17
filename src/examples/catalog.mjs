// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// Run a small catalog request on Node, or pass --wasmedge for the native host.
// A private gateway may also require its publisher's peer ID.
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { createSdnAp } from "../node.mjs";

const { values } = parseArgs({ options: {
  gateway: { type: "string" },
  publisher: { type: "string" },
  "start-ms": { type: "string" },
  wasmedge: { type: "boolean" },
} });
const startMs = values["start-ms"] === undefined ? undefined : Number(values["start-ms"]);
if (startMs !== undefined && (!values["start-ms"].trim() || !Number.isSafeInteger(startMs))) {
  throw new Error("Pass --start-ms as integer milliseconds since the Unix epoch");
}
const lane = values.wasmedge ? "wasmedge" : "browser"; // The SDK names the in-process WebAssembly host "browser".
const reader = await createSdnAp({
  lane, cache: "memory", limit: 12,
  ...(values.gateway && { gateways: [values.gateway] }),
  ...(values.publisher && { publisher: { peerId: values.publisher } }),
});
try {
  const { source, partial, refused, kept } = await reader.sync();
  if (!reader.status().epochStoreLoaded) throw new Error("No catalog records loaded. Check the gateway and publisher.");
  const output = await reader.propagate(startMs === undefined ? {} : { startMs });
  if (!output.length) throw new Error("No ephemerides for the requested time");
  const ephemerides = output.map((oem) => createHash("sha256").update(oem).digest("hex"));
  console.log(JSON.stringify({ host: values.wasmedge ? "wasmedge" : "node", source, partial, refused, sets: kept, ephemerides }));
} finally {
  await reader.close();
}
