// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// SDN-AP from Java. Builds three $OCM element sets and a $PCF configuration with
// the Space Data Standards Java binding, wraps them in a $PIV invoke request,
// runs the module's `propagate` method through the module ABI (plugin_alloc,
// plugin_invoke_stream, plugin_free) on WasmEdge through Java's Foreign Function
// and Memory API (java.lang.foreign), and decodes the $OEM ephemerides it returns.
//
//   java --enable-native-access=ALL-UNNAMED -cp <classpath> Main [module.wasm] [out-dir]
//
// Writes <out-dir>/java.oem: every $OEM the module returned, in order, each as a
// size-prefixed FlatBuffer (a little-endian uint32 length, then the bytes).
//
// The SDS Java binding declares no package, so this class sits in the unnamed package too.
import com.google.flatbuffers.FlatBufferBuilder;
import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;

public final class Main {
  // SDN-AP 0.7.25, the loadable module (its signed file, the dist of the modules repository, is SHA-256 d13cc91369610f1fc75a08e33fe4008ca81359faed65009ebd674612f15271b9).
  static final String MODULE_SHA256 = "0e12afe4130d4d165c6f52deef481f91e23ba94dab0cae45d8c3662010fba2fb";

  // 1. Inputs: three synthetic element sets and one configuration.
  record ElementSet(long norad, String name, byte theory, double meanMotion, double ecc, double inc,
      double raan, double argp, double meanAnomaly, double drag, double dragRate) {}
  // mean motion (rev/day), e, i, RAAN, arg of perigee, mean anomaly (deg), then the theory's drag terms:
  // SGP4XP BTERM and AGOM (m^2/kg); SGP4 BSTAR (1/earth radii) and MEAN_MOTION_DDOT (rev/day^3)
  static final ElementSet[] SETS = {
    new ElementSet(90001, "SDN-AP EXAMPLE LEO", meanElementSource.SGP4XP, 15.2, 0.001, 51.6, 120.0, 90.0, 30.0, 0.01, 0.01),
    new ElementSet(90002, "SDN-AP EXAMPLE GEO", meanElementSource.SGP4XP, 1.0027, 0.0003, 0.05, 80.0, 10.0, 200.0, 0.001, 0.02),
    new ElementSet(90003, "SDN-AP EXAMPLE HEO", meanElementSource.SGP4, 2.006, 0.72, 63.4, 30.0, 270.0, 10.0, 0.00001, 0.0),
  };
  static final String EPOCH = "2026-10-20T12:00:00.000000";

  // One $OCM per set, its whole input: the mean elements with their theory written, the forces the theory flies
  // (SGP4XP: Jacchia 1970 on the theory's own flux model, no density correction, no gravity terms, EGM-96, Brouwer
  // mean motion; SGP4: WGS-72, BSTAR drag with no drag weather, Kozai mean motion), the NORAD number, TEME of date.
  static byte[] ocmBytes(ElementSet s) {
    boolean xp = s.theory() == meanElementSource.SGP4XP;
    FlatBufferBuilder b = new FlatBufferBuilder(1024);
    int epoch = b.createString(EPOCH);
    OCMMeanElements.startOCMMeanElements(b);
    OCMMeanElements.addMeanElementTheory(b, s.theory());
    OCMMeanElements.addEpoch(b, epoch);
    OCMMeanElements.addMeanMotion(b, s.meanMotion());
    OCMMeanElements.addEccentricity(b, s.ecc());
    OCMMeanElements.addInclination(b, s.inc());
    OCMMeanElements.addRaOfAscNode(b, s.raan());
    OCMMeanElements.addArgOfPericenter(b, s.argp());
    OCMMeanElements.addMeanAnomaly(b, s.meanAnomaly());
    if (xp) {
      OCMMeanElements.addBterm(b, s.drag());
      OCMMeanElements.addAgom(b, s.dragRate());
    } else {
      OCMMeanElements.addBstar(b, s.drag());
      OCMMeanElements.addMeanMotionDdot(b, s.dragRate());
    }
    int meanElements = OCMMeanElements.endOCMMeanElements(b);
    int atmosphere = xp ? ATM.createATM(b, AtmosphericModelFamily.JXX, 1970) : 0;
    int gravity = b.createString(xp ? "EGM-96" : "WGS-72");
    Perturbations.startPerturbations(b);
    if (xp) {
      Perturbations.addAtmosphericModel(b, atmosphere);
      Perturbations.addWeatherSource(b, pcfWeatherSource.THEORY_FLUX_MODEL);
      Perturbations.addDensityCorrection(b, pcfDensityCorrection.NONE);
      Perturbations.addMaximumTesseralDegree(b, 0);
      Perturbations.addMaximumZonalDegree(b, 0);
    } else {
      Perturbations.addWeatherSource(b, pcfWeatherSource.NONE);
    }
    Perturbations.addGravityModel(b, gravity);
    int perturbations = Perturbations.endPerturbations(b);
    int name = b.createString(s.name());
    Metadata.startMetadata(b);
    Metadata.addObjectName(b, name);
    Metadata.addNoradCatId(b, s.norad());
    int metadata = Metadata.endMetadata(b);
    int teme = CelestialFrameWrapper.createCelestialFrameWrapper(b, CelestialFrame.TEMEOFDATE);
    RFM.startRFM(b);
    RFM.addReferenceFrameType(b, RFMUnion.CelestialFrameWrapper);
    RFM.addReferenceFrame(b, teme);
    int frame = RFM.endRFM(b);
    int averaging = b.createString(xp ? "BROUWER" : "KOZAI");
    OCM.startOCM(b);
    OCM.addMetadata(b, metadata);
    OCM.addPerturbations(b, perturbations);
    OCM.addTrajRefFrame(b, frame);
    OCM.addOrbAveraging(b, averaging);
    OCM.addMeanElements(b, meanElements);
    OCM.finishOCMBuffer(b, OCM.endOCM(b));
    return b.sizedByteArray();
  }

