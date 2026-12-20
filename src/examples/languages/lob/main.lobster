// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// SDN-AP from Lobster. Builds three $OCM element sets and a $PCF configuration with
// the Space Data Standards Lobster binding, wraps them in a $PIV invoke request,
// runs the module's `propagate` method through the module ABI (plugin_alloc,
// plugin_invoke_stream, plugin_free) on WasmEdge through the wasmedge.* builtins
// (bridge/wasmedge_builtins.cpp, Lobster's native C++ interface), and decodes the
// $OEM ephemerides it returns.
//
//   build/lobster-wasmedge --import <flatbuffers>/lobster main.lobster -- [module.wasm] [out-dir]
//
// Writes <out-dir>/lob.oem: every $OEM the module returned, in order, each as a
// size-prefixed FlatBuffer (a little-endian uint32 length, then the bytes).
import std
import flatbuffers
// The binding (SDS 1.276.0, its directory on the import path): each standard's file imports
// the standards it includes.
import OCM.main_generated
import PCF.main_generated
import TAB.main_generated
import PIV.main_generated
import OEM.main_generated

def fatal(message:string):
    print(message)
    assert false

// SDN-AP 0.7.27, the loadable module (its signed file, the dist of the modules repository, is SHA-256 86d672f44fc59ba4390896c8fca6ef5d003799974af492a984b11e982e7ae4c8).
let module_sha256 = "6fce59106facf4456ff62386184170526cac3ec0523765a69e2cd2db9777f321"
let args = command_line_arguments()
let wasm_path = if args.length > 0: args[0] else: "../module/sdn-ap.wasm"
let out_dir = if args.length > 1: args[1] else: "../out"

// 1. Inputs: three synthetic element sets and one configuration.
// mean motion (rev/day), e, i, RAAN, arg of perigee, mean anomaly (deg), then the theory's drag terms:
// SGP4XP BTERM and AGOM (m^2/kg); SGP4 BSTAR (1/earth radii) and MEAN_MOTION_DDOT (rev/day^3)
class element_set:
    norad:int
    name:string
    theory:meanElementSource
    mean_motion:float
    ecc:float
    inc:float
    raan:float
    argp:float
    mean_anomaly:float
    drag:float
    drag_rate:float

let sets = [
    element_set { 90001, "SDN-AP EXAMPLE LEO", meanElementSource_SGP4XP, 15.2, 0.001, 51.6, 120.0, 90.0, 30.0, 0.01, 0.01 },
    element_set { 90002, "SDN-AP EXAMPLE GEO", meanElementSource_SGP4XP, 1.0027, 0.0003, 0.05, 80.0, 10.0, 200.0, 0.001, 0.02 },
    element_set { 90003, "SDN-AP EXAMPLE HEO", meanElementSource_SGP4, 2.006, 0.72, 63.4, 30.0, 270.0, 10.0, 0.00001, 0.0 },
]
let epoch = "2026-10-20T12:00:00.000000"

// The FlatBuffers Lobster builder resets its largest alignment in StartObject, so a buffer
// whose 8-byte fields come before its last table can finish 4-aligned and fail a strict
// verifier. finish() restores it before the builder pads the buffer.
def finish(b:flatbuffers.builder, root:flatbuffers.offset, ident:string) -> string:
    b.minalign = max(b.minalign, 8)
    b.Finish(root, ident)
    return b.SizedCopy()

