// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// FFM, the full force model (modules propagator/ffm, com.orbpro.ffm, shipped as wasm/ffm.wasm): the bundle's third
// propagator. Like the SGP4 path this moves bytes. A state ($OPM or $OEM), a $PCF and the environment (kernel, $EOP, $SPW)
// become FFM's $PRW execution request; FFM's samples become one $OEM. The integration, the frames and the time scales are the
// module's, and a request it refuses comes back by name. The request's defaults (FFM-1) are FFM's own catalog configuration,
// vendored beside the module it was published with (vendor/ffm, wasm/ffm.build-provenance.txt).
import * as flatbuffers from "flatbuffers";
import { CATT } from "spacedatastandards.org/lib/js/OEM/CAT.js";
import { CelestialFrame } from "spacedatastandards.org/lib/js/OEM/CelestialFrame.js";
import { CelestialFrameWrapperT } from "spacedatastandards.org/lib/js/OEM/CelestialFrameWrapper.js";
import { OEM, OEMT } from "spacedatastandards.org/lib/js/OEM/OEM.js";
import { ephemerisDataBlockT } from "spacedatastandards.org/lib/js/OEM/ephemerisDataBlock.js";
import { ephemerisDataLineT } from "spacedatastandards.org/lib/js/OEM/ephemerisDataLine.js";
import { RFMT } from "spacedatastandards.org/lib/js/OEM/RFM.js";
import { RFMUnion } from "spacedatastandards.org/lib/js/OEM/RFMUnion.js";
import { timingStandard } from "spacedatastandards.org/lib/js/OEM/timingStandard.js";
import { OPM } from "spacedatastandards.org/lib/js/OPM/OPM.js";
import { EOP } from "spacedatastandards.org/lib/js/EOP/EOP.js";
import { SPW } from "spacedatastandards.org/lib/js/SPW/SPW.js";
import { PCF, PCFT } from "spacedatastandards.org/lib/js/PCF/PCF.js";
import { PCFOutputT } from "spacedatastandards.org/lib/js/PCF/PCFOutput.js";
import { pcfOutputFrame } from "spacedatastandards.org/lib/js/PCF/pcfOutputFrame.js";
import { pcfTheory } from "spacedatastandards.org/lib/js/PCF/pcfTheory.js";
import * as catalog from "../vendor/ffm/catalog-configuration.mjs";
import { gridEpochs, gridOem, labelMs, sizePrefixed } from "./frames.mjs";
import { check, received, sameBytes, sendPort } from "./invoke.mjs";
import { CALLS, MODULES, sha256Hex } from "./modules.mjs";

const P = catalog.prw;
const table = (name, fields = {}) => Object.assign(new P[`${name}T`](), fields);
const MODULE = `${MODULES.ffm.id} ${MODULES.ffm.version}`;
const INVOKE = CALLS.ffm.invoke;

// The frames a state can name, and the axes of each. FFM decides which it flies; a name not here cannot be encoded.
const FRAMES = Object.freeze({
  GCRF: P.rfmAxisType.ICRF, ICRF: P.rfmAxisType.ICRF,
  EME2000: P.rfmAxisType.MEAN_EQUATOR_EQUINOX_J2000, J2000: P.rfmAxisType.MEAN_EQUATOR_EQUINOX_J2000,
  TEME: P.rfmAxisType.TRUE_EQUATOR_MEAN_EQUINOX_OF_DATE,
});
const axesOf = (frame) => FRAMES[frame];
const sameAxes = (a, b) => a === b || (axesOf(a) !== undefined && axesOf(a) === axesOf(b));
// What a $PCF carries that FFM has no use for; EPOCH_STORE and OUTPUT are the harness's and are read, not refused.
const UNUSED_TABLES = ["FIT"];
const SPACECRAFT = ["INITIAL_MASS_KG", "AREA_M2", "DRAG_COEFFICIENT", "REFLECTIVITY_COEFFICIENT"];
const DEFAULT_STEP_SECONDS = 600;

// FFM-1's tables, as the catalog builds them: the placeholders (an epoch and a state) are replaced per call.
const defaults = () => catalog.fullForceRequest({ epoch: "2000-01-01T12:00:00", state: [0, 0, 0, 0, 0, 0] });
const packed = (forces) => { const b = new flatbuffers.Builder(512); b.finish(forces.pack(b)); return b.asUint8Array(); };
/// FFM-1 is the force model of the catalog configuration; a spacecraft's mass, area and coefficients are its own and do
/// not change which force terms act. Any other force set is a custom force model, never labeled FFM (owner 2026-10-09).
function profileOf(forces) {
  const base = defaults().FORCES, same = Object.assign(new base.constructor(), forces);
  for (const k of SPACECRAFT) same[k] = base[k];
  return sameBytes(packed(same), packed(base)) ? "FFM-1" : "Custom force model";
}

