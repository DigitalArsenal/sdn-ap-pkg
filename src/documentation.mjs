// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Generated from package/README.md by package/tools/embed-guide.mjs.

/// Return this version's complete usage guide as Markdown. No reader or catalog is required.
export function getDocumentation() {
  return `# @spacedatanetwork/sdn-ap

Use SDN-AP in Node, Chromium or WasmEdge to propagate **SGP4**, **SGP4-XP** and **SDN-AP** mean elements.
The bundle also includes the **Full Force Model** (FFM) for a state you provide. A separate producer estimates
the elements. The installed reader cannot estimate AP elements from a Cartesian state.

A first run needs a reachable catalog gateway or a supplied cache. The default cache window is seven days.
Check \`status().epochStoreLoaded\` after synchronization. With an empty cache and an unavailable gateway,
\`sync()\` reports \`source: "none"\` and the reader has no orbit to propagate. An existing cache can serve offline.
See [current availability](https://digitalarsenal.github.io/sdn-ap/status.html).

PolyForm Noncommercial 1.0.0: free for non-commercial use; commercial use needs a license from Edgesource Corporation (tj@edgesource.com). Versions released before 2026-11-08 stay under Apache-2.0. © Edgesource Corporation

Site: https://digitalarsenal.github.io/sdn-ap/

## Install

\`sdn-ap\` is not published as a standalone npm package. Install \`@spacedatanetwork/sdn-js\` (which bundles \`sdn-ap\` via GitHub import) or install this repository directly from GitHub:

\`\`\`sh
npm install @spacedatanetwork/sdn-js
\`\`\`

\`\`\`js
import { createSdnAp } from "@spacedatanetwork/sdn-js/sdn-ap";
\`\`\`

Note: \`@spacedatanetwork/sdn-js\` itself is MIT-licensed, while the bundled \`sdn-ap\` module is licensed under \`PolyForm-Noncommercial-1.0.0\`.

Or install directly from GitHub:

\`\`\`sh
npm install github:DigitalArsenal/sdn-ap-pkg
\`\`\`

\`\`\`js
import { createSdnAp } from "@spacedatanetwork/sdn-ap";
\`\`\`

## Read the installed guide

Call \`getDocumentation()\` to give a tool or an app this complete Markdown guide as a string.
After importing the library, you can read it offline before opening a reader. The call
requires no catalog, cache or WebAssembly instance.

\`\`\`js
import { getDocumentation } from "@spacedatanetwork/sdn-ap/documentation";

const guide = getDocumentation();
\`\`\`

The \`/documentation\` entry loads just the guide. If you already import the reader, the
same function is available from \`@spacedatanetwork/sdn-ap\` in Node and browsers.
SDK releases that bundle this version expose it on \`@spacedatanetwork/sdn-js/sdn-ap\`.
Check the [current catalog status](https://digitalarsenal.github.io/sdn-ap/status.html)
separately before relying on a live source.

## Propagators

| Propagator | Module | Flies | Call | Output |
| --- | --- | --- | --- | --- |
| SGP4 | \`wasm/sdn-ap.wasm\` | \`$OMM\` element sets, theory SGP4 (ingested to \`$OCM\` by \`ingest_omm\`) | \`propagate()\` | one \`$OEM\` per series |
| SGP4XP | \`wasm/sdn-ap.wasm\` | \`$OCM\` element sets, theory SGP4XP | \`propagate()\` | one \`$OEM\` per series |
| SDN-AP | \`wasm/sdn-ap.wasm\` | \`$OCM\` mean elements, theory AP | \`propagate()\` | one \`$OEM\` per series |
| FFM (Full Force Model, profile FFM-1) | \`wasm/ffm.wasm\` | one \`$OPM\` or \`$OEM\` state | \`propagateFfm()\` | one \`$OEM\` |

A third WASM module, \`wasm/sdn-element-sync.wasm\`, decides which sets the cache and propagator hold. FFM is a
module of its own (modules \`propagator/ffm\`, \`com.orbpro.ffm\` 2.8.0) and shares no code with the other two; it is opened on
the first \`propagateFfm()\` call.

## How the reader gets its element sets

\`\`\`
                 SDN node gateway (the catalog node, or any node that holds the sets)
                                |   GET /api/v1/peers, /peers/<id>/omm/latest, /peers/<id>/ocm/latest, /peers/<id>/pnm
                                v
   transport  --- $OMM and $OCM lanes + $PNV notice -->  sdn-element-sync (WASM)  <---- cache (OPFS | IndexedDB | files | memory)
   (bytes)                                                  merge: window, expiry by epoch,             ^   window snapshot and
                                                            de-duplication, signature gate              |   notices written back
                                                                  |                                     |
                    window snapshot ($OMM lane, $OCM lane) ------+-------------------------------------+
                                                                  v
                     SDN-AP (WASM): ingest_omm ($OMM lane -> $OCM), load_epochs ($OCM), propagate_epochs  ->  $OEM per series
                                  seed(): the $OMM lane and the publisher's notice, served to the next peer
\`\`\`

For each standard, the gateway returns size-prefixed records. A node serving a stored batch by reference sends the
published bytes directly with media type \`application/vnd.sdn.flatbuffers.stream\` and \`x-sdn-record-count\`. An inline
response starts with a \`$DAV\` availability record followed by the data. The transport checks the type of every record
and the declared count. For cross-origin browser requests, expose \`x-sdn-record-count\` with \`Access-Control-Expose-Headers\`
so the browser can check it. Both delivery paths require the publication notice and use the same sync verification.

The harness moves bytes and schedules work. Which sets are kept, how they expire and which are new is decided by the
\`sdn-element-sync\` module; which set answers a time, the handover blend between consecutive sets and the propagation run
in the SDN-AP module's epoch store (SPEC 14). The cache holds the module's window snapshot, so expiry by epoch is the
module's merge, not a sweep over stored rows.

Each \`sync()\` reads the cache and requests the newest \`$OMM\` and \`$OCM\` datasets and their \`$PNV\` notices.
After verification it runs \`merge\` with a \`$QRP\` window (now minus the cache days) on both lanes. \`ingest_omm\` turns
the \`$OMM\` lane into \`$OCM\` (derived at each load, never cached) and \`load_epochs\` replaces SDN-AP's resident store with
both lanes under the \`$PCF\`'s \`EPOCH_STORE\` table (no \`$PCF\` is sent when the settings are the defaults; a configuration
or a record the module cannot take is refused by name here: \`configuration-refused INTEGRATOR\`, \`user-defined-parameters:1\`,
\`mean-element-theory-unspecified\`). Every flight call carries \`$OCM\` frames and at most one \`$PCF\`. \`propagate()\` calls
\`propagate_epochs\` at the \`$PCF\`'s \`OUTPUT\` times (\`START_TIME\`, \`STOP_TIME\`, \`STEP_SECONDS\`, \`FRAME\`): one \`$OEM\` per series (object, theory, originator),
each state from the set \`SELECTION\` picks or, inside a handover, the blend of two. On an offline restart, \`sync()\` reports \`source: "cache"\`
when the cache supplies the records. The cache is written after a successful load. Check \`offline\` for the transport
error, \`refused\` for rejected changes and \`partial\` for incomplete delivery. A complete network update has
\`source: "peer"\`, \`partial: false\` and an \`issued\` time in UTC milliseconds.
A verified pull capped by \`limit\` reports \`source: "peer"\`, \`partial: true\` and \`refused: false\`.
Here \`source\` describes how the reader got the records. Inspect the records for the orbit source.

SDN-AP uses the SDK's direct interface for element ingestion and flight. All the series for one request
come back together without going through the threaded command host’s 16 MiB output buffer. The module’s
state limits, per-frame size limits and host memory limits still apply. The default configuration propagates
each series under its own theory. It does not choose one winning theory per satellite.

## Quick start

### Run the installed examples

In a shell at the root of your project, find the folder containing the Node entry. Use the command for your installation.

\`\`\`sh
# @spacedatanetwork/sdn-js
AP_DIR=$(node -p 'require("node:path").dirname(require.resolve("@spacedatanetwork/sdn-js/sdn-ap/node"))')
\`\`\`

\`\`\`sh
# Direct GitHub installation of @spacedatanetwork/sdn-ap
AP_DIR=$(node -p 'require("node:path").dirname(require.resolve("@spacedatanetwork/sdn-ap/node"))')
\`\`\`

Run either command below with the same installed files. For a private gateway, append
\`--gateway "$GATEWAY_URL" --publisher "$PUBLISHER_PEER_ID"\` with the URL and the trusted publisher's peer ID.
Use \`--start-ms\` with a Unix timestamp in milliseconds to compare a fixed prediction window.

\`\`\`sh
node "$AP_DIR/examples/catalog.mjs"
node "$AP_DIR/examples/catalog.mjs" --wasmedge
\`\`\`

This example requests up to 12 sets per stream and uses memory only. It prints the host, source,
partial and refusal flags, set count and one SHA-256 digest per returned ephemeris. Compare the digests from both hosts with
the same records and start time. A digest identifies the output bytes. It gives no measure of orbit accuracy.
An unavailable gateway or an empty catalog gives an error. See [WasmEdge](#wasmedge) for native host requirements.

### Run the WebAssembly examples in 13 languages

Set \`AP_DIR\` above, then choose a new folder. The command writes a self-contained
copy of the examples with the evaluator from this installation. It refuses an
existing folder. Your first run needs network access for the pinned development
dependencies. The examples use synthetic inputs and contact no catalog.

\`\`\`sh
node "$AP_DIR/examples/languages.mjs" sdn-ap-lab
cd sdn-ap-lab/examples
node run-all.e2e.mjs --only js,module
\`\`\`

The JavaScript run checks the module, its provenance, notices and licenses, then
compares the returned OEM bytes with the reference. The three inputs are two XP
element sets and one GP set. This checks the ABI and decoding. It does not measure
orbit accuracy or generate AP records.

Open \`README.md\` in that directory for the required toolchains. Replace \`js\`
with a binding ID to compare its output with JavaScript. The IDs are \`cpp\`,
\`cs\`, \`dart\`, \`go\`, \`java\`, \`js\`, \`kt\`, \`lob\`, \`php\`, \`py\`, \`rs\`, \`sw\`
and \`ts\`. Run \`node run-all.e2e.mjs\` to check every language.

### Supplied element sets

#### Browser

\`\`\`html
<script type="module">
  import { createSdnAp } from "@spacedatanetwork/sdn-ap/browser";
  const sdnAp = await createSdnAp();      // OPFS, else IndexedDB, else memory
  try {
    const result = await sdnAp.sync();
    if (!sdnAp.status().epochStoreLoaded) throw new Error(result.offline ?? "No catalog records");
    const ephemerides = await sdnAp.propagate();
    console.log(result.source, ephemerides.length);
  } finally {
    await sdnAp.close();
  }
</script>
\`\`\`

With a bundler nothing else is needed. Without one, map the bare imports (\`flatbuffers\`, \`space-data-module-sdk/host/browser-module\`,
\`space-data-module-sdk/host/worker-bundles\`, \`spacedatastandards.org/\`) to the installed files with an import map, as
\`test/browser.e2e.mjs\` does. The page must be cross-origin isolated (\`Cross-Origin-Opener-Policy: same-origin\`,
\`Cross-Origin-Embedder-Policy: require-corp\`, or the COI service worker on a static host): SDN-AP and FFM share memory between
threads. SDN-AP's thread pool runs in the page on Web Workers started from a \`blob:\` URL, so a page with a Content Security
Policy allows \`worker-src blob:\`.

For offline use, reopen the same origin in the same persistent browser profile. A temporary or private context can
lose its OPFS files while a long calculation is running. Browser storage may also be cleared or evicted. Call
\`await sdnAp.restore()\` to read the local cache without contacting the network. Check \`epochStoreLoaded\` and
\`sets\` on the returned status before requesting any ephemerides. An empty cache means the client has no local
elements. Obtain a fresh verified publication when connected. A restored cache alone does not establish freshness.

To feed sets from an sdn-js node's datasync instead of a gateway, pass \`transport\`: any object with
\`pull() -> { omm, ocm, notices, peerId } | null\`, where \`omm\` is a size-prefixed \`$OMM\` stream (the SGP4 lane), \`ocm\` a
size-prefixed \`$OCM\` stream (the SGP4XP and AP lane), either may be null, and \`notices\` the \`$PNV\` records that came with
them. \`catalogLanes({ omm, ocm })\` makes one from two single-lane transports (\`gatewayTransport({ standard: "omm" })\`,
\`gatewayTransport({ standard: "ocm" })\`), as the default \`laneTransport(gateways)\` does.

#### Node

\`\`\`js
import { createSdnAp } from "@spacedatanetwork/sdn-js/sdn-ap";

const sdnAp = await createSdnAp();
try {
  const result = await sdnAp.sync();
  if (!sdnAp.status().epochStoreLoaded) throw new Error(result.offline ?? "No catalog records");
  const ephemerides = await sdnAp.propagate();
  console.log(result.source, ephemerides.length);
} finally {
  await sdnAp.close();
}
\`\`\`

The module SDK host runs the modules on Node's WebAssembly engine.

#### WasmEdge

\`\`\`js
import { createSdnAp } from "@spacedatanetwork/sdn-ap";
const sdnAp = await createSdnAp({ lane: "wasmedge" });
\`\`\`

Use the [installed catalog example](#run-the-installed-examples) with \`--wasmedge\`.

\`lane: "wasmedge"\` runs the same \`.wasm\` files on native WasmEdge 0.16.4 through the module SDK's wasi-threads
runner (the node's pin). The first run builds that runner from the SDK's pinned, patched WasmEdge source (git, cmake and
a C++ compiler; the result is cached). To use a runner you already have, set \`SDM_WASMEDGE_RUNNER_BINARY\`, or
\`WASMEDGE_INCLUDE_DIR\` and \`WASMEDGE_LIB_DIR\` for a WasmEdge 0.16.4 SDK. The modules need WASI preview 1 and
wasi-threads and make no host calls, so any host that provides those can run them. Native and browser lanes return
identical bytes (\`test/package.e2e.mjs\` compares them).

### FFM

FFM needs no element sets and no network: give it a state and its environment.

#### Node

\`\`\`js
import fs from "node:fs";
import { createSdnAp } from "@spacedatanetwork/sdn-ap";

const read = (file) => new Uint8Array(fs.readFileSync(file));
const sdnAp = await createSdnAp({ transport: null, cache: "memory",   // FFM does not use the element-set cache
  environment: { kernel: read("de440s.bsp"), earthOrientation: read("eop.bin"), spaceWeather: read("spw.bin") } });
const oem = await sdnAp.propagateFfm({ state: read("state.opm") });   // one $OEM: the state's epoch to + 24 h, every 600 s
await sdnAp.close();
\`\`\`

To run the installed FFM example, [set \`AP_DIR\`](#run-the-installed-examples) and supply
your own state and environment files in the order shown. The command prints the size
and SHA-256 digest of the returned OEM. It works without a gateway.

\`\`\`sh
node "$AP_DIR/examples/ffm.mjs" state.opm de440s.bsp eop.bin spw.bin
\`\`\`

Append \`wasmedge\` to use the native host.

#### Browser

\`\`\`js
import { createSdnAp } from "@spacedatanetwork/sdn-ap/browser";
const get = async (url) => new Uint8Array(await (await fetch(url)).arrayBuffer());
const sdnAp = await createSdnAp({ transport: null, cache: "memory",
  environment: { kernel: await get("de440s.bsp"), earthOrientation: await get("eop.bin"), spaceWeather: await get("spw.bin") } });
const oem = await sdnAp.propagateFfm({ state: await get("state.opm") });
\`\`\`

On a cross-origin isolated page (above). Node and the browser give the same \`$OEM\` bytes.

#### WasmEdge

\`\`\`js
const sdnAp = await createSdnAp({ lane: "wasmedge", transport: null, cache: "memory", environment });
const oem = await sdnAp.propagateFfm({ state });
\`\`\`

The same module on native WasmEdge 0.16.4, the same bytes as Node. The SDK's WasmEdge runner interprets the module, so a
native run takes far longer than on Node's WebAssembly engine; use a short grid there.

## FFM

\`propagateFfm({ state, configuration, environment, startMs, horizonHours, stepSeconds, grid })\` flies one state and returns
one \`$OEM\`. FFM is the full force model of modules \`propagator/ffm\`, defined by its \`FFM.md\` (profile FFM-1: EGM2008 70x70,
Sun, Moon, Venus, Mars and Jupiter from the JPL kernel, cannonball radiation pressure with the conical shadow, Knocke Earth
radiation, NRLMSISE-00 drag, IERS 2010 solid tides, FES2004 ocean tides, IERS 2010 relativity; RK78 at relative tolerance 1e-14 with
steps to 120 s). The integration, the frames and the time scales are the module's; the package encodes the request and the result.

| Input | Type | Meaning |
| --- | --- | --- |
| \`state\` | \`$OPM\` or \`$OEM\` record (a bare FlatBuffer) | An \`$OPM\`'s state, or the first state of an \`$OEM\`'s first block. Earth-centered, in GCRF, ICRF, EME2000 or J2000 axes (\`TEME\`, and any axes FFM does not take, come back refused by name), with its epoch in UTC, TT or TDB. An \`$OPM\` that states a spacecraft (MASS, DRAG_AREA, DRAG_COEFF, SOLAR_RAD_AREA and SOLAR_RAD_COEFF, with equal areas) replaces the configuration's mass, area and coefficients; otherwise FFM-1's a priori coefficients apply. |
| \`configuration\` | \`$PCF\` | \`buildFfmConfiguration()\` (from \`@spacedatanetwork/sdn-ap/ffm\`) or any \`$PCF\` with \`THEORY\` FFM. Default: FFM-1. |
| \`environment\` | \`{ kernel, earthOrientation, spaceWeather }\` | Per call, or once in \`createSdnAp({ environment })\`. \`kernel\`: an SPK (DAF) file as bytes, covering the arc. \`earthOrientation\`: a size-prefixed \`$EOP\` stream of daily rows covering the arc. \`spaceWeather\`: a size-prefixed \`$SPW\` stream of daily rows covering the arc and the day before it. Each is optional here; FFM refuses by name what its force model needs and was not given. |
| \`startMs\`, \`horizonHours\`, \`stepSeconds\` | numbers | The grid: from \`startMs\` (default: the state's epoch) for \`horizonHours\` (default 24) every \`stepSeconds\` (default: the \`$PCF\`'s \`OUTPUT.STEP_SECONDS\`, 600). The last state is exactly at the end. Labels are in the state's time system. |
| \`grid\` | \`$OEM\` | A grid template instead (one block with \`START_TIME\`, \`STOP_TIME\`, \`STEP_SIZE\`, \`TIME_SYSTEM\`). |

FFM takes the kernel, Earth orientation and space weather as typed inputs: SDN publishes space weather and Earth orientation
as \`$SPW\` and \`$EOP\` (SDS) and NAIF kernels as \`$PNM\` records pinned by CID, and the package does not retrieve them. Pass what
you retrieved, with the provenance check that belongs to your transport.

### FFM configuration

Forces and the integrator are tables of the \`$PCF\` (SDS 1.321.0), never JSON. \`buildFfmConfiguration()\` writes one; its
\`FORCES\` and \`INTEGRATOR\` start as FFM's own catalog configuration (\`vendor/ffm/catalog-configuration.mjs\`, the file the module
was published with) and \`forces\` and \`integrator\` lay fields of \`PCFForceModel\` and \`PCFIntegratorSettings\` over them.

\`\`\`js
import { buildFfmConfiguration } from "@spacedatanetwork/sdn-ap/ffm";
const configuration = buildFfmConfiguration({ forces: { ENABLE_DRAG: false }, stepSeconds: 60 });
const oem = await sdnAp.propagateFfm({ state, configuration, environment: { kernel, earthOrientation } });   // drag off: no space weather
\`\`\`

| \`$PCF\` field | \`buildFfmConfiguration\` | Default | Meaning |
| --- | --- | --- | --- |
| \`THEORY\` | (always) | \`FFM\` | Any other theory is refused. |
| \`FORCES\` | \`forces\` | FFM-1 | The force model, complete as stated. |
| \`INTEGRATOR\` | \`integrator\` | FFM's catalog integrator | |
| \`OUTPUT.FRAME\` | \`frame\` | \`UNSPECIFIED\` | FFM returns states in the axes of the state it is given; a frame named here must be those axes. |
| \`OUTPUT.STEP_SECONDS\` | \`stepSeconds\` | \`600\` | The default grid's step. |
| \`OUTPUT.MAXIMUM_STATES\` | \`maxStates\` | \`500000\` | Most states one call may produce. |

\`FIT\` and \`EVENTS\` are refused by name; \`EPOCH_STORE\` applies to the element sets and FFM ignores it.

### FFM output

One \`$OEM\` block: \`CENTER_NAME\` EARTH, the state's frame, \`TIME_SYSTEM\` the grid's, position in km and velocity in km/s at the
grid's labels, \`ORIGINATOR\` \`com.orbpro.ffm 2.3.3\`. The block \`COMMENT\` says \`FFM-1\` while the force model is FFM-1 and
\`Custom force model\` as soon as any term differs (a spacecraft's own mass, area and coefficients do not change which terms act),
then the module and its ephemeris source. A request FFM refuses comes back as an error that names it, for example
\`FFM invoke: status 1 eop-data-required ...\`, \`space-weather-out-of-range\`, \`ephemeris-source\`, \`unsupported-time-scale\`; what
the package cannot encode is named the same way (\`state frame "XYZ"\`, \`OPM states MASS but not DRAG_AREA, ...\`,
\`FFM configuration-refused THEORY UNSPECIFIED\`).

## Element set configuration

Configuration is one \`$PCF\` FlatBuffer (SDS 1.321.0). \`buildConfiguration()\` writes one; every field is optional and
falls back to the schema default; \`createSdnAp({ configuration })\` takes it. The harness reads its settings from the
\`$PCF\` \`EPOCH_STORE\` table and hands the same \`$PCF\` to SDN-AP. (FFM's \`$PCF\` is \`buildFfmConfiguration()\`, above.)

\`\`\`js
import { createSdnAp, buildConfiguration } from "@spacedatanetwork/sdn-ap";
const sdnAp = await createSdnAp({ configuration: buildConfiguration({ cacheDays: 3, selection: "LATEST_BEFORE" }) });
\`\`\`

| \`$PCF\` field | \`buildConfiguration\` | Default | Meaning |
| --- | --- | --- | --- |
| \`EPOCH_STORE.CACHE_DAYS\` | \`cacheDays\` | \`7\` | The rolling window. Sets with an epoch before now minus this are dropped. A day of the full catalog is about 0.4 GB, and loading a window takes about five times its size in memory. |
| \`EPOCH_STORE.MAX_SETS_PER_OBJECT\` | \`maxSetsPerObject\` | \`0\` | Cap per object and theory (0: none beyond the window). |
| \`EPOCH_STORE.SELECTION\` | \`selection\` | \`NEAREST\` | \`NEAREST\` or \`LATEST_BEFORE\`: which set answers a request time. |
| \`EPOCH_STORE.BLEND_WINDOW_SECONDS\` | \`blendWindowSeconds\` | \`3600\` | Blend window between consecutive sets (0: switch without a blend). |
| \`EPOCH_STORE.BLEND_SHAPE\` | \`blendShape\` | \`SMOOTHSTEP\` | \`SMOOTHSTEP\` or \`HERMITE\`. |
| \`THEORY\` | \`theory\` | \`UNSPECIFIED\` | Each set’s theory by default. An explicit \`SGP4\`, \`SGP4XP\` or \`AP\` must match the set. |
| \`OUTPUT\` | \`frame\`, \`stepSeconds\` | \`TEME\`, 600 | The times \`propagate()\` asks for: its frame (\`TEME\`, \`GCRF\` or \`EME2000\`) and step; \`propagate()\` writes \`START_TIME\` and \`STOP_TIME\`. |

Other options, none of them settings of the propagator:

| Option | Default | Meaning |
| --- | --- | --- |
| \`cache\` | auto | A cache object. Browser: OPFS, else IndexedDB, else memory. Node: files in \`cacheDir\` (\`~/.cache/sdn-ap\`). \`"memory"\` for none. |
| \`transport\`, \`gateways\` | the catalog node over SDN | Where sets come from. \`null\` runs from the cache only. |
| \`publisher\` | pinned SDN-AP publisher | Expected \`{ peerId, signingKeySHA256 }\`. The gateway can be a different peer. |
| \`limit\` | \`0\` | Cap on kept sets per lane (the oldest epochs drop first). |
| \`mergeBytes\` | 32 MiB | Input per element-sync call. A larger window merges in catalog-number ranges with the same result; a \`limit\` above 0 merges in one call. |
| \`intervalMs\` | 30 minutes | The sync period after \`start()\`. |
| \`horizonHours\` | \`24\` | How far past its start \`propagate()\` and \`propagateFfm()\` sample. |
| \`environment\` | none | FFM's \`kernel\`, \`earthOrientation\` and \`spaceWeather\`. |
| \`lane\` (Node) | \`"browser"\` | \`"wasmedge"\` for native WasmEdge. |
| \`threads\` | cores less one, at most 16 | SDN-AP's own thread pool for \`prepare()\`, started at its first call, in Node and in a cross-origin isolated page alike. The results are the same bytes at any count. \`propagate()\` then runs on a second SDN-AP instance with a pool of the same size, so a whole catalog's flight and the frame store never share one module memory. \`0\` builds on the calling thread. |

Calls: \`sync()\` (its result counts both lanes and gives each in \`lanes.omm\` and \`lanes.ocm\`), \`start()\`, \`status()\`, \`restore()\`
(load the cache without the network), \`propagate({ startMs, horizonHours, stepSeconds, frame, configuration })\` (the start
defaults to now and another \`configuration\` runs the same window under it), \`seed()\` (both lanes and their notices),
\`propagateFfm(...)\` (FFM, above), \`stop()\`, \`close()\`. \`listenSeedServer({ sdnAp, peerId })\` (Node) relays
the publisher's original, unexpired \`$OMM\` stream after a verified network pull. The recipient reports a partial
catalog. A filtered window restored from disk is never advertised as the signed publication.

### Catalog results with refusals

Use \`propagateCatalog(options)\` to keep the results for other series when a series
cannot propagate. It takes the same options as \`propagate()\` and runs the same single
native request. \`propagate()\` still throws on any nonzero status.

\`\`\`js
const { ephemerides, refusals, firstError } = await sdnAp.propagateCatalog();
for (const r of refusals) console.warn(r.seriesIndex, r.norad, r.comment);
\`\`\`

- \`ephemerides\` holds the successful \`$OEM\` records in response order. A series
  cut short by decay can have a usable interval and fewer epochs. Check that interval.
- Each refusal carries the zero-based \`seriesIndex\` in the full response, \`norad\`,
  \`objectId\`, \`originator\`, \`rejectedEpochs\`, the native \`comment\` (details for up to
  eight epochs), and the empty \`$OEM\` in \`ephemeris\`. One object can have several
  series. A NORAD number alone cannot identify a theory.
- \`firstError\` contains the native \`statusCode\`, \`errorCode\` and \`errorMessage\`
  when series were refused. It is \`null\` on success. All series can be refused.
  Invalid inputs, frame and resource failures and request limits still throw.

The result covers the series selected by the native epoch store. Its default
seven-day window counts back from the newest supplied epoch, which can be in
the future. Aged-out records do not appear as refusals. For a full offline
replay, pass \`configuration: buildConfiguration({ cacheDays: 0 })\` to the
propagation call. Sync cannot restore data it already expired. Check the age
of those elements before using their predictions.

## Every object at one instant

\`positions()\` gives the state of every loaded object at one time, fast enough to call on every frame of a display.

\`\`\`js
await sdnAp.prepare({ time: Date.now(), aheadSeconds: 600 });
const { count, noradIds, states, status } = sdnAp.positions({ time: Date.now(), frame: "ECEF" });
// object i: x = states[i], y = states[count + i], z = states[2 * count + i], then vx, vy, vz
\`\`\`

It reads short polynomials of SDN-AP's own states. They are built from the full theory, the same one \`propagate()\` runs.

- **Ready at once.** A catalog record can carry its polynomials in \`DERIVED_EPHEMERIS\`. The reader checks that they belong to
  this module file and to that record, and uses them without any building. Anything else is ignored.
- **\`prepare()\`** builds the ones that are missing, on SDN-AP's own thread pool (\`threads\`) in Node and in the page, and yields
  to other work after every few rows, so a page stays responsive. It resolves with
  \`{ done, pending, built, threads }\`. Pass an \`AbortSignal\` as \`signal\` to stop early.
- **A polynomial covers a short time.** Call \`prepare()\` again as the clock moves on. \`aheadSeconds\` (at most 2,880) builds the
  next ones early. The store has room for two polynomials an object, so a look-ahead also works when every record was issued at
  the same time and all of them need their next polynomial at once (about 72 MB of SDN-AP's memory for the published catalog).
- **Several days in the window.** An object with more than one set answers from the polynomials of its sets, so it needs
  \`prepare()\` like any other. Around a switch between two of its sets (the hour of their blend and at most 3 minutes on each
  side) it is flown directly, which is slow when many objects switch at once. A program that shows the present passes
  \`buildConfiguration({ maxSetsPerObject: 1 })\` to \`createSdnAp()\`: each object then answers from its newest set alone. The
  cache still keeps every day, and \`propagate({ configuration: buildConfiguration() })\` still picks among all of them.
- **\`status\`** has one value per object: \`POSITION_STATUS.ready\`, \`pending\` (call \`prepare()\`) or \`refused\`. States that are not
  ready are \`NaN\`.
- **\`objects()\`** names the entries in the same order: \`noradId\`, \`objectId\`, \`name\`, \`theory\`, \`originator\`.
- SGP4 and SGP4-XP sets answer in the same call. They are propagated directly, and so is an SDN-AP object at a time no
  polynomial serves (a highly eccentric orbit near perigee or a switch between two sets, say).

\`TEME\` states are in km and km/s, \`ECEF\` states in m and m/s. Covariance is not included. Both calls need the module in this
process, so the WasmEdge lane does not offer them.

Publishers: build polynomials with \`sdnap_set_full_precision(1)\` on this module file, and write each record with its size prefix in
one step. A prefix added afterwards breaks the 8-byte alignment, and the reader then ignores the polynomials.

## Long-term studies (\`sdn-ap-history\` and \`sdn-ap-study\`)

Two commands support reproducible multi-month studies without network access or wall-clock dependence:

1. **\`sdn-ap-history\`** chains archived \`$OMM\`, \`$OCM\` and \`$MOR\` records into deterministic daily UTC slices (\`slices/YYYY-MM-DD.bin\`) and writes a SHA-256 index (\`manifest.json\`, schema \`sdn-ap-history-manifest/v1\`). Any \`$OMM\` inputs are ingested via \`ingest_omm\` so slices store canonical \`$OCM\` and \`$MOR\` records, with optional covariance stripping (\`--covariance strip\`) or full covariance retention (\`--covariance keep\`, default).
2. **\`sdn-ap-study\`** reads either raw \`--records\` or a verified \`--history\` store (selecting only the slices covering \`--start - --lookback-days\` through \`--stop\` and checking every slice SHA-256 before loading), calls \`load_epochs\` and \`propagate_epochs\` on the pinned \`wasm/sdn-ap.wasm\` binary (\`browser\` or \`wasmedge\` lane), and writes \`oem/*.oem\` plus a deterministic SHA-256 \`manifest.json\`:

\`\`\`sh
# 1. Build and verify daily history slices from archived records
npx sdn-ap-history build \\
  --records ./archive-dir \\
  --covariance keep \\
  --out ./history-store

npx sdn-ap-history verify --history ./history-store

# 2. Query slice coverage for a target window and object list
npx sdn-ap-history query \\
  --history ./history-store \\
  --objects 25544,43013 \\
  --start 2024-06-01T00:00:00Z \\
  --stop 2024-06-08T00:00:00Z \\
  --lookback-days 7

# 3. Propagate directly from the verified history store
npx sdn-ap-study \\
  --history ./history-store \\
  --lookback-days 7 \\
  --objects 25544,43013 \\
  --start 2024-06-01T00:00:00Z \\
  --horizon-hours 168 \\
  --step 600 \\
  --frame GCRF \\
  --selection LATEST_BEFORE \\
  --out ./study-output
\`\`\`

| Flag | Default | Meaning |
| --- | --- | --- |
| \`--records\` | — | File or directory of bare or size-prefixed \`$OMM\`, \`$OCM\`, \`$MOR\` records (repeatable or comma-separated). |
| \`--history\` | — | Verified daily history-slice store produced by \`sdn-ap-history build\` (repeatable). |
| \`--lookback-days\` | \`7\` | Prior UTC slice lookback before \`--start\` so \`LATEST_BEFORE\` and handover blending see earlier epochs. |
| \`--objects\` | all | Comma-separated \`NORAD_CAT_ID\`, \`OBJECT_ID\`, or \`ENTITY_ID\` filter. |
| \`--start\`, \`--stop\`, \`--horizon-hours\` | input span | Output UTC window; deterministic from archived epochs when omitted. |
| \`--step\`, \`--frame\` | \`600\`, \`TEME\` | Output grid interval (seconds) and frame (\`TEME\`, \`GCRF\`, \`EME2000\`, or \`ITRF\`). |
| \`--selection\`, \`--blend-window\`, \`--blend-shape\`, \`--max-sets-per-object\`, \`--cache-days\` | \`NEAREST\`, \`3600\`, \`SMOOTHSTEP\`, \`0\`, \`0\` | \`$PCF\` \`EPOCH_STORE\` parameters passed directly to \`load_epochs\`. |
| \`--lane\` | \`browser\` | \`browser\` (Node WebAssembly) or \`wasmedge\` (native WasmEdge 0.16.4 runner). |
| \`--out\` | (none) | Directory to write \`oem/*.oem\` and \`manifest.json\` (\`sdn-ap-study-manifest/v1\`). |

Repeated runs on the same archived records or daily history slices (and across \`browser\` and \`wasmedge\` lanes) produce byte-identical \`$OEM\` files, formal covariances and \`manifest.json\` digests (\`test/study.e2e.mjs\`, \`test/history-study.e2e.mjs\`).

## Provenance

- The gateway transport requires a verified \`$PNV\` entry for each lane and checks the embedded \`$PNM\` Ed25519
  signature independently. The default pins the catalog publisher peer and its public signing key.
  A different issuer requires an explicit \`publisher\`. Use the lowercase SHA-256 of the 32 raw public key bytes
  for \`signingKeySHA256\`. Only a peer whose ID embeds that Ed25519 key may omit the fingerprint.
- A generation contains one GP \`OMM.fbs\` stream and one combined XP and AP \`OCM.fbs\` stream. Both use the same
  UTC issue time. The signed \`FILE_ID\` is \`sdn-ap:<schema>.fbs:<13-digit-issue-time-ms>-sha256-<64-lowercase-hex>:part-<six-digits>\`.
  The digest covers the entire materialized stream across all parts, including every size prefix and alignment byte,
  excluding the transport's optional \`$DAV\`. For an unpartitioned publication the part suffix may be omitted.
- The newest advertised generation must fall inside the cache window. The reader rejects regressions against
  cached notices and conflicting streams for the same issue time. A missing or invalid replacement leaves
  the verified window available under the normal epoch expiry rules. The cache is trusted local storage.
  A cold reader cannot detect a gateway withholding every newer notice within the issue window.
- A caller-supplied \`transport\` is responsible for the same signature, issuer, generation and content checks.
  The element-sync module separately requires \`SIGNATURE_VERIFIED\` on all submitted entries.
- Trust model: the package trusts its modules by pinned SHA-256 alone. \`src/modules.mjs\` (and \`wasm/SHA256SUMS\`) pins
  each module file, and \`verified()\` refuses, in the browser, in Node and on WasmEdge, any file whose SHA-256 differs,
  before it is compiled. Each module file also carries an ML-DSA-65 signature trailer under the module SDK's public
  development key \`sdm-dev-test-pqc-2026\`; the package does not check that signature. The private half of that key is
  public until go-live, so the signature says nothing about who built a module, and the pinned hash already refuses any
  changed byte.
- The SDN-AP module's
  build provenance is \`wasm/sdn-ap.build-provenance.txt\`; its notice is \`wasm/sdn-ap.NOTICE\`, the module's NOTICE as
  the modules repository carries it (its paths are relative to that repository's root), with the license texts it
  names in \`wasm/LICENSES/\`.
- \`wasm/ffm.wasm\` is \`propagator/ffm/dist/isomorphic/module.wasm\` of the modules repository at the commit recorded in
  \`wasm/ffm.build-provenance.txt\` (with its sha256, its build and the sha256 of the manifest), and
  \`vendor/ffm/catalog-configuration.mjs\` is the module's request builder at the same commit, byte for byte.
- The modules were built on the SDS version in \`package.json\` (\`wasm/ffm.build-provenance.txt\` records FFM's); a different
  version moves \`$PCF\` and \`$PRW\` fields, so every module is re-bundled together, at the version it was built on.

## Verify

\`\`\`sh
npm run e2e                      # packs the tarball, installs it in a clean project, runs Node, seeding, provenance, WasmEdge, FFM
node test/signed-catalog.e2e.mjs # signed GP, XP and AP, replacement, rejected streams, relay and offline restart
node test/study.e2e.mjs          # sdn-ap-study CLI bit-reproducibility over archived $OMM, $OCM and $MOR records
node test/history-study.e2e.mjs  # sdn-ap-history slice store + sdn-ap-study --history bit-reproducibility
node test/browser.e2e.mjs        # headless Chromium: OPFS and IndexedDB caches, offline reload, FFM
\`\`\`

To take newer modules, \`SDN_AP_MODULES=<modules checkout> node tools/rebundle-modules.mjs <modules-commit>\` re-bundles SDN-AP
and FFM from that commit, and sdn-element-sync when the commit changed it, reading everything with \`git show\` (no checkout moves).
It refuses, naming every disagreement of every module, unless each passes the same checks: its dist is the one its provenance
describes; what it was built on agrees with itself and with the module SDK the package hosts with (not older than the one that built
it); the SDS version the package encodes with is the newest of its modules' and the same major as each, and for a module built on an
older SDS every standard it exchanges with the host (\`EXCHANGES\` in the tool, checked against what its host code imports) only adds
fields from that SDS to the package's (\`tools/sds-append-only.mjs\`, on the two schema trees); its manifest names the module the package expects, its thread model,
the surface and targets the package uses, and every method, port and type the package sends and reads (\`CALLS\` in
\`src/modules.mjs\`, which every send goes through); and a fixture fly runs (SDN-AP loads and propagates the stand-in catalog,
sdn-element-sync merges it, FFM flies the LEO and GEO fixtures under its own request builder). Only then does it rewrite the
\`wasm/*.wasm\` files, \`wasm/SHA256SUMS\`, the entries of \`src/modules.mjs\`, the \`wasm/*.build-provenance.txt\` files,
SDN-AP's \`wasm/sdn-ap.NOTICE\` with the license texts in \`wasm/LICENSES/\`, and \`vendor/ffm/catalog-configuration.mjs\`.
\`--dry-run\` stops after the checks.

\`SDN_AP_MODULES=<modules checkout>\` makes \`npm run e2e\` read the FFM dist and its request builder from git at the recorded
commit and compare them with the shipped files; FFM's run directly (the module's own request builder, the SDK host, no code of
this package between) is compared with \`propagateFfm()\` state by state either way. \`test/fixtures/ffm/make-fixtures.mjs\`
writes the fixtures (a DE440s excerpt, thirteen days of IERS Earth orientation, ten days of synthetic space weather, a LEO and a
GEO \`$OPM\`) from the modules repository; \`provenance.json\` there records their sources.
`;
}