// One $OCM per set, its whole input: the mean elements with their theory written, the forces the theory flies
// (SGP4XP: Jacchia 1970 on the theory's own flux model, no density correction, no gravity terms, EGM-96, Brouwer mean
// motion; SGP4: WGS-72, BSTAR drag with no drag weather, Kozai mean motion), the NORAD number, TEME of date. The
// Lobster builder skips a value equal to its field's default: MEAN_ELEMENT_THEORY's is UNSPECIFIED, so SGP4XP and SGP4
// are both written; the other theory's drag terms, the gravity caps and the correction are 0, their defaults.
def ocm_bytes(s:element_set) -> string:
    let xp = s.theory == meanElementSource_SGP4XP
    let b = flatbuffers.builder {}
    let ep = b.CreateString(epoch)
    let mean_elements = OCMMeanElementsBuilder { b }
        .start()
        .add_MEAN_ELEMENT_THEORY(s.theory)
        .add_EPOCH(ep)
        .add_MEAN_MOTION(s.mean_motion)
        .add_ECCENTRICITY(s.ecc)
        .add_INCLINATION(s.inc)
        .add_RA_OF_ASC_NODE(s.raan)
        .add_ARG_OF_PERICENTER(s.argp)
        .add_MEAN_ANOMALY(s.mean_anomaly)
        .add_BSTAR(if xp: 0.0 else: s.drag)
        .add_MEAN_MOTION_DDOT(if xp: 0.0 else: s.drag_rate)
        .add_BTERM(if xp: s.drag else: 0.0)
        .add_AGOM(if xp: s.drag_rate else: 0.0)
        .end()
    let atmosphere = if xp: ATMBuilder { b }.start().add_MODEL(AtmosphericModelFamily_JXX).add_YEAR(1970).end() else: flatbuffers.offset { 0 }
    let gravity = b.CreateString(if xp: "EGM-96" else: "WGS-72")
    let perturbations = PerturbationsBuilder { b }
        .start()
        .add_ATMOSPHERIC_MODEL(atmosphere)
        .add_GRAVITY_MODEL(gravity)
        .add_MAXIMUM_TESSERAL_DEGREE(0)
        .add_MAXIMUM_ZONAL_DEGREE(0)
        .add_WEATHER_SOURCE(if xp: pcfWeatherSource_THEORY_FLUX_MODEL else: pcfWeatherSource_NONE)
        .add_DENSITY_CORRECTION(pcfDensityCorrection_NONE)
        .end()
    let name = b.CreateString(s.name)
    let metadata = MetadataBuilder { b }.start().add_OBJECT_NAME(name).add_NORAD_CAT_ID(s.norad).end()
    let teme = CelestialFrameWrapperBuilder { b }.start().add_frame(CelestialFrame_TEMEOFDATE).end()
    let trajectory_frame = RFMBuilder { b }.start().add_REFERENCE_FRAME_type(RFMUnion_CelestialFrameWrapper).add_REFERENCE_FRAME(teme).end()
    let averaging = b.CreateString(if xp: "BROUWER" else: "KOZAI")
    let ocm = OCMBuilder { b }
        .start()
        .add_METADATA(metadata)
        .add_PERTURBATIONS(perturbations)
        .add_TRAJ_REF_FRAME(trajectory_frame)
        .add_ORB_AVERAGING(averaging)
        .add_MEAN_ELEMENTS(mean_elements)
        .end()
    return finish(b, ocm, "$OCM")

// THEORY UNSPECIFIED: each set runs under its own MEAN_ELEMENT_THEORY. One day from each
// epoch (the default span) at 600 s steps, in TEME. No FORCES: each record states its own.
def pcf_bytes() -> string:
    let b = flatbuffers.builder {}
    let id = b.CreateString("sdn-ap-example")
    let output = PCFOutputBuilder { b }.start().add_FRAME(pcfOutputFrame_TEME).add_STEP_SECONDS(600.0).end()
    let pcf = PCFBuilder { b }.start().add_CONFIGURATION_ID(id).add_THEORY(pcfTheory_UNSPECIFIED).add_OUTPUT(output).end()
    return finish(b, pcf, "$PCF")

// 2. The $PIV request: one TAB frame per input, the payloads in one arena, each on an
// 8-byte boundary (the arena itself is 8-aligned, so every payload is too).
class frame:
    port:string
    schema:string
    ident:string
    root:string
    payload:string

let align = 8
def round_up(n:int) -> int: return (n + align - 1) / align * align

