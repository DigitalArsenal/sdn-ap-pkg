// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// Node (and WasmEdge-lane) entry: the module SDK host runs the modules, the cache is files, the transport reads an SDN
// gateway. With no options it discovers the catalog on SDN, fills a 7-day cache under ~/.cache/sdn-ap and serves from
// that cache when offline.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createBrowserModuleHarness } from "space-data-module-sdk/host/browser-module";
import { catalogLanes, createSdnApCore, laneTransport } from "./core.mjs";
import { fileCache, memoryCache } from "./cache.mjs";
import { gatewayTransport } from "./gateway.mjs";
import { HOSTING, moduleUrl, verified } from "./modules.mjs";
import { POOL_THREADS } from "./positions.mjs";

let runner = null;
// The WasmEdge runner: the named binary, else SDM_WASMEDGE_RUNNER_BINARY, else the SDK builds its wasi-threads runner
// once against the local WasmEdge 0.16.4 SDK (WASMEDGE_DIR, or ~/.local/share/spacedatanetwork/wasmedge-sdk/*).
async function runnerBinary(named) {
  if (named) return named;
  if (process.env.SDM_WASMEDGE_RUNNER_BINARY) return process.env.SDM_WASMEDGE_RUNNER_BINARY;
  if (!runner) {
    const build = await import(new URL("buildWasmEdgeRunner.js", import.meta.resolve("space-data-module-sdk/testing")).href);
    runner = await build.resolveWasmEdgeWasiThreadsRunner({});
  }
  return runner;
}

export async function openModuleHost(name, { lane = "browser", wasmEdgeRunnerBinary } = {}) {
  const bytes = await verified(name, new Uint8Array(await fs.readFile(moduleUrl(name))));
  if (lane === "wasmedge") {
    // the SDK's wasi-threads runner on WasmEdge 0.16.4; builds against the local WasmEdge SDK unless a binary is named
    const { createStandaloneHarness } = await import("space-data-module-sdk/testing/isomorphic");
    return createStandaloneHarness("wasmedge", moduleUrl(name), { surface: HOSTING.surfaces[name], enableThreads: true, wasmEdgeRunnerBinary: await runnerBinary(wasmEdgeRunnerBinary) });
  }
  return createBrowserModuleHarness({ wasmSource: bytes, surface: HOSTING.surfaces[name] });
}

/// options: lane ("browser": the SDK host in Node; "wasmedge": native WasmEdge), cacheDir (~/.cache/sdn-ap), cache (a
/// cache object, or "memory"), transport (default: the SDN gateway), gateways, configuration (a $PCF), limit, intervalMs,
/// environment (FFM's kernel, earthOrientation and spaceWeather), threads (SDN-AP's pool for prepare(): this machine's
/// cores less one, at most 16; 0 for the calling thread alone).
export async function createSdnAp(options = {}) {
  const lane = options.lane ?? "browser";
  const cache = options.cache === "memory" ? memoryCache() : options.cache ?? fileCache({ directory: options.cacheDir ?? path.join(os.homedir(), ".cache", "sdn-ap"), fs, path });
  const transport = options.transport === undefined ? laneTransport(options.gateways, options.publisher) : options.transport;
  const hosts = {
    sync: await openModuleHost("sync", { lane, ...options }), ap: await openModuleHost("ap", { lane, ...options }),
    flight: () => openModuleHost("ap", { lane, ...options }), ffm: () => openModuleHost("ffm", { lane, ...options }),
  };
  const threads = options.threads ?? Math.min(POOL_THREADS, Math.max(0, (os.availableParallelism?.() ?? os.cpus().length) - 1));
  return createSdnApCore({ ...options, threads, hosts, cache, transport });
}
export { catalogLanes, fileCache, memoryCache, gatewayTransport, laneTransport };
export { buildConfiguration, readConfiguration } from "./config.mjs";
export { POOL_THREADS, POSITION_STATUS } from "./positions.mjs";
export { WINDOW_MS, composePpeIntoOcm, exportPolynomialRows, indexPpeRows, nextSynchronizedTurn } from "./rows.mjs";
export { getDocumentation } from "./documentation.mjs";
export { listenSeedServer, seedRoutes } from "./seed-server.mjs";