/// A $PCF for FFM: THEORY FFM, FFM-1's INTEGRATOR and FORCES with `integrator` and `forces` (fields of PCFIntegratorSettings
/// and PCFForceModel, by their schema names) laid over them, and OUTPUT (`frame`: the state's own when "UNSPECIFIED"; the
/// default step of the grid; the most states one call may produce). Its PROFILE says FFM-1 only while the force model is.
export function buildFfmConfiguration({ forces = {}, integrator = {}, frame = "UNSPECIFIED", stepSeconds = DEFAULT_STEP_SECONDS, maxStates = 500000 } = {}) {
  if (!(frame in pcfOutputFrame)) throw new Error(`unknown frame ${frame}`);
  const base = defaults();
  const c = new PCFT();
  c.CONFIGURATION_ID = "sdn-ap-ffm";
  c.THEORY = pcfTheory.FFM;
  c.INTEGRATOR = Object.assign(base.INTEGRATOR, integrator);
  c.FORCES = Object.assign(base.FORCES, forces);
  c.PROFILE = profileOf(c.FORCES) === "FFM-1" ? "FFM-1" : "";
  c.OUTPUT = Object.assign(new PCFOutputT(), { FRAME: pcfOutputFrame[frame], STEP_SECONDS: stepSeconds, MAXIMUM_STATES: maxStates });
  const b = new flatbuffers.Builder(1024);
  PCF.finishPCFBuffer(b, c.pack(b));
  return b.asUint8Array();
}

/// What FFM reads from a $PCF. It refuses by name a table it has no use for, and any theory but FFM.
export function readFfmConfiguration(bytes) {
  const c = PCF.getRootAsPCF(new flatbuffers.ByteBuffer(bytes)).unpack();
  if (c.THEORY !== pcfTheory.FFM) throw new Error(`FFM configuration-refused THEORY ${pcfTheory[c.THEORY]}: propagateFfm takes THEORY FFM (buildFfmConfiguration)`);
  for (const key of UNUSED_TABLES) if (c[key]) throw new Error(`FFM configuration-refused ${key}`);
  if (c.EVENTS?.length) throw new Error("FFM configuration-refused EVENTS");
  const base = defaults();
  const output = c.OUTPUT ?? new PCFOutputT();
  return { forces: c.FORCES ?? base.FORCES, integrator: c.INTEGRATOR ?? base.INTEGRATOR, frame: pcfOutputFrame[output.FRAME], stepSeconds: output.STEP_SECONDS, maxStates: output.MAXIMUM_STATES };
}

const KM = 1000;
const frameName = (rfm) => rfm?.NAME || (rfm?.REFERENCE_FRAME_type === RFMUnion.CelestialFrameWrapper ? CelestialFrame[rfm.REFERENCE_FRAME.frame] : "");

/// The spacecraft of an $OPM, as PCFForceModel carries it: all five keywords or none. FFM's force model has one
/// cross-section area, so SOLAR_RAD_AREA must be DRAG_AREA.
function opmSpacecraft(o) {
  const keys = ["MASS", "DRAG_AREA", "DRAG_COEFF", "SOLAR_RAD_AREA", "SOLAR_RAD_COEFF"];
  const stated = keys.filter((k) => o[k] > 0), absent = keys.filter((k) => !(o[k] > 0));
  if (!stated.length) return null;
  if (absent.length) throw new Error(`OPM states ${stated.join(", ")} but not ${absent.join(", ")}: FFM takes the spacecraft whole`);
  if (o.SOLAR_RAD_AREA !== o.DRAG_AREA) throw new Error(`OPM SOLAR_RAD_AREA ${o.SOLAR_RAD_AREA} differs from DRAG_AREA ${o.DRAG_AREA}: FFM's force model has one cross-section area`);
  return { INITIAL_MASS_KG: o.MASS, AREA_M2: o.DRAG_AREA, DRAG_COEFFICIENT: o.DRAG_COEFF, REFLECTIVITY_COEFFICIENT: o.SOLAR_RAD_COEFF };
}

