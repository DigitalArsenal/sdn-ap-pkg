# Copyright 2026 Edgesource Corporation
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
#
# SDN-AP from Python. Builds three $OCM element sets and a $PCF configuration
# with the Space Data Standards Python binding, wraps them in a $PIV invoke
# request, runs the module's `propagate` method through the module ABI
# (plugin_alloc, plugin_invoke_stream, plugin_free) on wasmtime, and decodes the
# $OEM ephemerides it returns.
#
#   python main.py [module.wasm] [out-dir]
#
# Writes <out-dir>/py.oem: every $OEM the module returned, in order, each as a
# size-prefixed FlatBuffer (a little-endian uint32 length, then the bytes).
import ctypes
from importlib.metadata import version
import hashlib
import math
import os
import struct
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
for standard in ("OEM", "PIV", "PCF", "OCM"):  # the SDS binding, one directory per standard
    sys.path.insert(0, os.path.join(HERE, "sds", standard))

import flatbuffers  # noqa: E402
import wasmtime  # noqa: E402
import OCM  # noqa: E402
import OCMMeanElements  # noqa: E402
from meanElementSource import meanElementSource  # noqa: E402
import Perturbations  # noqa: E402
import ATM  # noqa: E402
from AtmosphericModelFamily import AtmosphericModelFamily  # noqa: E402
from pcfWeatherSource import pcfWeatherSource  # noqa: E402
from pcfDensityCorrection import pcfDensityCorrection  # noqa: E402
import Metadata  # noqa: E402
import RFM  # noqa: E402
from RFMUnion import RFMUnion  # noqa: E402
import CelestialFrameWrapper  # noqa: E402
from CelestialFrame import CelestialFrame  # noqa: E402
import PCF  # noqa: E402
import PCFOutput  # noqa: E402
from pcfOutputFrame import pcfOutputFrame  # noqa: E402
from pcfTheory import pcfTheory  # noqa: E402
import PIV  # noqa: E402
import PIVRequest  # noqa: E402
import TAB  # noqa: E402
import FlatBufferTypeRef  # noqa: E402
from payloadWireFormat import payloadWireFormat  # noqa: E402
from pivStatus import pivStatus  # noqa: E402
import OEM  # noqa: E402

WASM_PATH = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "..", "module", "sdn-ap.wasm")
OUT_DIR = sys.argv[2] if len(sys.argv) > 2 else os.path.join(HERE, "..", "out")
# SDN-AP 0.7.24, the loadable module (its signed file, the dist of the modules repository, is SHA-256 eed4445bc309f17154849e30389b2c73363ddcb65685e16fd8159d4542b5e2fc).
MODULE_SHA256 = "8d53d8b830cfd2a4f3f864ad7e065dc9e3adf070cf64785e4a048c3aed3e6259"

# 1. Inputs: three synthetic element sets and one configuration.
# NORAD id, name, theory, mean motion (rev/day), e, i, RAAN, arg of perigee, mean anomaly (deg), then the theory's
# drag terms: SGP4XP BTERM and AGOM (m^2/kg); SGP4 BSTAR (1/earth radii) and MEAN_MOTION_DDOT (rev/day^3)
SETS = [
    (90001, "SDN-AP EXAMPLE LEO", meanElementSource.SGP4XP, 15.2, 0.001, 51.6, 120.0, 90.0, 30.0, 0.01, 0.01),
    (90002, "SDN-AP EXAMPLE GEO", meanElementSource.SGP4XP, 1.0027, 0.0003, 0.05, 80.0, 10.0, 200.0, 0.001, 0.02),
    (90003, "SDN-AP EXAMPLE HEO", meanElementSource.SGP4, 2.006, 0.72, 63.4, 30.0, 270.0, 10.0, 0.00001, 0.0),
]
EPOCH = "2026-10-20T12:00:00.000000"


