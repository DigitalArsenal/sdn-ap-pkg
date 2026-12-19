// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// SDN-AP from C#. Builds three $OCM element sets and a $PCF configuration with
// the Space Data Standards C# binding, wraps them in a $PIV invoke request, runs
// the module's `propagate` method through the module ABI (plugin_alloc,
// plugin_invoke_stream, plugin_free) on WasmEdge through its C API (P/Invoke),
// and decodes the $OEM ephemerides it returns.
//
//   dotnet run -- [module.wasm] [out-dir]
//
// Writes <out-dir>/cs.oem: every $OEM the module returned, in order, each as a
// size-prefixed FlatBuffer (a little-endian uint32 length, then the bytes).
//
// The module imports a shared memory; the wasmtime .NET binding cannot create one, so this
// example drives WasmEdge's C API directly (WasmEdge.cs).
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Google.FlatBuffers;

// SDN-AP 0.7.27, the loadable module (its signed file, the dist of the modules repository, is SHA-256 fe64e81569ce4d5ee8209765d653031020708c03eca2c605ab178758c59d83a7).
const string ModuleSha256 = "8615000785510a162c9922072e81bab5bd1050b563a84752fd98fc092856056c";
string wasmPath = args.Length > 0 ? args[0] : "../module/sdn-ap.wasm";
string outDir = args.Length > 1 ? args[1] : "../out";

// 1. Inputs: three synthetic element sets and one configuration.
// mean motion (rev/day), e, i, RAAN, arg of perigee, mean anomaly (deg), then the theory's drag terms:
// SGP4XP BTERM and AGOM (m^2/kg); SGP4 BSTAR (1/earth radii) and MEAN_MOTION_DDOT (rev/day^3)
var sets = new (uint Norad, string Name, meanElementSource Theory, double N, double E, double I, double Raan, double Argp, double M, double Drag, double DragRate)[]
{
    (90001, "SDN-AP EXAMPLE LEO", meanElementSource.SGP4XP, 15.2, 0.001, 51.6, 120.0, 90.0, 30.0, 0.01, 0.01),
    (90002, "SDN-AP EXAMPLE GEO", meanElementSource.SGP4XP, 1.0027, 0.0003, 0.05, 80.0, 10.0, 200.0, 0.001, 0.02),
    (90003, "SDN-AP EXAMPLE HEO", meanElementSource.SGP4, 2.006, 0.72, 63.4, 30.0, 270.0, 10.0, 0.00001, 0.0),
};
const string Epoch = "2026-10-20T12:00:00.000000";

// One $OCM per set, its whole input: the mean elements with their theory written, the forces the theory flies
// (SGP4XP: Jacchia 1970 on the theory's own flux model, no density correction, no gravity terms, EGM-96, Brouwer mean
// motion; SGP4: WGS-72, BSTAR drag with no drag weather, Kozai mean motion), the NORAD number, TEME of date.
byte[] OcmBytes((uint Norad, string Name, meanElementSource Theory, double N, double E, double I, double Raan, double Argp, double M, double Drag, double DragRate) s)
{
    bool xp = s.Theory == meanElementSource.SGP4XP;
    var b = new FlatBufferBuilder(1024);
    var epoch = b.CreateString(Epoch);
    OCMMeanElements.StartOCMMeanElements(b);
    OCMMeanElements.AddMEAN_ELEMENT_THEORY(b, s.Theory);
    OCMMeanElements.AddEPOCH(b, epoch);
    OCMMeanElements.AddMEAN_MOTION(b, s.N);
    OCMMeanElements.AddECCENTRICITY(b, s.E);
    OCMMeanElements.AddINCLINATION(b, s.I);
    OCMMeanElements.AddRA_OF_ASC_NODE(b, s.Raan);
    OCMMeanElements.AddARG_OF_PERICENTER(b, s.Argp);
    OCMMeanElements.AddMEAN_ANOMALY(b, s.M);
    if (xp)
    {
        OCMMeanElements.AddBTERM(b, s.Drag);
        OCMMeanElements.AddAGOM(b, s.DragRate);
    }
    else
    {
        OCMMeanElements.AddBSTAR(b, s.Drag);
        OCMMeanElements.AddMEAN_MOTION_DDOT(b, s.DragRate);
    }
    var meanElements = OCMMeanElements.EndOCMMeanElements(b);
    var atmosphere = xp ? ATM.CreateATM(b, AtmosphericModelFamily.JXX, 1970) : default;
    var gravity = b.CreateString(xp ? "EGM-96" : "WGS-72");
    Perturbations.StartPerturbations(b);
    if (xp)
    {
        Perturbations.AddATMOSPHERIC_MODEL(b, atmosphere);
        Perturbations.AddWEATHER_SOURCE(b, pcfWeatherSource.THEORY_FLUX_MODEL);
        Perturbations.AddDENSITY_CORRECTION(b, pcfDensityCorrection.NONE);
        Perturbations.AddMAXIMUM_TESSERAL_DEGREE(b, 0);
        Perturbations.AddMAXIMUM_ZONAL_DEGREE(b, 0);
    }
    else
    {
        Perturbations.AddWEATHER_SOURCE(b, pcfWeatherSource.NONE);
    }
    Perturbations.AddGRAVITY_MODEL(b, gravity);
    var perturbations = Perturbations.EndPerturbations(b);
    var name = b.CreateString(s.Name);
    Metadata.StartMetadata(b);
    Metadata.AddOBJECT_NAME(b, name);
    Metadata.AddNORAD_CAT_ID(b, s.Norad);
    var metadata = Metadata.EndMetadata(b);
    var teme = CelestialFrameWrapper.CreateCelestialFrameWrapper(b, CelestialFrame.TEMEOFDATE);
    RFM.StartRFM(b);
    RFM.AddREFERENCE_FRAME_type(b, RFMUnion.CelestialFrameWrapper);
    RFM.AddREFERENCE_FRAME(b, teme.Value);
    var frame = RFM.EndRFM(b);
    var averaging = b.CreateString(xp ? "BROUWER" : "KOZAI");
    OCM.StartOCM(b);
    OCM.AddMETADATA(b, metadata);
    OCM.AddPERTURBATIONS(b, perturbations);
    OCM.AddTRAJ_REF_FRAME(b, frame);
    OCM.AddORB_AVERAGING(b, averaging);
    OCM.AddMEAN_ELEMENTS(b, meanElements);
    OCM.FinishOCMBuffer(b, OCM.EndOCM(b));
    return b.SizedByteArray();
}