/// The state of an $OPM or an $OEM record (a bare FlatBuffer): the OPM's, or the first state of the OEM's first block. Position
/// and velocity in m and m/s, the epoch as written with the time system and frame it is written in, and the object.
export function readState(bytes) {
  const id = String.fromCharCode(...bytes.subarray(4, 8));
  if (id === "$OPM") {
    const o = OPM.getRootAsOPM(new flatbuffers.ByteBuffer(bytes)).unpack();
    return { epoch: o.EPOCH, scale: o.TIME_SYSTEM, frame: o.REF_FRAME, center: o.CENTER_NAME, source: "OPM",
      state: [o.X, o.Y, o.Z, o.X_DOT, o.Y_DOT, o.Z_DOT].map((v) => v * KM), spacecraft: opmSpacecraft(o), object: Object.assign(new CATT(), { OBJECT_NAME: o.OBJECT_NAME, OBJECT_ID: o.OBJECT_ID }) };
  }
  if (id === "$OEM") {
    const [block] = OEM.getRootAsOEM(new flatbuffers.ByteBuffer(bytes)).unpack().EPHEMERIS_DATA_BLOCK;
    const line = block?.EPHEMERIS_DATA_LINES?.[0];
    if (!line && !block?.EPHEMERIS_DATA?.length) throw new Error("OEM holds no state");
    const v = line ? [line.X, line.Y, line.Z, line.X_DOT, line.Y_DOT, line.Z_DOT] : block.EPHEMERIS_DATA.slice(0, 6);
    return { epoch: line ? line.EPOCH : block.START_TIME, scale: timingStandard[block.TIME_SYSTEM], frame: frameName(block.REFERENCE_FRAME), center: block.CENTER_NAME, source: "OEM",
      state: v.map((x) => x * KM), spacecraft: null, object: block.OBJECT ?? new CATT() };
  }
  throw new Error(`state: an $OPM or $OEM record, not ${JSON.stringify(id)}`);
}

/// The records of a size-prefixed stream, each read by `rootOf` (EOP.getRootAsEOP, SPW.getRootAsSPW).
function rows(rootOf, bytes, what) {
  const out = [...sizePrefixed(bytes)].map((record) => rootOf(new flatbuffers.ByteBuffer(record)).unpack());
  if (!out.length) throw new Error(`${what}: no records`);
  return out;
}

/// The environment records FFM's ports take: `kernel` an SPK (DAF) file as bytes, `earthOrientation` a size-prefixed $EOP
/// stream (daily rows covering the arc), `spaceWeather` a size-prefixed $SPW stream (daily rows covering the arc and the day
/// before). Each is optional here; FFM refuses by name what the force model needs and is not given.
export async function environmentPorts(environment = {}) {
  const known = ["kernel", "earthOrientation", "spaceWeather"];
  for (const key of Object.keys(environment)) if (!known.includes(key)) throw new Error(`unknown environment input ${key} (${known.join(", ")})`);
  const ports = [];
  const { kernel, earthOrientation, spaceWeather } = environment;
  if (kernel) {
    const descriptor = table("NCD", { FORMAT: P.ncdContainerFormat.SPK_DAF, SOURCE_BYTE_LENGTH: BigInt(kernel.length), SOURCE_SHA256: await sha256Hex(kernel) });
    ports.push(sendPort(INVOKE, "kernel", catalog.encode("NATIVE_INPUT", table("PRWNativeInput", { DESCRIPTOR: descriptor, CONTENT: kernel }))));
  }
  if (earthOrientation) ports.push(sendPort(INVOKE, "earth_orientation", catalog.encode("EARTH_ORIENTATION", table("PRWEarthOrientation", { ROWS: rows(EOP.getRootAsEOP, earthOrientation, "earthOrientation") }))));
  if (spaceWeather) ports.push(sendPort(INVOKE, "space_weather", catalog.encode("SPACE_WEATHER", table("PRWSpaceWeatherTable", { ROWS: rows(SPW.getRootAsSPW, spaceWeather, "spaceWeather") }))));
  return ports;
}

/// FFM's execution request for the state, sampled at `epochs` (ISO labels in `sampleScale`) under the configuration.
function executionRequest({ read, epochs, sampleScale, config }) {
  if (!(read.frame in FRAMES)) throw new Error(`state frame ${JSON.stringify(read.frame)}: not one FFM can be given (${Object.keys(FRAMES).join(", ")})`);
  const request = catalog.fullForceRequest({ epoch: read.epoch, state: read.state, target: epochs.at(-1), targetScale: sampleScale });
  request.INTEGRATOR = config.integrator;
  request.FORCES = Object.assign(new config.forces.constructor(), config.forces, read.spacecraft);
  request.INITIAL.STATE.EPOCH_TIME_SYSTEM = read.scale;
  request.INITIAL.STATE.COORDINATE_SYSTEM_NAME = read.frame;
  request.INITIAL.COORDINATE_SYSTEM = Object.assign(catalog.gcrf(), { NAME: read.frame, AXIS_TYPE: FRAMES[read.frame] });
  request.SAMPLE_EPOCHS = epochs.map((e) => catalog.instant(e, sampleScale));
  return catalog.encode("EXECUTION_REQUEST", request);
}