  // THEORY UNSPECIFIED: each set runs under its own MEAN_ELEMENT_THEORY. One day from each
  // epoch (the default span) at 600 s steps, in TEME. No FORCES: each record states its own.
  static byte[] pcfBytes() {
    FlatBufferBuilder b = new FlatBufferBuilder(256);
    int id = b.createString("sdn-ap-example");
    PCFOutput.startPCFOutput(b);
    PCFOutput.addFrame(b, pcfOutputFrame.TEME);
    PCFOutput.addStepSeconds(b, 600.0);
    int output = PCFOutput.endPCFOutput(b);
    PCF.startPCF(b);
    PCF.addConfigurationId(b, id);
    PCF.addTheory(b, pcfTheory.UNSPECIFIED);
    PCF.addOutput(b, output);
    PCF.finishPCFBuffer(b, PCF.endPCF(b));
    return b.sizedByteArray();
  }

  // 2. The $PIV request: one TAB frame per input, the payloads in one arena, each on an
  // 8-byte boundary (the arena itself is 8-aligned, so every payload is too).
  record Frame(String port, String schema, String ident, String root, byte[] payload) {}
  static final int ALIGN = 8;

  static int roundUp(int n) { return (n + ALIGN - 1) / ALIGN * ALIGN; }

  static byte[] pivRequest(String method, List<Frame> frames) {
    FlatBufferBuilder b = new FlatBufferBuilder(4096);
    int[] offsets = new int[frames.size()];
    int size = 0;
    for (int k = 0; k < frames.size(); k++) {
      offsets[k] = roundUp(size);
      size = offsets[k] + frames.get(k).payload().length;
    }
    byte[] arena = new byte[roundUp(size)];
    for (int k = 0; k < frames.size(); k++) {
      byte[] p = frames.get(k).payload();
      System.arraycopy(p, 0, arena, offsets[k], p.length);
    }
    b.startVector(1, arena.length, ALIGN);
    for (int k = arena.length - 1; k >= 0; k--) b.addByte(arena[k]);
    int arenaVector = b.endVector();
    int[] tabs = new int[frames.size()];
    for (int k = 0; k < frames.size(); k++) {
      Frame f = frames.get(k);
      int port = b.createString(f.port());
      int schema = b.createString(f.schema());
      int ident = b.createString(f.ident());
      int root = b.createString(f.root());
      FlatBufferTypeRef.startFlatBufferTypeRef(b);
      FlatBufferTypeRef.addSchemaName(b, schema);
      FlatBufferTypeRef.addFileIdentifier(b, ident);
      FlatBufferTypeRef.addRootType(b, root);
      FlatBufferTypeRef.addWireFormat(b, payloadWireFormat.FLATBUFFER);
      int typeRef = FlatBufferTypeRef.endFlatBufferTypeRef(b);
      TAB.startTAB(b);
      TAB.addOffset(b, offsets[k]);
      TAB.addSize(b, f.payload().length);
      TAB.addAlignment(b, ALIGN);
      TAB.addWireFormat(b, payloadWireFormat.FLATBUFFER);
      TAB.addTypeRef(b, typeRef);
      TAB.addPortId(b, port);
      tabs[k] = TAB.endTAB(b);
    }
    int inputs = PIVRequest.createInputsVector(b, tabs);
    int methodId = b.createString(method);
    PIVRequest.startPIVRequest(b);
    PIVRequest.addMethodId(b, methodId);
    PIVRequest.addInputs(b, inputs);
    PIVRequest.addPayloadArena(b, arenaVector);
    int request = PIVRequest.endPIVRequest(b);
    PIV.startPIV(b);
    PIV.addRequest(b, request);
    PIV.finishPIVBuffer(b, PIV.endPIV(b));
    return b.sizedByteArray();
  }

