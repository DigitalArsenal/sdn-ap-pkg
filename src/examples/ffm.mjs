// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// Run the Full Force Model using a supplied state, SPK kernel and size-prefixed EOP and SPW streams.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createSdnAp } from "../node.mjs";

const [state, kernel, earthOrientation, spaceWeather, host] = process.argv.slice(2);
if (!spaceWeather || process.argv.length > 7 || (host !== undefined && host !== "wasmedge")) {
  throw new Error("Usage: node ffm.mjs state.opm kernel.bsp earth-orientation.eop space-weather.spw [wasmedge]");
}
const read = (file) => new Uint8Array(readFileSync(file));
const reader = await createSdnAp({
  lane: host ?? "browser", cache: "memory", transport: null,
  environment: {
    kernel: read(kernel),
    earthOrientation: read(earthOrientation),
    spaceWeather: read(spaceWeather),
  },
});
try {
  const oem = await reader.propagateFfm({ state: read(state) });
  console.log(JSON.stringify({ host: host ?? "node", bytes: oem.length, sha256: createHash("sha256").update(oem).digest("hex") }));
} finally {
  await reader.close();
}
