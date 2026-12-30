// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// Every loaded object at one instant, from short polynomials of SDN-AP's own states. A record may carry its object's
// polynomials for a start time (DERIVED_EPHEMERIS): those are used as they arrive. The others are built here, in short
// slices. The module checks, builds and evaluates; this file only moves bytes.
import * as flatbuffers from "flatbuffers";
import { OCM } from "spacedatastandards.org/lib/js/OCM/OCM.js";
import { meanElementSource } from "spacedatastandards.org/lib/js/OCM/meanElementSource.js";
import { sizePrefixed } from "./frames.mjs";

/// One status per object: "ready", "pending" (its polynomial for this time is not built: call prepare) or "refused".
export const POSITION_STATUS = Object.freeze({ ready: 0, pending: 1, refused: 2 });
const FRAMES = Object.freeze({ TEME: 0, ECEF: 3 });
// The module's answers: 1 no polynomial for this time; 2 not served from polynomials, 3 AP refuses somewhere in the window that
// holds this time, 4 no window meets the tolerance there: on 2 to 4 AP's own entry is asked and its answer stands (SPEC 19);
// others are a refusal.
const PENDING = 1, SLICE_MS = 8, AHEAD_LIMIT_S = 48 * 60;
const direct = (c) => c >= 2 && c <= 4;
/// The most threads SDN-AP's pool starts (its kMaxThreads).
export const POOL_THREADS = 16;
// Rows one refill builds: under 8 the module builds them on the calling thread alone; with a pool, about four rows a thread
// (the module's batch is at most 128), so a call holds the calling thread for a few rows' time.

const julian = (ms) => {
  if (!Number.isFinite(ms)) throw new Error("time must be milliseconds since 1970 (UTC)");
  const day = Math.floor(ms / 86_400_000);
  return [2440587.5 + day, (ms - day * 86_400_000) / 86_400_000];
};
const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));