  public static void main(String[] args) throws Exception {
    Path wasmPath = Path.of(args.length > 0 ? args[0] : "../module/sdn-ap.wasm");
    Path outDir = Path.of(args.length > 1 ? args[1] : "../out");
    List<Frame> frames = new ArrayList<>();
    for (ElementSet s : SETS) frames.add(new Frame("ocm", "OCM.fbs", "$OCM", "OCM", ocmBytes(s)));
    frames.add(new Frame("configuration", "PCF.fbs", "$PCF", "PCF", pcfBytes()));
    byte[] request = pivRequest("propagate", frames);

    // 3. Load the pinned module and check its SHA-256.
    byte[] wasm = Files.readAllBytes(wasmPath);
    String digest = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(wasm));
    if (!digest.equals(MODULE_SHA256)) throw new IllegalStateException("module sha256 " + digest + ", expected " + MODULE_SHA256);

    // 4. The host (WasmEdge C API via java.lang.foreign) and 5. Invoke through the module ABI.
    byte[] responseBytes;
    double millis;
    try (WasmEdgeHost host = new WasmEdgeHost(wasm)) {
      host.call("__wasm_call_ctors");
      long started = System.nanoTime();
      int req = host.call("plugin_alloc", request.length);
      host.write(req, request);
      int lenPtr = host.call("plugin_alloc", 4);
      host.writeI32(lenPtr, 0);
      int res = host.call("plugin_invoke_stream", req, request.length, lenPtr);
      int len = host.readI32(lenPtr);
      responseBytes = host.read(res, len);
      host.call("plugin_free", req, request.length);
      host.call("plugin_free", lenPtr, 4);
      host.call("plugin_free", res, len);
      millis = (System.nanoTime() - started) / 1e6;
    }

    // 6. Decode the $PIV response and its $OEM outputs.
    PIVResponse response = PIV.getRootAsPIV(ByteBuffer.wrap(responseBytes)).RESPONSE();
    if (response.STATUS() != pivStatus.OK) {
      throw new IllegalStateException("propagate " + pivStatus.name(response.STATUS()) + ": " + response.ERROR_CODE() + " " + response.ERROR_MESSAGE());
    }
    ByteBuffer arena = response.PAYLOAD_ARENAAsByteBuffer();
    System.out.printf(Locale.ROOT, "SDN-AP Java example: module %s, runtime WasmEdge %s (Java %s)%n", digest.substring(0, 12), WasmEdgeHost.version(), System.getProperty("java.version"));
    ByteArrayOutputStream blob = new ByteArrayOutputStream();
    for (int k = 0; k < response.OUTPUTSLength(); k++) {
      TAB tab = response.OUTPUTS(k);
      byte[] payload = new byte[(int) tab.SIZE()];
      arena.duplicate().position(arena.position() + (int) tab.OFFSET()).get(payload);
      blob.write(ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN).putInt(payload.length).array());
      blob.write(payload);
      ephemerisDataBlock block = OEM.getRootAsOEM(ByteBuffer.wrap(payload)).EPHEMERIS_DATA_BLOCK(0);
      int n = block.EPHEMERIS_DATA_LINESLength();
      ephemerisDataLine last = block.EPHEMERIS_DATA_LINES(n - 1);
      double r = Math.sqrt(last.X() * last.X() + last.Y() * last.Y() + last.Z() * last.Z());
      System.out.printf(Locale.ROOT, "  %s %d: %d states %s to %s, last |r| %.6f km%n", tab.PORT_ID(), k, n, block.START_TIME(), block.STOP_TIME(), r);
    }
    Files.createDirectories(outDir);
    Path path = outDir.resolve("java.oem");
    Files.write(path, blob.toByteArray());
    String blobDigest = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(blob.toByteArray()));
    System.out.printf(Locale.ROOT, "  wrote %s: %d bytes, sha256 %s, propagate %.1f ms%n", path, blob.size(), blobDigest, millis);
  }
}