def piv_request(method:string, frames:[frame]) -> string:
    let b = flatbuffers.builder {}
    let offsets = []
    var arena = ""
    for(frames) f:
        arena += "\x00".repeat_string(round_up(arena.length) - arena.length)
        offsets.push(arena.length)
        arena += f.payload
    arena += "\x00".repeat_string(round_up(arena.length) - arena.length)
    b.StartVector(1, arena.length, align)
    for(arena.length) k: b.PrependUint8(arena[arena.length - 1 - k])
    let arena_vector = b.EndVector(arena.length)
    let tabs = map(frames) f, k:
        let port = b.CreateString(f.port)
        let schema = b.CreateString(f.schema)
        let ident = b.CreateString(f.ident)
        let root = b.CreateString(f.root)
        let type_ref = FlatBufferTypeRefBuilder { b }
            .start()
            .add_SCHEMA_NAME(schema)
            .add_FILE_IDENTIFIER(ident)
            .add_ROOT_TYPE(root)
            .add_WIRE_FORMAT(payloadWireFormat_FLATBUFFER)
            .end()
        TABBuilder { b }
            .start()
            .add_OFFSET(offsets[k])
            .add_SIZE(f.payload.length)
            .add_ALIGNMENT(align)
            .add_WIRE_FORMAT(payloadWireFormat_FLATBUFFER)
            .add_TYPE_REF(type_ref)
            .add_PORT_ID(port)
            .end()
    let inputs = PIVRequestCreateINPUTSVector(b, tabs)
    let method_id = b.CreateString(method)
    let request = PIVRequestBuilder { b }
        .start()
        .add_METHOD_ID(method_id)
        .add_INPUTS(inputs)
        .add_PAYLOAD_ARENA(arena_vector)
        .end()
    let piv = PIVBuilder { b }.start().add_REQUEST(request).end()
    return finish(b, piv, "$PIV")

let frames = map(sets) s: frame { "ocm", "OCM.fbs", "$OCM", "OCM", ocm_bytes(s) }
frames.push(frame { "configuration", "PCF.fbs", "$PCF", "PCF", pcf_bytes() })
let request = piv_request("propagate", frames)

// 3. Load the pinned module and check its SHA-256.
let wasm = read_file(wasm_path, false)
if not wasm:
    fatal("cannot read {wasm_path}")
let digest = wasmedge.sha256(wasm)
if digest != module_sha256:
    fatal("module sha256 {digest}, expected {module_sha256}")

// 4. Instantiate on WasmEdge: the bridge supplies the shared memory, the WASI calls and
// wasi.thread-spawn (refused: the module runs single-threaded).
let load_error = wasmedge.load(wasm)
if load_error.length:
    fatal(load_error)
wasmedge.call("__wasm_call_ctors", []) // constructors, without main: the direct invoke surface

// 5. Invoke through the module ABI.
def u32_le(n:int) -> string:
    let s, _ = "\x00\x00\x00\x00".write_int32_le(0, n)
    return s
let started = seconds_elapsed()
let req = wasmedge.call("plugin_alloc", [request.length])
wasmedge.write(req, request)
let len_ptr = wasmedge.call("plugin_alloc", [4])
wasmedge.write(len_ptr, u32_le(0))
let res = wasmedge.call("plugin_invoke_stream", [req, request.length, len_ptr])
let length = wasmedge.read(len_ptr, 4).read_uint32_le(0)
let response_bytes = wasmedge.read(res, length)
wasmedge.call("plugin_free", [req, request.length])
wasmedge.call("plugin_free", [len_ptr, 4])
wasmedge.call("plugin_free", [res, length])
let millis = (seconds_elapsed() - started) * 1000.0

// 6. Decode the $PIV response and its $OEM outputs.
let response = GetRootAsPIV(response_bytes).RESPONSE()
if not response:
    fatal("the module returned no $PIV response")
if response.STATUS() != pivStatus_OK:
    fatal("propagate {response.STATUS()}: {response.ERROR_CODE()} {response.ERROR_MESSAGE()}")
let arena_start = flatbuffers.field_vector(response.buf_, response.pos_, 14)
print("SDN-AP Lobster example: module {digest.substring(0, 12)}, runtime WasmEdge {wasmedge.version()} (C API through a Lobster builtin bridge)")
var blob = ""
for(response.OUTPUTS_length()) k:
    let tab = response.OUTPUTS(k)
    let payload = response_bytes.substring(arena_start + tab.OFFSET(), tab.SIZE())
    blob += u32_le(payload.length) + payload
    let block = GetRootAsOEM(payload).EPHEMERIS_DATA_BLOCK(0)
    let n = block.EPHEMERIS_DATA_LINES_length()
    let last = block.EPHEMERIS_DATA_LINES(n - 1)
    let r = sqrt(last.X() * last.X() + last.Y() * last.Y() + last.Z() * last.Z())
    print("  {tab.PORT_ID()} {k}: {n} states {block.START_TIME()} to {block.STOP_TIME()}, last |r| {r} km")
let path = "{out_dir}/lob.oem"
if not write_file(path, blob, false, true):
    fatal("cannot write {path}")
print("  wrote {path}: {blob.length} bytes, sha256 {wasmedge.sha256(blob)}, propagate {millis} ms")
