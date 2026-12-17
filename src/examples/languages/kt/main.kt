// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// SDN-AP from Kotlin. Builds three $OCM element sets and a $PCF configuration,
// wraps them in a $PIV invoke request, runs the module's `propagate` method
// through the module ABI (plugin_alloc, plugin_invoke_stream, plugin_free) on
// WasmEdge through Java's Foreign Function and Memory API (java.lang.foreign),
// and decodes the $OEM ephemerides it returns.
//
//   java --enable-native-access=ALL-UNNAMED -cp <classpath> MainKt [module.wasm] [out-dir]
//
// Writes <out-dir>/kt.oem: every $OEM the module returned, in order, each as a
// size-prefixed FlatBuffer (a little-endian uint32 length, then the bytes).
//
// Kotlin uses the SDS Kotlin binding, on the FlatBuffers Java runtime. The binding sits in
// the unnamed package, and so does this file.
import com.google.flatbuffers.FlatBufferBuilder
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Files
import java.nio.file.Path
import java.security.MessageDigest
import java.util.Locale
import kotlin.math.sqrt

// SDN-AP 0.7.24, the loadable module (its signed file, the dist of the modules repository, is SHA-256 eed4445bc309f17154849e30389b2c73363ddcb65685e16fd8159d4542b5e2fc).
const val MODULE_SHA256 = "8d53d8b830cfd2a4f3f864ad7e065dc9e3adf070cf64785e4a048c3aed3e6259"

// 1. Inputs: three synthetic element sets and one configuration.
// mean motion (rev/day), e, i, RAAN, arg of perigee, mean anomaly (deg), then the theory's drag terms:
// SGP4XP BTERM and AGOM (m^2/kg); SGP4 BSTAR (1/earth radii) and MEAN_MOTION_DDOT (rev/day^3)
data class ElementSet(
    val norad: UInt, val name: String, val theory: Byte, val meanMotion: Double, val ecc: Double, val inc: Double,
    val raan: Double, val argp: Double, val meanAnomaly: Double, val drag: Double, val dragRate: Double,
)

val SETS = listOf(
    ElementSet(90001u, "SDN-AP EXAMPLE LEO", meanElementSource.SGP4XP, 15.2, 0.001, 51.6, 120.0, 90.0, 30.0, 0.01, 0.01),
    ElementSet(90002u, "SDN-AP EXAMPLE GEO", meanElementSource.SGP4XP, 1.0027, 0.0003, 0.05, 80.0, 10.0, 200.0, 0.001, 0.02),
    ElementSet(90003u, "SDN-AP EXAMPLE HEO", meanElementSource.SGP4, 2.006, 0.72, 63.4, 30.0, 270.0, 10.0, 0.00001, 0.0),
)
const val EPOCH = "2026-10-20T12:00:00.000000"

// One $OCM per set, its whole input: the mean elements with their theory written, the forces the theory flies
// (SGP4XP: Jacchia 1970 on the theory's own flux model, no density correction, no gravity terms, EGM-96, Brouwer mean
// motion; SGP4: WGS-72, BSTAR drag with no drag weather, Kozai mean motion), the NORAD number, TEME of date.
fun ocmBytes(s: ElementSet): ByteArray {
    val xp = s.theory == meanElementSource.SGP4XP
    val b = FlatBufferBuilder(1024)
    val epoch = b.createString(EPOCH)
    OCMMeanElements.startOCMMeanElements(b)
    OCMMeanElements.addMEANELEMENTTHEORY(b, s.theory)
    OCMMeanElements.addEPOCH(b, epoch)
    OCMMeanElements.addMEANMOTION(b, s.meanMotion)
    OCMMeanElements.addECCENTRICITY(b, s.ecc)
    OCMMeanElements.addINCLINATION(b, s.inc)
    OCMMeanElements.addRAOFASCNODE(b, s.raan)
    OCMMeanElements.addARGOFPERICENTER(b, s.argp)
    OCMMeanElements.addMEANANOMALY(b, s.meanAnomaly)
    if (xp) {
        OCMMeanElements.addBTERM(b, s.drag)
        OCMMeanElements.addAGOM(b, s.dragRate)
    } else {
        OCMMeanElements.addBSTAR(b, s.drag)
        OCMMeanElements.addMEANMOTIONDDOT(b, s.dragRate)
    }
    val meanElements = OCMMeanElements.endOCMMeanElements(b)
    val atmosphere = if (xp) ATM.createATM(b, AtmosphericModelFamily.JXX, 1970) else 0
    val gravity = b.createString(if (xp) "EGM-96" else "WGS-72")
    Perturbations.startPerturbations(b)
    if (xp) {
        Perturbations.addATMOSPHERICMODEL(b, atmosphere)
        Perturbations.addWEATHERSOURCE(b, pcfWeatherSource.THEORY_FLUX_MODEL)
        Perturbations.addDENSITYCORRECTION(b, pcfDensityCorrection.NONE)
        Perturbations.addMAXIMUMTESSERALDEGREE(b, 0u)
        Perturbations.addMAXIMUMZONALDEGREE(b, 0u)
    } else {
        Perturbations.addWEATHERSOURCE(b, pcfWeatherSource.NONE)
    }
    Perturbations.addGRAVITYMODEL(b, gravity)
    val perturbations = Perturbations.endPerturbations(b)
    val name = b.createString(s.name)
    Metadata.startMetadata(b)
    Metadata.addOBJECTNAME(b, name)
    Metadata.addNORADCATID(b, s.norad)
    val metadata = Metadata.endMetadata(b)
    val teme = CelestialFrameWrapper.createCelestialFrameWrapper(b, CelestialFrame.TEMEOFDATE)
    RFM.startRFM(b)
    RFM.addREFERENCEFRAMEType(b, RFMUnion.CelestialFrameWrapper)
    RFM.addREFERENCEFRAME(b, teme)
    val frame = RFM.endRFM(b)
    val averaging = b.createString(if (xp) "BROUWER" else "KOZAI")
    OCM.startOCM(b)
    OCM.addMETADATA(b, metadata)
    OCM.addPERTURBATIONS(b, perturbations)
    OCM.addTRAJREFFRAME(b, frame)
    OCM.addORBAVERAGING(b, averaging)
    OCM.addMEANELEMENTS(b, meanElements)
    OCM.finishOCMBuffer(b, OCM.endOCM(b))
    return b.sizedByteArray()
}