// THEORY UNSPECIFIED: each set runs under its own MEAN_ELEMENT_THEORY. One day from each
// epoch (the default span) at 600 s steps, in TEME. No FORCES: each record states its own.
byte[] PcfBytes()
{
    var b = new FlatBufferBuilder(256);
    var id = b.CreateString("sdn-ap-example");
    var output = PCFOutput.CreatePCFOutput(b, pcfOutputFrame.TEME, 600.0, 500000);
    PCF.StartPCF(b);
    PCF.AddCONFIGURATION_ID(b, id);
    PCF.AddTHEORY(b, pcfTheory.UNSPECIFIED);
    PCF.AddOUTPUT(b, output);
    PCF.FinishPCFBuffer(b, PCF.EndPCF(b));
    return b.SizedByteArray();
}

// 2. The $PIV request: one TAB frame per input, the payloads in one arena, each on an
// 8-byte boundary (the arena itself is 8-aligned, so every payload is too).
const int Align = 8;
int RoundUp(int n) => (n + Align - 1) / Align * Align;

byte[] PivRequest(string method, List<(string Port, string Schema, string Ident, string Root, byte[] Payload)> frames)
{
    var b = new FlatBufferBuilder(4096);
    var offsets = new int[frames.Count];
    int size = 0;
    for (int k = 0; k < frames.Count; k++)
    {
        offsets[k] = RoundUp(size);
        size = offsets[k] + frames[k].Payload.Length;
    }
    var arena = new byte[RoundUp(size)];
    for (int k = 0; k < frames.Count; k++) Buffer.BlockCopy(frames[k].Payload, 0, arena, offsets[k], frames[k].Payload.Length);
    b.StartVector(1, arena.Length, Align);
    for (int k = arena.Length - 1; k >= 0; k--) b.AddByte(arena[k]);
    var arenaVector = b.EndVector();
    var tabs = new Offset<TAB>[frames.Count];
    for (int k = 0; k < frames.Count; k++)
    {
        var f = frames[k];
        var port = b.CreateString(f.Port);
        var schema = b.CreateString(f.Schema);
        var ident = b.CreateString(f.Ident);
        var root = b.CreateString(f.Root);
        FlatBufferTypeRef.StartFlatBufferTypeRef(b);
        FlatBufferTypeRef.AddSCHEMA_NAME(b, schema);
        FlatBufferTypeRef.AddFILE_IDENTIFIER(b, ident);
        FlatBufferTypeRef.AddROOT_TYPE(b, root);
        FlatBufferTypeRef.AddWIRE_FORMAT(b, payloadWireFormat.FLATBUFFER);
        var typeRef = FlatBufferTypeRef.EndFlatBufferTypeRef(b);
        TAB.StartTAB(b);
        TAB.AddOFFSET(b, (uint)offsets[k]);
        TAB.AddSIZE(b, (uint)f.Payload.Length);
        TAB.AddALIGNMENT(b, Align);
        TAB.AddWIRE_FORMAT(b, payloadWireFormat.FLATBUFFER);
        TAB.AddTYPE_REF(b, typeRef);
        TAB.AddPORT_ID(b, port);
        tabs[k] = TAB.EndTAB(b);
    }
    var inputs = PIVRequest.CreateINPUTSVector(b, tabs);
    var methodId = b.CreateString(method);
    PIVRequest.StartPIVRequest(b);
    PIVRequest.AddMETHOD_ID(b, methodId);
    PIVRequest.AddINPUTS(b, inputs);
    PIVRequest.AddPAYLOAD_ARENA(b, arenaVector);
    var request = PIVRequest.EndPIVRequest(b);
    PIV.StartPIV(b);
    PIV.AddREQUEST(b, request);
    PIV.FinishPIVBuffer(b, PIV.EndPIV(b));
    return b.SizedByteArray();
}

