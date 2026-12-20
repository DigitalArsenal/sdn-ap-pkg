// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// Browser entry: the module SDK browser host runs the modules, the cache is the best storage the page has (OPFS, else
// IndexedDB, else memory), and the transport reads an SDN gateway. Pass `transport` to feed sets from an sdn-js node's
// datasync instead. SDN-AP is a wasi-threads module: its page is cross-origin isolated (the SDK's rule; Pages-hosted apps get
// it from the COI service worker), so SDN-AP runs its own thread pool in the page as it does in Node. The pool's workers are
// the SDK's Web Workers over the module's shared memory; the page's own thread never blocks on them (SDN-AP's pool spins on
// its done counter where a worker would wait, SPEC 9).
import { createBrowserModuleHarness } from "space-data-module-sdk/host/browser-module";
import { catalogLanes, createSdnApCore, laneTransport } from "./core.mjs";
import { indexedDbCache, memoryCache, opfsCache } from "./cache.mjs";
import { gatewayTransport } from "./gateway.mjs";
import { HOSTING, moduleUrl, verified } from "./modules.mjs";
import { POOL_THREADS } from "./positions.mjs";

/// The pool this page can run: its cores less one (the page's own thread works too), at most POOL_THREADS; 0 where the
/// page is not cross-origin isolated, which has no shared memory for the workers.
export function browserThreads() {
  if (globalThis.crossOriginIsolated !== true || typeof SharedArrayBuffer === "undefined") return 0;
  const cores = Math.floor(Number(globalThis.navigator?.hardwareConcurrency) || 1);
  return Math.min(POOL_THREADS, Math.max(0, cores - 1));
}

// The pool's worker: the SDK's self-contained wasi-thread-pool bundle, from a blob: URL. A worker gets no import map and
// no bundler, so the SDK's own worker file (beside its host source, with bare imports of flatbuffers and the standards)
// does not load in a page; the bundle has no imports. Loaded only when a pool is asked for.
async function poolWorkerUrl(workerUrl) {
  if (workerUrl) return workerUrl;
  const { hostWorkerBundleUrl } = await import("space-data-module-sdk/host/worker-bundles");
  return hostWorkerBundleUrl("wasi-thread-pool");
}

async function openHost(name, { threads = 0, workerUrl } = {}) {
  const res = await fetch(moduleUrl(name));
  if (!res.ok) throw new Error(`${moduleUrl(name)}: HTTP ${res.status}`);
  const pool = threads > 0 ? { enableBrowserWasiThreads: true, maxThreads: threads, wasiThreadWorkerUrl: await poolWorkerUrl(workerUrl) } : {};
  return createBrowserModuleHarness({ wasmSource: await verified(name, new Uint8Array(await res.arrayBuffer())), surface: HOSTING.surfaces[name], ...pool });
}

/// The storage this page can use: OPFS, else IndexedDB, else memory.
export function autoCache(name) {
  if (typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function") return opfsCache({ name: `${name}.lanes.bin` });
  if (typeof indexedDB !== "undefined") return indexedDbCache({ name });
  return memoryCache();
}

/// options: cache (a cache object; default auto), cacheName, transport (default: the SDN gateway), gateways, configuration (a $PCF),
/// limit, intervalMs, environment (FFM's kernel, earthOrientation and spaceWeather), threads (SDN-AP's pool for prepare():
/// browserThreads(), the page's cores less one, at most 16; 0 for none), wasiThreadWorkerUrl (the pool's worker script; default:
/// the SDK's self-contained wasi-thread-pool bundle from a blob: URL, which needs worker-src blob: where a CSP is set).
export async function createSdnAp(options = {}) {
  const cache = options.cache ?? autoCache(options.cacheName ?? "sdn-ap-cache");
  const transport = options.transport === undefined ? laneTransport(options.gateways, options.publisher) : options.transport;
  const threads = options.threads ?? browserThreads();
  const ap = { threads, workerUrl: options.wasiThreadWorkerUrl };
  const hosts = {
    sync: await openHost("sync"), ap: await openHost("ap", ap), ffm: () => openHost("ffm"),
    ...(threads > 0 ? { flight: () => openHost("ap", ap) } : {}),
  };
  return createSdnApCore({ ...options, threads, hosts, cache, transport });
}
export { catalogLanes, gatewayTransport, laneTransport, indexedDbCache, memoryCache, opfsCache };
export { buildConfiguration, readConfiguration } from "./config.mjs";
export { POOL_THREADS, POSITION_STATUS } from "./positions.mjs";
export { WINDOW_MS, composePpeIntoOcm, exportPolynomialRows, indexPpeRows, nextSynchronizedTurn } from "./rows.mjs";
export { getDocumentation } from "./documentation.mjs";