// THEORY UNSPECIFIED: each set runs under its own MEAN_ELEMENT_THEORY. One day from each
// epoch (the default span) at 600 s steps, in TEME. No FORCES: each record states its own.
fun pcfBytes(): ByteArray {
    val b = FlatBufferBuilder(256)
    val id = b.createString("sdn-ap-example")
    PCFOutput.startPCFOutput(b)
    PCFOutput.addFRAME(b, pcfOutputFrame.TEME)
    PCFOutput.addSTEPSECONDS(b, 600.0)
    val output = PCFOutput.endPCFOutput(b)
    PCF.startPCF(b)
    PCF.addCONFIGURATIONID(b, id)
    PCF.addTHEORY(b, pcfTheory.UNSPECIFIED)
    PCF.addOUTPUT(b, output)
    PCF.finishPCFBuffer(b, PCF.endPCF(b))
    return b.sizedByteArray()
}

// 2. The $PIV request: one TAB frame per input, the payloads in one arena, each on an
// 8-byte boundary (the arena itself is 8-aligned, so every payload is too).
class Frame(val port: String, val schema: String, val ident: String, val root: String, val payload: ByteArray)

const val ALIGN = 8

fun roundUp(n: Int) = (n + ALIGN - 1) / ALIGN * ALIGN

fun pivRequest(method: String, frames: List<Frame>): ByteArray {
    val b = FlatBufferBuilder(4096)
    val offsets = IntArray(frames.size)
    var size = 0
    frames.forEachIndexed { k, f ->
        offsets[k] = roundUp(size)
        size = offsets[k] + f.payload.size
    }
    val arena = ByteArray(roundUp(size))
    frames.forEachIndexed { k, f -> f.payload.copyInto(arena, offsets[k]) }
    b.startVector(1, arena.size, ALIGN)
    for (k in arena.indices.reversed()) b.addByte(arena[k])
    val arenaVector = b.endVector()
    val tabs = IntArray(frames.size) { k ->
        val f = frames[k]
        val port = b.createString(f.port)
        val schema = b.createString(f.schema)
        val ident = b.createString(f.ident)
        val root = b.createString(f.root)
        FlatBufferTypeRef.startFlatBufferTypeRef(b)
        FlatBufferTypeRef.addSCHEMANAME(b, schema)
        FlatBufferTypeRef.addFILEIDENTIFIER(b, ident)
        FlatBufferTypeRef.addROOTTYPE(b, root)
        FlatBufferTypeRef.addWIREFORMAT(b, payloadWireFormat.FLATBUFFER)
        val typeRef = FlatBufferTypeRef.endFlatBufferTypeRef(b)
        TAB.startTAB(b)
        TAB.addOFFSET(b, offsets[k].toUInt())
        TAB.addSIZE(b, f.payload.size.toUInt())
        TAB.addALIGNMENT(b, ALIGN.toUInt())
        TAB.addWIREFORMAT(b, payloadWireFormat.FLATBUFFER)
        TAB.addTYPEREF(b, typeRef)
        TAB.addPORTID(b, port)
        TAB.endTAB(b)
    }
    val inputs = PIVRequest.createInputsVector(b, tabs)
    val methodId = b.createString(method)
    PIVRequest.startPIVRequest(b)
    PIVRequest.addMETHODID(b, methodId)
    PIVRequest.addINPUTS(b, inputs)
    PIVRequest.addPAYLOADARENA(b, arenaVector)
    val request = PIVRequest.endPIVRequest(b)
    PIV.startPIV(b)
    PIV.addREQUEST(b, request)
    PIV.finishPIVBuffer(b, PIV.endPIV(b))
    return b.sizedByteArray()
}