var frames = sets.Select(s => ("ocm", "OCM.fbs", "$OCM", "OCM", OcmBytes(s))).ToList();
frames.Add(("configuration", "PCF.fbs", "$PCF", "PCF", PcfBytes()));
var requestBytes = PivRequest("propagate", frames);

// 3. Load the pinned module and check its SHA-256.
var wasm = File.ReadAllBytes(wasmPath);
var digest = Convert.ToHexStringLower(SHA256.HashData(wasm));
if (digest != ModuleSha256) throw new InvalidOperationException($"module sha256 {digest}, expected {ModuleSha256}");

// 4 and 5. Instantiate on WasmEdge and invoke through the module ABI.
using var host = new WasmEdgeHost(wasm);
host.Call("__wasm_call_ctors"); // constructors, without main: the direct invoke surface
var watch = Stopwatch.StartNew();
uint req = (uint)host.Call("plugin_alloc", (uint)requestBytes.Length);
host.Write(req, requestBytes);
uint lenPtr = (uint)host.Call("plugin_alloc", 4);
host.Write(lenPtr, new byte[4]);
uint res = (uint)host.Call("plugin_invoke_stream", req, (uint)requestBytes.Length, lenPtr);
uint len = BitConverter.ToUInt32(host.Read(lenPtr, 4));
var responseBytes = host.Read(res, len);
host.Call("plugin_free", req, (uint)requestBytes.Length);
host.Call("plugin_free", lenPtr, 4);
host.Call("plugin_free", res, len);
double millis = watch.Elapsed.TotalMilliseconds;

// 6. Decode the $PIV response and its $OEM outputs.
var response = PIV.GetRootAsPIV(new ByteBuffer(responseBytes)).RESPONSE ?? throw new InvalidOperationException("the module returned no $PIV response");
if (response.STATUS != pivStatus.OK) throw new InvalidOperationException($"propagate {response.STATUS}: {response.ERROR_CODE} {response.ERROR_MESSAGE}");
var arena = response.GetPAYLOAD_ARENAArray() ?? [];
Console.WriteLine($"SDN-AP C# example: module {digest[..12]}, runtime WasmEdge {WasmEdgeHost.Version} (C API, .NET {Environment.Version})");
using var blob = new MemoryStream();
for (int k = 0; k < response.OUTPUTSLength; k++)
{
    var tab = response.OUTPUTS(k)!.Value;
    var payload = arena.AsSpan((int)tab.OFFSET, (int)tab.SIZE).ToArray();
    blob.Write(BitConverter.GetBytes((uint)payload.Length));
    blob.Write(payload);
    var block = OEM.GetRootAsOEM(new ByteBuffer(payload)).EPHEMERIS_DATA_BLOCK(0)!.Value;
    int n = block.EPHEMERIS_DATA_LINESLength;
    var last = block.EPHEMERIS_DATA_LINES(n - 1)!.Value;
    double r = Math.Sqrt(last.X * last.X + last.Y * last.Y + last.Z * last.Z);
    Console.WriteLine(string.Format(CultureInfo.InvariantCulture, "  {0} {1}: {2} states {3} to {4}, last |r| {5:F6} km", tab.PORT_ID, k, n, block.START_TIME, block.STOP_TIME, r));
}
Directory.CreateDirectory(outDir);
var path = Path.Combine(outDir, "cs.oem");
File.WriteAllBytes(path, blob.ToArray());
Console.WriteLine(string.Format(CultureInfo.InvariantCulture, "  wrote {0}: {1} bytes, sha256 {2}, propagate {3:F1} ms", path, blob.Length, Convert.ToHexStringLower(SHA256.HashData(blob.ToArray())), millis));