/// One $OEM block of the samples FFM returned (m and m/s, in the axes of the state it was given), in km and km/s, at the
/// grid's own labels.
function ephemeris({ response, epochs, stepSeconds, read, scale, label }) {
  const result = P.PRW.getSizePrefixedRootAsPRW(new flatbuffers.ByteBuffer(response)).unpack().EXECUTION_RESULT;
  if (result?.SAMPLES?.length !== epochs.length) throw new Error(`FFM returned ${result?.SAMPLES?.length ?? 0} of ${epochs.length} states`);
  const block = new ephemerisDataBlockT();
  block.COMMENT = `${label}; ${MODULE}; ${result.EPHEMERIS_SOURCE}`;
  block.OBJECT = read.object;
  block.CENTER_NAME = "EARTH";
  const wrapper = read.frame in CelestialFrame ? new CelestialFrameWrapperT(CelestialFrame[read.frame]) : null;
  block.REFERENCE_FRAME = new RFMT(wrapper ? RFMUnion.CelestialFrameWrapper : RFMUnion.NONE, wrapper, 0, read.frame);
  block.TIME_SYSTEM = timingStandard[scale];
  block.START_TIME = epochs[0];
  block.STOP_TIME = epochs.at(-1);
  block.STEP_SIZE = stepSeconds;
  block.EPHEMERIS_DATA_LINES = result.SAMPLES.map((s, i) => {
    if (s.STATE.VALID === false) throw new Error(`FFM state ${i} (${epochs[i]}) is invalid`);
    const { POSITION: p, VELOCITY: v } = s.STATE.STATE;
    return Object.assign(new ephemerisDataLineT(), { EPOCH: epochs[i], X: p.X / KM, Y: p.Y / KM, Z: p.Z / KM, X_DOT: v.X / KM, Y_DOT: v.Y / KM, Z_DOT: v.Z / KM });
  });
  const o = new OEMT();
  o.CCSDS_OEM_VERS = 3.0;
  o.ORIGINATOR = MODULE;
  o.EPHEMERIS_DATA_BLOCK = [block];
  const b = new flatbuffers.Builder(4096);
  OEM.finishOEMBuffer(b, o.pack(b));
  return b.asUint8Array();
}

/// FFM for a harness: `open()` gives the module host (opened on the first call and kept), `environment` the default
/// kernel, Earth orientation and space weather.
export function createFfm({ open, environment = {}, horizonHours = 24 }) {
  let host = null;
  const opened = () => (host ??= open().catch((error) => { host = null; throw error; }));
  return {
    /// Propagates `state` (an $OPM or $OEM record) to a grid and returns one $OEM. The grid is `grid` (an $OEM template
    /// with START_TIME, STOP_TIME and STEP_SIZE, as the SGP4 path takes) or, by default, the state's epoch to
    /// `horizonHours` after it every `stepSeconds` (the $PCF's OUTPUT.STEP_SECONDS), labeled in the state's time system;
    /// `startMs` moves the start. `configuration` is a $PCF (buildFfmConfiguration), `environment` replaces the harness's.
    async propagate({ state, configuration = buildFfmConfiguration(), environment: env = environment, startMs, horizonHours: hours = horizonHours, stepSeconds, grid }) {
      const read = readState(state);
      const config = readFfmConfiguration(configuration);
      if (read.center?.toUpperCase() !== "EARTH") throw new Error(`state ${read.source} CENTER_NAME ${JSON.stringify(read.center)}: FFM here flies Earth-centered states`);
      if (config.frame !== "UNSPECIFIED" && !sameAxes(config.frame, read.frame)) throw new Error(`OUTPUT.FRAME ${config.frame}: FFM returns states in the axes of the state it is given (${read.frame})`);
      const start = startMs ?? labelMs(read.epoch, `state ${read.source} EPOCH`);
      const template = grid ?? gridOem({ startMs: start, stopMs: start + hours * 3_600_000, stepSeconds: stepSeconds ?? config.stepSeconds, frame: read.frame, timeSystem: read.scale });
      const { epochs, stepSeconds: step, timeSystem, frame } = gridEpochs(template, { limit: config.maxStates });
      if (frame && !sameAxes(frame, read.frame)) throw new Error(`grid frame ${frame}: FFM returns states in the axes of the state it is given (${read.frame})`);
      const inputs = [sendPort(INVOKE, "request", executionRequest({ read, epochs, sampleScale: timeSystem, config })), ...(await environmentPorts(env))];
      const result = check(await (await opened()).invoke({ methodId: INVOKE.methodId, inputs }), "FFM invoke");
      return ephemeris({ response: received(result, INVOKE, "response")[0], epochs, stepSeconds: step, read, scale: timeSystem, label: profileOf(config.forces) });
    },
    async close() { if (host) { const h = await host.catch(() => null); host = null; await h?.destroy?.(); } },
  };
}