fun hex(bytes: ByteArray) = bytes.joinToString("") { "%02x".format(it) }

fun main(args: Array<String>) {
    val wasmPath = Path.of(args.getOrElse(0) { "../module/sdn-ap.wasm" })
    val outDir = Path.of(args.getOrElse(1) { "../out" })
    val frames = SETS.map { Frame("ocm", "OCM.fbs", "\$OCM", "OCM", ocmBytes(it)) } +
        Frame("configuration", "PCF.fbs", "\$PCF", "PCF", pcfBytes())
    val request = pivRequest("propagate", frames)

    // 3. Load the pinned module and check its SHA-256.
    val wasm = Files.readAllBytes(wasmPath)
    val digest = hex(MessageDigest.getInstance("SHA-256").digest(wasm))
    check(digest == MODULE_SHA256) { "module sha256 $digest, expected $MODULE_SHA256" }

    // 4. The host (WasmEdge C API via java.lang.foreign) and 5. Invoke through the module ABI.
    val responseBytes: ByteArray
    val millis: Double
    WasmEdgeHost(wasm).use { host ->
        host.call("__wasm_call_ctors")
        val started = System.nanoTime()
        val req = host.call("plugin_alloc", request.size)
        host.write(req, request)
        val lenPtr = host.call("plugin_alloc", 4)
        host.writeI32(lenPtr, 0)
        val res = host.call("plugin_invoke_stream", req, request.size, lenPtr)
        val len = host.readI32(lenPtr)
        responseBytes = host.read(res, len)
        host.call("plugin_free", req, request.size)
        host.call("plugin_free", lenPtr, 4)
        host.call("plugin_free", res, len)
        millis = (System.nanoTime() - started) / 1e6
    }

    // 6. Decode the $PIV response and its $OEM outputs.
    val responseBuffer = ByteBuffer.wrap(responseBytes)
    check(PIV.PIVBufferHasIdentifier(responseBuffer)) { "the response is not a \$PIV record" }
    val response = checkNotNull(PIV.getRootAsPIV(responseBuffer).response) { "the module returned no \$PIV response" }
    check(response.status == pivStatus.OK) { "propagate status ${response.status}: ${response.errorCode} ${response.errorMessage}" }
    val arena = checkNotNull(response.payloadArenaAsByteBuffer)
    println("SDN-AP Kotlin example: module ${digest.take(12)}, runtime WasmEdge ${WasmEdgeHost.version()} (Kotlin ${KotlinVersion.CURRENT}, Java ${System.getProperty("java.version")})")
    val blob = ByteArrayOutputStream()
    for (k in 0 until response.outputsLength) {
        val tab = response.outputs(k)!!
        val payload = ByteArray(tab.size.toInt())
        arena.duplicate().position(arena.position() + tab.offset.toInt()).get(payload)
        blob.write(ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN).putInt(payload.size).array())
        blob.write(payload)
        val block = OEM.getRootAsOEM(ByteBuffer.wrap(payload)).ephemerisDataBlock(0)!!
        val n = block.ephemerisDataLinesLength
        val last = block.ephemerisDataLines(n - 1)!!
        val r = sqrt(last.x * last.x + last.y * last.y + last.z * last.z)
        println(String.format(Locale.ROOT, "  %s %d: %d states %s to %s, last |r| %.6f km", tab.portId, k, n, block.startTime, block.stopTime, r))
    }
    Files.createDirectories(outDir)
    val path = outDir.resolve("kt.oem")
    Files.write(path, blob.toByteArray())
    val blobDigest = hex(MessageDigest.getInstance("SHA-256").digest(blob.toByteArray()))
    println(String.format(Locale.ROOT, "  wrote %s: %d bytes, sha256 %s, propagate %.1f ms", path, blob.size(), blobDigest, millis))
}