# One $OCM per set, its whole input: the mean elements with their theory written, the forces the theory flies
# (SGP4XP: Jacchia 1970 on the theory's own flux model, no density correction, no gravity terms, EGM-96, Brouwer mean
# motion; SGP4: WGS-72, BSTAR drag with no drag weather, Kozai mean motion), the NORAD number, TEME of date.
def ocm_bytes(s):
    norad, name, theory, n, e, i, raan, argp, ma, drag, drag_rate = s
    xp = theory == meanElementSource.SGP4XP
    b = flatbuffers.Builder(1024)
    epoch = b.CreateString(EPOCH)
    OCMMeanElements.OCMMeanElementsStart(b)
    OCMMeanElements.OCMMeanElementsAddMEAN_ELEMENT_THEORY(b, theory)
    OCMMeanElements.OCMMeanElementsAddEPOCH(b, epoch)
    OCMMeanElements.OCMMeanElementsAddMEAN_MOTION(b, n)
    OCMMeanElements.OCMMeanElementsAddECCENTRICITY(b, e)
    OCMMeanElements.OCMMeanElementsAddINCLINATION(b, i)
    OCMMeanElements.OCMMeanElementsAddRA_OF_ASC_NODE(b, raan)
    OCMMeanElements.OCMMeanElementsAddARG_OF_PERICENTER(b, argp)
    OCMMeanElements.OCMMeanElementsAddMEAN_ANOMALY(b, ma)
    if xp:
        OCMMeanElements.OCMMeanElementsAddBTERM(b, drag)
        OCMMeanElements.OCMMeanElementsAddAGOM(b, drag_rate)
    else:
        OCMMeanElements.OCMMeanElementsAddBSTAR(b, drag)
        OCMMeanElements.OCMMeanElementsAddMEAN_MOTION_DDOT(b, drag_rate)
    mean_elements = OCMMeanElements.OCMMeanElementsEnd(b)
    if xp:
        ATM.ATMStart(b)
        ATM.ATMAddMODEL(b, AtmosphericModelFamily.JXX)
        ATM.ATMAddYEAR(b, 1970)
        atmosphere = ATM.ATMEnd(b)
    gravity = b.CreateString("EGM-96" if xp else "WGS-72")
    Perturbations.PerturbationsStart(b)
    if xp:
        Perturbations.PerturbationsAddATMOSPHERIC_MODEL(b, atmosphere)
        Perturbations.PerturbationsAddWEATHER_SOURCE(b, pcfWeatherSource.THEORY_FLUX_MODEL)
        Perturbations.PerturbationsAddDENSITY_CORRECTION(b, pcfDensityCorrection.NONE)
        Perturbations.PerturbationsAddMAXIMUM_TESSERAL_DEGREE(b, 0)
        Perturbations.PerturbationsAddMAXIMUM_ZONAL_DEGREE(b, 0)
    else:
        Perturbations.PerturbationsAddWEATHER_SOURCE(b, pcfWeatherSource.NONE)
    Perturbations.PerturbationsAddGRAVITY_MODEL(b, gravity)
    perturbations = Perturbations.PerturbationsEnd(b)
    object_name = b.CreateString(name)
    Metadata.MetadataStart(b)
    Metadata.MetadataAddOBJECT_NAME(b, object_name)
    Metadata.MetadataAddNORAD_CAT_ID(b, norad)
    metadata = Metadata.MetadataEnd(b)
    CelestialFrameWrapper.CelestialFrameWrapperStart(b)
    CelestialFrameWrapper.CelestialFrameWrapperAddframe(b, CelestialFrame.TEMEOFDATE)
    teme = CelestialFrameWrapper.CelestialFrameWrapperEnd(b)
    RFM.RFMStart(b)
    RFM.RFMAddREFERENCE_FRAME_type(b, RFMUnion.CelestialFrameWrapper)
    RFM.RFMAddREFERENCE_FRAME(b, teme)
    frame = RFM.RFMEnd(b)
    averaging = b.CreateString("BROUWER" if xp else "KOZAI")
    OCM.OCMStart(b)
    OCM.OCMAddMETADATA(b, metadata)
    OCM.OCMAddPERTURBATIONS(b, perturbations)
    OCM.OCMAddTRAJ_REF_FRAME(b, frame)
    OCM.OCMAddORB_AVERAGING(b, averaging)
    OCM.OCMAddMEAN_ELEMENTS(b, mean_elements)
    b.Finish(OCM.OCMEnd(b), file_identifier=b"$OCM")
    return bytes(b.Output())


# THEORY UNSPECIFIED: each set runs under its own MEAN_ELEMENT_THEORY. One day from each
# epoch (the default span) at 600 s steps, in TEME. No FORCES: each record states its own.
def pcf_bytes():
    b = flatbuffers.Builder(256)
    config_id = b.CreateString("sdn-ap-example")
    PCFOutput.PCFOutputStart(b)
    PCFOutput.PCFOutputAddFRAME(b, pcfOutputFrame.TEME)
    PCFOutput.PCFOutputAddSTEP_SECONDS(b, 600.0)
    output = PCFOutput.PCFOutputEnd(b)
    PCF.PCFStart(b)
    PCF.PCFAddCONFIGURATION_ID(b, config_id)
    PCF.PCFAddTHEORY(b, pcfTheory.UNSPECIFIED)
    PCF.PCFAddOUTPUT(b, output)
    b.Finish(PCF.PCFEnd(b), file_identifier=b"$PCF")
    return bytes(b.Output())