/// moduleHash (hex): the SHA-256 of the module as it is instantiated, without its signature trailer. Polynomials name it.
/// pool: a function that starts SDN-AP's thread pool if it is not started and returns its threads (0: none).
export function createPositions(host, moduleHash, { pool = () => 0 } = {}) {
  const x = host.instance?.exports;
  if (typeof x?.sdnap_frames_at !== "function") return null;
  const digest = Uint8Array.from(moduleHash.match(/../g), (byte) => Number.parseInt(byte, 16));
  // The module's resident store reduces the theory for speed unless told otherwise, by up to tens of meters in low orbit.
  // A polynomial is built once and read many times, so it is always built from the full theory, the one propagate() runs.
  x.sdnap_set_full_precision(1);
  const scratch = x.sdnap_alloc(256);
  if (!scratch) throw new Error("SDN-AP positions: out of memory");
  let open = null, bound = false;
  const code = (rc, what) => { if (rc !== 0) throw new Error(`SDN-AP ${what}: code ${rc}`); };

  // The module keeps what it makes of each set it flies directly, up to 1.5 GiB of the 2 GiB it has. A window with several sets
  // an object fills that: objects are refused for want of memory, and so is the next window, whose load holds its sets twice
  // beside this store. The store's own bytes and count say how much to leave free.
  function limitFlown() {
    if (typeof x.sdnap_epochs_slot_budget !== "function") return;
    x.sdnap_epochs_stats(scratch, 8);
    const store = new Float64Array(host.memory.buffer, scratch, 8)[7];
    x.sdnap_epochs_slot_budget(Math.max(1, 1536 * 1024 * 1024 - 4 * store - 3072 * x.sdnap_epochs_count()), 0);
  }
  function release() {
    if (open?.planes) { x.sdnap_free(open.planes); x.sdnap_free(open.status); }
    open = null;
    limitFlown();
  }
  /// Call before the first catalog load, with the $PCF bytes every load sends (or null). Later loads keep it. Polynomials of
  /// the catalog in place stay until a load succeeds; call release() then.
  function bind(configuration) {
    if (bound) return;
    const length = configuration?.length ?? 0;
    const at = length ? x.sdnap_alloc(length) : 0;
    if (length && !at) throw new Error("SDN-AP positions: out of memory");
    new Uint8Array(host.memory.buffer, scratch, 32).set(digest);
    if (length) new Uint8Array(host.memory.buffer, at, length).set(configuration);
    const rc = x.sdnap_standard_rows_bind(scratch, at, length, 0);
    if (length) x.sdnap_free(at);
    code(rc, "standard rows");
    bound = true;
  }
  function opened() {
    if (open) return open;
    const count = x.sdnap_epochs_count();
    if (!count) throw new Error("no element sets yet: call sync() or start() first");
    // Twice the module's recommended budget, room for two cells an object (SPEC 19.6). Records issued together turn their
    // 48-minute windows together, so a look-ahead across that turn needs the next cell of every object at once. At the
    // recommended budget the slab filled: prepare() stopped with rows pending, and after the turn 25,840 of the 32,951
    // published AP objects waited for another prepare().
    const recommended = x.sdnap_frames_recommended_budget(0);
    code(x.sdnap_frames_open(recommended > 0 ? 2 * recommended : 0, 0), "frames");
    const noradIds = new Uint32Array(count);
    for (let i = 0; i < count; i += 1) {
      code(x.sdnap_epochs_series(i, scratch, 0, 0), "series");
      noradIds[i] = new Float64Array(host.memory.buffer, scratch, 1)[0];
    }
    const planes = x.sdnap_alloc(48 * count), status = x.sdnap_alloc(4 * count);
    if (!planes || !status) throw new Error("SDN-AP positions: out of memory");
    open = { count, noradIds, objects: null, planes, status };
    return open;
  }

  // The module says which object each input record went to (counted in the order the objects first appear); positions() has
  // them by catalog number, designator, theory and originator.
  function objects(flight) {
    const state = opened();
    if (state.objects) return state.objects;
    const total = x.sdnap_epochs_admission(0, 0), at = x.sdnap_alloc(4 * total);
    if (!at) throw new Error("SDN-AP positions: out of memory");
    x.sdnap_epochs_admission(at, total);
    const admitted = new Int32Array(host.memory.buffer, at, total).slice();
    x.sdnap_free(at);
    const found = [];
    let i = 0;
    for (const bytes of sizePrefixed(flight)) {
      const entity = admitted[i];
      i += 1;
      if (!(entity >= 0) || found[entity]) continue;
      const record = OCM.getRootAsOCM(new flatbuffers.ByteBuffer(bytes)), meta = record.METADATA(), theory = record.MEAN_ELEMENTS()?.MEAN_ELEMENT_THEORY() ?? -1;
      found[entity] = { noradId: meta?.NORAD_CAT_ID() ?? 0, objectId: meta?.INTERNATIONAL_DESIGNATOR() ?? "", name: meta?.OBJECT_NAME() ?? "", theory, originator: record.HEADER()?.ORIGINATOR() ?? "" };
    }
    const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
    const sorted = found.filter(Boolean).sort((a, b) => a.noradId - b.noradId || order(a.objectId, b.objectId) || a.theory - b.theory || order(a.originator, b.originator));
    if (i !== total || sorted.length !== state.count || sorted.some((o, k) => o.noradId !== state.noradIds[k])) throw new Error("SDN-AP positions: the loaded records do not match the module's objects");
    state.objects = sorted.map((o) => Object.freeze({ ...o, theory: meanElementSource[o.theory] ?? "UNSPECIFIED" }));
    return state.objects;
  }

  return {
    bind, release, objects,
    /// Builds the polynomials `time` needs (and `aheadSeconds` later, at most 48 minutes), yielding to other work between
    /// refills: every few milliseconds on one thread, every few rows' time with the pool. Resolves with { done, pending, built,
    /// threads } (threads: the pool's, 0 when the calling thread built them alone); pass a signal to stop early.
    async prepare({ time = Date.now(), aheadSeconds = 0, signal } = {}) {
      if (!(aheadSeconds >= 0 && aheadSeconds <= AHEAD_LIMIT_S)) throw new Error("aheadSeconds must be 0 to 2880");
      const at = julian(time), threads = pool(), rows = threads ? Math.min(128, 4 * (threads + 1)) : 4;
      let state = opened(), built = 0, stalled = false, pending = 0;
      do {
        const until = performance.now() + SLICE_MS;
        do {
          if (open !== state) state = opened(); // a sync replaced the catalog between two slices
          code(x.sdnap_frames_refill(at[0], at[1], aheadSeconds, rows, 0, 0, scratch), "refill");
          const r = new Int32Array(host.memory.buffer, scratch, 7);
          pending = r[0] + r[1]; built += r[2]; stalled = r[4] > 0;
        } while (pending && !stalled && performance.now() < until);
        if (pending && !stalled) await nextTask();
      } while (pending && !stalled && !signal?.aborted);
      return { done: pending === 0, pending, built, threads };
    },
    /// Every object at `time`: states is count doubles each of x, y, z, then vx, vy, vz (TEME: km and km/s; ECEF: m and m/s),
    /// NaN where status is not ready. SGP4 and SGP4-XP sets are propagated directly, and so is an SDN-AP object at a time no
    /// polynomial serves (a highly eccentric orbit near perigee or a switch between two sets, say).
    positions({ time = Date.now(), frame = "TEME" } = {}) {
      if (!(frame in FRAMES)) throw new Error(`unknown frame ${frame}; use TEME or ECEF`);
      const at = julian(time), { count, noradIds, planes, status } = opened();
      code(x.sdnap_frames_at(at[0], at[1], 0, count, FRAMES[frame], planes, status), "positions");
      const states = new Float64Array(host.memory.buffer, planes, 6 * count).slice();
      const codes = new Int32Array(host.memory.buffer, status, count).slice();
      for (let first = 0; first < count;) {
        if (!direct(codes[first])) { first += 1; continue; }
        let end = first + 1;
        while (end < count && direct(codes[end])) end += 1;
        const n = end - first;
        code(x.sdnap_epochs_at(at[0], at[1], first, n, FRAMES[frame], planes, status, 0), "propagation");
        const run = new Float64Array(host.memory.buffer, planes, 6 * n), runCodes = new Int32Array(host.memory.buffer, status, n);
        for (let i = 0; i < n; i += 1) {
          const good = runCodes[i] === 0;
          codes[first + i] = good ? 0 : -1;
          for (let c = 0; c < 6; c += 1) states[c * count + first + i] = good ? run[c * n + i] : NaN;
        }
        first = end;
      }
      const out = Uint8Array.from(codes, (c) => (c === 0 ? POSITION_STATUS.ready : c === PENDING ? POSITION_STATUS.pending : POSITION_STATUS.refused));
      return { time, frame, count, noradIds, states, status: out };
    },
  };
}
