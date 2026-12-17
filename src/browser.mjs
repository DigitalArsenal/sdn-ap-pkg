// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// Browser entry: the module SDK browser host runs the modules (cross-origin isolated pages get the shared-memory
// SDN-AP; others run it on one thread; FFM needs an isolated page), the cache is the best storage the page has (OPFS, else IndexedDB, else memory),
// and the transport reads an SDN gateway. Pass `transport` to feed sets from an sdn-js node's datasync instead.
import { createBrowserModuleHarness } from "space-data-module-sdk/host/browser-module";
import { catalogLanes, createSdnApCore, laneTransport } from "./core.mjs";
import { indexedDbCache, memoryCache, opfsCache } from "./cache.mjs";
import { gatewayTransport } from "./gateway.mjs";
import { HOSTING, moduleUrl, verified } from "./modules.mjs";

async function openHost(name) {
  const res = await fetch(moduleUrl(name));
  if (!res.ok) throw new Error(`${moduleUrl(name)}: HTTP ${res.status}`);
  return createBrowserModuleHarness({ wasmSource: await verified(name, new Uint8Array(await res.arrayBuffer())), surface: HOSTING.surfaces[name] });
}

/// The storage this page can use: OPFS, else IndexedDB, else memory.
export function autoCache(name) {
  if (typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function") return opfsCache({ name: `${name}.lanes.bin` });
  if (typeof indexedDB !== "undefined") return indexedDbCache({ name });
  return memoryCache();
}

/// options: cache (a cache object; default auto), cacheName, transport (default: the SDN gateway), gateways, configuration (a $PCF),
/// limit, intervalMs, environment (FFM's kernel, earthOrientation and spaceWeather).
export async function createSdnAp(options = {}) {
  const cache = options.cache ?? autoCache(options.cacheName ?? "sdn-ap-cache");
  const transport = options.transport === undefined ? laneTransport(options.gateways, options.publisher) : options.transport;
  return createSdnApCore({ ...options, hosts: { sync: await openHost("sync"), ap: await openHost("ap"), ffm: () => openHost("ffm") }, cache, transport });
}
export { catalogLanes, gatewayTransport, laneTransport, indexedDbCache, memoryCache, opfsCache };
export { buildConfiguration, readConfiguration } from "./config.mjs";
export { POSITION_STATUS } from "./positions.mjs";
export { getDocumentation } from "./documentation.mjs";