# 2. The $PIV request: one TAB frame per input, the payloads in one arena, each on an
# 8-byte boundary (the arena itself is 8-aligned, so every payload is too).
ALIGN = 8


def piv_request(method, frames):
    b = flatbuffers.Builder(4096)
    offsets, size = [], 0
    for f in frames:
        offset = -(-size // ALIGN) * ALIGN
        offsets.append(offset)
        size = offset + len(f[4])
    arena = bytearray(-(-size // ALIGN) * ALIGN)
    for offset, f in zip(offsets, frames):
        arena[offset:offset + len(f[4])] = f[4]
    b.StartVector(1, len(arena), ALIGN)
    b.head = b.head - len(arena)
    b.Bytes[b.head:b.head + len(arena)] = arena
    arena_vector = b.EndVector()
    tabs = []
    for offset, (port, schema, ident, root, payload) in zip(offsets, frames):
        port_s, schema_s, ident_s, root_s = (b.CreateString(v) for v in (port, schema, ident, root))
        FlatBufferTypeRef.FlatBufferTypeRefStart(b)
        FlatBufferTypeRef.FlatBufferTypeRefAddSCHEMA_NAME(b, schema_s)
        FlatBufferTypeRef.FlatBufferTypeRefAddFILE_IDENTIFIER(b, ident_s)
        FlatBufferTypeRef.FlatBufferTypeRefAddROOT_TYPE(b, root_s)
        FlatBufferTypeRef.FlatBufferTypeRefAddWIRE_FORMAT(b, payloadWireFormat.FLATBUFFER)
        type_ref = FlatBufferTypeRef.FlatBufferTypeRefEnd(b)
        TAB.TABStart(b)
        TAB.TABAddOFFSET(b, offset)
        TAB.TABAddSIZE(b, len(payload))
        TAB.TABAddALIGNMENT(b, ALIGN)
        TAB.TABAddWIRE_FORMAT(b, payloadWireFormat.FLATBUFFER)
        TAB.TABAddTYPE_REF(b, type_ref)
        TAB.TABAddPORT_ID(b, port_s)
        tabs.append(TAB.TABEnd(b))
    PIVRequest.PIVRequestStartINPUTSVector(b, len(tabs))
    for t in reversed(tabs):
        b.PrependUOffsetTRelative(t)
    inputs = b.EndVector()
    method_id = b.CreateString(method)
    PIVRequest.PIVRequestStart(b)
    PIVRequest.PIVRequestAddMETHOD_ID(b, method_id)
    PIVRequest.PIVRequestAddINPUTS(b, inputs)
    PIVRequest.PIVRequestAddPAYLOAD_ARENA(b, arena_vector)
    request = PIVRequest.PIVRequestEnd(b)
    PIV.PIVStart(b)
    PIV.PIVAddREQUEST(b, request)
    b.Finish(PIV.PIVEnd(b), file_identifier=b"$PIV")
    return bytes(b.Output())


frames = [("ocm", "OCM.fbs", "$OCM", "OCM", ocm_bytes(s)) for s in SETS]
frames.append(("configuration", "PCF.fbs", "$PCF", "PCF", pcf_bytes()))
request = piv_request("propagate", frames)

# 3. Load the pinned module and check its SHA-256.
with open(WASM_PATH, "rb") as handle:
    wasm = handle.read()
digest = hashlib.sha256(wasm).hexdigest()
if digest != MODULE_SHA256:
    sys.exit(f"module sha256 {digest}, expected {MODULE_SHA256}")

# 4. The host: a shared memory, nine WASI preview1 calls and wasi.thread-spawn. The
# propagate path calls none of the WASI functions; fd_write forwards diagnostics to
# stderr, the rest report EBADF. thread-spawn refuses: the module runs single-threaded.
config = wasmtime.Config()
config.wasm_threads = True
config.shared_memory = True
engine = wasmtime.Engine(config)
store = wasmtime.Store(engine)


class SharedMemory(wasmtime.SharedMemory):
    """wasmtime-py 50.0.1's SharedMemory._as_extern passes a pointer to the handle where the
    union takes the handle; this hands the linker the handle itself."""

    def _as_extern(self):
        from wasmtime import _ffi as ffi
        union = ffi.wasmtime_extern_union(sharedmemory=self.ptr())
        return ffi.wasmtime_extern_t(ffi.WASMTIME_EXTERN_SHAREDMEMORY, union)


memory = SharedMemory(engine, wasmtime.MemoryType(wasmtime.Limits(32, 32768), shared=True))


def mem_base():
    return ctypes.addressof(memory.data_ptr().contents)


def read(ptr, length):
    return ctypes.string_at(mem_base() + ptr, length)


def write(ptr, data):
    ctypes.memmove(mem_base() + ptr, data, len(data))


def u32(ptr):
    return struct.unpack("<I", read(ptr, 4))[0]


EBADF = 8
i32 = wasmtime.ValType.i32()
i64 = wasmtime.ValType.i64()


def fd_write(fd, iovs, count, written):
    total = 0
    for k in range(count):
        ptr, length = struct.unpack("<II", read(iovs + 8 * k, 8))
        sys.stderr.buffer.write(read(ptr, length))
        total += length
    write(written, struct.pack("<I", total))
    return 0


def proc_exit(code):
    raise RuntimeError(f"module exited with {code}")


def args_sizes_get(argc, size):
    write(argc, struct.pack("<I", 0))
    write(size, struct.pack("<I", 0))
    return 0


linker = wasmtime.Linker(engine)
linker.define(store, "env", "memory", memory)
host = {
    "args_get": ([i32, i32], [i32], lambda a, b: 0),
    "args_sizes_get": ([i32, i32], [i32], args_sizes_get),
    "fd_close": ([i32], [i32], lambda fd: EBADF),
    "fd_fdstat_get": ([i32, i32], [i32], lambda fd, p: EBADF),
    "fd_read": ([i32, i32, i32, i32], [i32], lambda fd, a, b, c: EBADF),
    "fd_seek": ([i32, i64, i32, i32], [i32], lambda fd, o, w, p: EBADF),
    "fd_write": ([i32, i32, i32, i32], [i32], fd_write),
    "proc_exit": ([i32], [], proc_exit),
    "sched_yield": ([], [i32], lambda: 0),
}
for name, (params, results, fn) in host.items():
    linker.define_func("wasi_snapshot_preview1", name, wasmtime.FuncType(params, results), fn)
linker.define_func("wasi", "thread-spawn", wasmtime.FuncType([i32], [i32]), lambda arg: -1)
instance = linker.instantiate(store, wasmtime.Module(engine, wasm))
x = instance.exports(store)
x["__wasm_call_ctors"](store)  # constructors, without main: the direct invoke surface


# 5. Invoke through the module ABI.
def invoke(request_bytes):
    req = x["plugin_alloc"](store, len(request_bytes))
    write(req, request_bytes)
    len_ptr = x["plugin_alloc"](store, 4)
    write(len_ptr, struct.pack("<I", 0))
    res = x["plugin_invoke_stream"](store, req, len(request_bytes), len_ptr)
    length = u32(len_ptr)
    response = read(res, length)
    x["plugin_free"](store, req, len(request_bytes))
    x["plugin_free"](store, len_ptr, 4)
    x["plugin_free"](store, res, length)
    return response


started = time.perf_counter()
response_bytes = invoke(request)
millis = (time.perf_counter() - started) * 1000.0

# 6. Decode the $PIV response and its $OEM outputs.
response = PIV.PIV.GetRootAs(response_bytes, 0).RESPONSE()
if response.STATUS() != pivStatus.OK:
    sys.exit(f"propagate status {response.STATUS()}: {response.ERROR_CODE()} {response.ERROR_MESSAGE()}")
arena = bytes(response.PAYLOAD_ARENA(j) for j in range(response.PAYLOAD_ARENALength()))
print(f"SDN-AP Python example: module {digest[:12]}, runtime wasmtime-py {version('wasmtime')} (Python {sys.version.split()[0]})")
outputs = []
for k in range(response.OUTPUTSLength()):
    tab = response.OUTPUTS(k)
    payload = arena[tab.OFFSET():tab.OFFSET() + tab.SIZE()]
    outputs.append(payload)
    block = OEM.OEM.GetRootAs(payload, 0).EPHEMERIS_DATA_BLOCK(0)
    n = block.EPHEMERIS_DATA_LINESLength()
    last = block.EPHEMERIS_DATA_LINES(n - 1)
    r = math.sqrt(last.X() ** 2 + last.Y() ** 2 + last.Z() ** 2)
    print(f"  {tab.PORT_ID().decode()} {k}: {n} states {block.START_TIME().decode()} to {block.STOP_TIME().decode()}, last |r| {r:.6f} km")
os.makedirs(OUT_DIR, exist_ok=True)
blob = b"".join(struct.pack("<I", len(p)) + p for p in outputs)
path = os.path.join(OUT_DIR, "py.oem")
with open(path, "wb") as handle:
    handle.write(blob)
print(f"  wrote {path}: {len(blob)} bytes, sha256 {hashlib.sha256(blob).hexdigest()}, propagate {millis:.1f} ms")
