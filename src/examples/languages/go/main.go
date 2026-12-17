// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// SDN-AP from Go. Builds three $OCM element sets and a $PCF configuration with
// the Space Data Standards Go binding, wraps them in a $PIV invoke request, runs
// the module's `propagate` method through the module ABI (plugin_alloc,
// plugin_invoke_stream, plugin_free) on wazero, and decodes the $OEM
// ephemerides it returns.
//
//	go run . [module.wasm] [out-dir]
//
// Writes <out-dir>/go.oem: every $OEM the module returned, in order, each as a
// size-prefixed FlatBuffer (a little-endian uint32 length, then the bytes).
package main

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"runtime/debug"
	"time"

	"github.com/DigitalArsenal/spacedatastandards.org/lib/go/OCM"
	"github.com/DigitalArsenal/spacedatastandards.org/lib/go/OEM"
	"github.com/DigitalArsenal/spacedatastandards.org/lib/go/PCF"
	"github.com/DigitalArsenal/spacedatastandards.org/lib/go/PIV"
	flatbuffers "github.com/google/flatbuffers/go"
	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
	"github.com/tetratelabs/wazero/experimental"
)

// SDN-AP 0.7.24, the loadable module (its signed file, the dist of the modules repository, is SHA-256 eed4445bc309f17154849e30389b2c73363ddcb65685e16fd8159d4542b5e2fc).
const moduleSHA256 = "8d53d8b830cfd2a4f3f864ad7e065dc9e3adf070cf64785e4a048c3aed3e6259"

// 1. Inputs: three synthetic element sets and one configuration.
type elementSet struct {
	norad                                         uint32
	name, theory                                  string
	meanMotion, ecc, inc, raan, argp, meanAnomaly float64
	drag, dragRate                                float64 // SGP4XP: BTERM and AGOM, m^2/kg; SGP4: BSTAR (1/earth radii) and MEAN_MOTION_DDOT (rev/day^3)
}

var sets = []elementSet{
	{90001, "SDN-AP EXAMPLE LEO", "SGP4XP", 15.2, 0.001, 51.6, 120.0, 90.0, 30.0, 0.01, 0.01},
	{90002, "SDN-AP EXAMPLE GEO", "SGP4XP", 1.0027, 0.0003, 0.05, 80.0, 10.0, 200.0, 0.001, 0.02},
	{90003, "SDN-AP EXAMPLE HEO", "SGP4", 2.006, 0.72, 63.4, 30.0, 270.0, 10.0, 0.00001, 0.0},
}

const epoch = "2026-10-20T12:00:00.000000"

// One $OCM per set, its whole input: the mean elements with their theory written, the forces the theory flies
// (SGP4XP: Jacchia 1970 on the theory's own flux model, no density correction, no gravity terms, EGM-96, Brouwer mean
// motion; SGP4: WGS-72, BSTAR drag with no drag weather, Kozai mean motion), the NORAD number, TEME of date.
// SDS enumerations and tables with lowercase names are unexported in Go; their exported Enum maps and accessors
// reach them. MEAN_ELEMENT_THEORY defaults to UNSPECIFIED, so the Go builder, which skips a value equal to its
// default, writes SGP4XP (1) and SGP4 (0) alike.
func ocmBytes(s elementSet) []byte {
	xp := s.theory == "SGP4XP"
	gravityModel, averaging := "WGS-72", "KOZAI"
	if xp {
		gravityModel, averaging = "EGM-96", "BROUWER"
	}
	b := flatbuffers.NewBuilder(1024)
	ep := b.CreateString(epoch)
	OCM.OCMMeanElementsStart(b)
	OCM.OCMMeanElementsAddMEAN_ELEMENT_THEORY(b, OCM.EnumValuesmeanElementSource[s.theory])
	OCM.OCMMeanElementsAddEPOCH(b, ep)
	OCM.OCMMeanElementsAddMEAN_MOTION(b, s.meanMotion)
	OCM.OCMMeanElementsAddECCENTRICITY(b, s.ecc)
	OCM.OCMMeanElementsAddINCLINATION(b, s.inc)
	OCM.OCMMeanElementsAddRA_OF_ASC_NODE(b, s.raan)
	OCM.OCMMeanElementsAddARG_OF_PERICENTER(b, s.argp)
	OCM.OCMMeanElementsAddMEAN_ANOMALY(b, s.meanAnomaly)
	if xp {
		OCM.OCMMeanElementsAddBTERM(b, s.drag)
		OCM.OCMMeanElementsAddAGOM(b, s.dragRate)
	} else {
		OCM.OCMMeanElementsAddBSTAR(b, s.drag)
		OCM.OCMMeanElementsAddMEAN_MOTION_DDOT(b, s.dragRate)
	}
	meanElements := OCM.OCMMeanElementsEnd(b)
	var atmosphere flatbuffers.UOffsetT
	if xp {
		OCM.ATMStart(b)
		OCM.ATMAddMODEL(b, OCM.AtmosphericModelFamilyJXX)
		OCM.ATMAddYEAR(b, 1970)
		atmosphere = OCM.ATMEnd(b)
	}
	gravity := b.CreateString(gravityModel)
	OCM.PerturbationsStart(b)
	if xp {
		OCM.PerturbationsAddATMOSPHERIC_MODEL(b, atmosphere)
		OCM.PerturbationsAddWEATHER_SOURCE(b, OCM.EnumValuespcfWeatherSource["THEORY_FLUX_MODEL"])
		OCM.PerturbationsAddDENSITY_CORRECTION(b, OCM.EnumValuespcfDensityCorrection["NONE"])
		OCM.PerturbationsAddMAXIMUM_TESSERAL_DEGREE(b, 0)
		OCM.PerturbationsAddMAXIMUM_ZONAL_DEGREE(b, 0)
	} else {
		OCM.PerturbationsAddWEATHER_SOURCE(b, OCM.EnumValuespcfWeatherSource["NONE"])
	}
	OCM.PerturbationsAddGRAVITY_MODEL(b, gravity)
	perturbations := OCM.PerturbationsEnd(b)
	name := b.CreateString(s.name)
	OCM.MetadataStart(b)
	OCM.MetadataAddOBJECT_NAME(b, name)
	OCM.MetadataAddNORAD_CAT_ID(b, s.norad)
	metadata := OCM.MetadataEnd(b)
	OCM.CelestialFrameWrapperStart(b)
	OCM.CelestialFrameWrapperAddFrame(b, OCM.CelestialFrameTEMEOFDATE)
	teme := OCM.CelestialFrameWrapperEnd(b)
	OCM.RFMStart(b)
	OCM.RFMAddREFERENCE_FRAME_type(b, OCM.RFMUnionCelestialFrameWrapper)
	OCM.RFMAddREFERENCE_FRAME(b, teme)
	frame := OCM.RFMEnd(b)
	orbAveraging := b.CreateString(averaging)
	OCM.OCMStart(b)
	OCM.OCMAddMETADATA(b, metadata)
	OCM.OCMAddPERTURBATIONS(b, perturbations)
	OCM.OCMAddTRAJ_REF_FRAME(b, frame)
	OCM.OCMAddORB_AVERAGING(b, orbAveraging)
	OCM.OCMAddMEAN_ELEMENTS(b, meanElements)
	OCM.FinishOCMBuffer(b, OCM.OCMEnd(b))
	return b.FinishedBytes()
}

// THEORY UNSPECIFIED: each set runs under its own MEAN_ELEMENT_THEORY. One day from each
// epoch (the default span) at 600 s steps, in TEME. No FORCES: each record states its own.
func pcfBytes() []byte {
	b := flatbuffers.NewBuilder(256)
	id := b.CreateString("sdn-ap-example")
	PCF.PCFOutputStart(b)
	PCF.PCFOutputAddFRAME(b, PCF.EnumValuespcfOutputFrame["TEME"])
	PCF.PCFOutputAddSTEP_SECONDS(b, 600.0)
	output := PCF.PCFOutputEnd(b)
	PCF.PCFStart(b)
	PCF.PCFAddCONFIGURATION_ID(b, id)
	PCF.PCFAddTHEORY(b, PCF.EnumValuespcfTheory["UNSPECIFIED"])
	PCF.PCFAddOUTPUT(b, output)
	PCF.FinishPCFBuffer(b, PCF.PCFEnd(b))
	return b.FinishedBytes()
}

// 2. The $PIV request: one TAB frame per input, the payloads in one arena, each on an
// 8-byte boundary (the arena itself is 8-aligned, so every payload is too).
type frame struct {
	port, schema, ident, root string
	payload                   []byte
}

const align = 8

func roundUp(n int) int { return (n + align - 1) / align * align }

func pivRequest(method string, frames []frame) []byte {
	b := flatbuffers.NewBuilder(4096)
	offsets := make([]int, len(frames))
	size := 0
	for k, f := range frames {
		offsets[k] = roundUp(size)
		size = offsets[k] + len(f.payload)
	}
	arena := make([]byte, roundUp(size))
	for k, f := range frames {
		copy(arena[offsets[k]:], f.payload)
	}
	b.StartVector(1, len(arena), align)
	for k := len(arena) - 1; k >= 0; k-- {
		b.PrependByte(arena[k])
	}
	arenaVector := b.EndVector(len(arena))
	flat := PIV.EnumValuespayloadWireFormat["FLATBUFFER"]
	tabs := make([]flatbuffers.UOffsetT, len(frames))
	for k, f := range frames {
		port, schema, ident, root := b.CreateString(f.port), b.CreateString(f.schema), b.CreateString(f.ident), b.CreateString(f.root)
		PIV.FlatBufferTypeRefStart(b)
		PIV.FlatBufferTypeRefAddSCHEMA_NAME(b, schema)
		PIV.FlatBufferTypeRefAddFILE_IDENTIFIER(b, ident)
		PIV.FlatBufferTypeRefAddROOT_TYPE(b, root)
		PIV.FlatBufferTypeRefAddWIRE_FORMAT(b, flat)
		typeRef := PIV.FlatBufferTypeRefEnd(b)
		PIV.TABStart(b)
		PIV.TABAddOFFSET(b, uint32(offsets[k]))
		PIV.TABAddSIZE(b, uint32(len(f.payload)))
		PIV.TABAddALIGNMENT(b, align)
		PIV.TABAddWIRE_FORMAT(b, flat)
		PIV.TABAddTYPE_REF(b, typeRef)
		PIV.TABAddPORT_ID(b, port)
		tabs[k] = PIV.TABEnd(b)
	}
	PIV.PIVRequestStartINPUTSVector(b, len(tabs))
	for k := len(tabs) - 1; k >= 0; k-- {
		b.PrependUOffsetT(tabs[k])
	}
	inputs := b.EndVector(len(tabs))
	methodID := b.CreateString(method)
	PIV.PIVRequestStart(b)
	PIV.PIVRequestAddMETHOD_ID(b, methodID)
	PIV.PIVRequestAddINPUTS(b, inputs)
	PIV.PIVRequestAddPAYLOAD_ARENA(b, arenaVector)
	request := PIV.PIVRequestEnd(b)
	PIV.PIVStart(b)
	PIV.PIVAddREQUEST(b, request)
	PIV.FinishPIVBuffer(b, PIV.PIVEnd(b))
	return b.FinishedBytes()
}

// The module imports its memory: a module of 21 bytes exports one with the same type
// (shared, 32 to 32,768 pages), instantiated as "env".
var envMemoryModule = []byte{
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, // magic, version
	0x05, 0x06, 0x01, 0x03, 0x20, 0x80, 0x80, 0x02, // memory: shared, min 32, max 32768
	0x07, 0x0a, 0x01, 0x06, 'm', 'e', 'm', 'o', 'r', 'y', 0x02, 0x00, // export "memory"
}

func versionOf(path string) string {
	if info, ok := debug.ReadBuildInfo(); ok {
		for _, d := range info.Deps {
			if d.Path == path {
				return d.Version
			}
		}
	}
	return "unknown"
}

func main() {
	wasmPath := filepath.Join("..", "module", "sdn-ap.wasm")
	outDir := filepath.Join("..", "out")
	if len(os.Args) > 1 {
		wasmPath = os.Args[1]
	}
	if len(os.Args) > 2 {
		outDir = os.Args[2]
	}
	frames := make([]frame, 0, len(sets)+1)
	for _, s := range sets {
		frames = append(frames, frame{"ocm", "OCM.fbs", "$OCM", "OCM", ocmBytes(s)})
	}
	frames = append(frames, frame{"configuration", "PCF.fbs", "$PCF", "PCF", pcfBytes()})
	request := pivRequest("propagate", frames)

	// 3. Load the pinned module and check its SHA-256.
	wasm, err := os.ReadFile(wasmPath)
	check(err)
	sum := sha256.Sum256(wasm)
	digest := hex.EncodeToString(sum[:])
	if digest != moduleSHA256 {
		fail("module sha256 %s, expected %s", digest, moduleSHA256)
	}

	// 4. The host: the shared memory, nine WASI preview1 calls and wasi.thread-spawn. The
	// propagate path calls none of the WASI functions; fd_write forwards diagnostics to
	// stderr, the rest report EBADF. thread-spawn refuses: the module runs single-threaded.
	ctx := context.Background()
	r := wazero.NewRuntimeWithConfig(ctx, wazero.NewRuntimeConfig().WithCoreFeatures(api.CoreFeaturesV2|experimental.CoreFeaturesThreads))
	defer r.Close(ctx)
	_, err = r.InstantiateWithConfig(ctx, envMemoryModule, wazero.NewModuleConfig().WithName("env"))
	check(err)
	const ebadf = 8
	_, err = r.NewHostModuleBuilder("wasi_snapshot_preview1").
		NewFunctionBuilder().WithFunc(func(ctx context.Context, m api.Module, argv, buf uint32) uint32 { return 0 }).Export("args_get").
		NewFunctionBuilder().WithFunc(func(ctx context.Context, m api.Module, argc, size uint32) uint32 {
		m.Memory().WriteUint32Le(argc, 0)
		m.Memory().WriteUint32Le(size, 0)
		return 0
	}).Export("args_sizes_get").
		NewFunctionBuilder().WithFunc(func(ctx context.Context, m api.Module, fd uint32) uint32 { return ebadf }).Export("fd_close").
		NewFunctionBuilder().WithFunc(func(ctx context.Context, m api.Module, fd, ptr uint32) uint32 { return ebadf }).Export("fd_fdstat_get").
		NewFunctionBuilder().WithFunc(func(ctx context.Context, m api.Module, fd, iovs, count, read uint32) uint32 { return ebadf }).Export("fd_read").
		NewFunctionBuilder().WithFunc(func(ctx context.Context, m api.Module, fd uint32, offset uint64, whence, ptr uint32) uint32 {
		return ebadf
	}).Export("fd_seek").
		NewFunctionBuilder().WithFunc(func(ctx context.Context, m api.Module, fd, iovs, count, written uint32) uint32 {
		total := uint32(0)
		for k := uint32(0); k < count; k++ {
			ptr, _ := m.Memory().ReadUint32Le(iovs + 8*k)
			n, _ := m.Memory().ReadUint32Le(iovs + 8*k + 4)
			data, _ := m.Memory().Read(ptr, n)
			os.Stderr.Write(data)
			total += n
		}
		m.Memory().WriteUint32Le(written, total)
		return 0
	}).Export("fd_write").
		NewFunctionBuilder().WithFunc(func(ctx context.Context, m api.Module, code uint32) {
		panic(fmt.Sprintf("module exited with %d", code))
	}).Export("proc_exit").
		NewFunctionBuilder().WithFunc(func(ctx context.Context) uint32 { return 0 }).Export("sched_yield").
		Instantiate(ctx)
	check(err)
	_, err = r.NewHostModuleBuilder("wasi").
		NewFunctionBuilder().WithFunc(func(ctx context.Context, startArg uint32) int32 { return -1 }).Export("thread-spawn").
		Instantiate(ctx)
	check(err)
	compiled, err := r.CompileModule(ctx, wasm)
	check(err)
	// No start functions: the direct invoke surface runs the constructors, not main.
	mod, err := r.InstantiateModule(ctx, compiled, wazero.NewModuleConfig().WithName("sdn-ap").WithStartFunctions())
	check(err)
	call := func(name string, args ...uint64) uint64 {
		results, err := mod.ExportedFunction(name).Call(ctx, args...)
		check(err)
		if len(results) > 0 {
			return results[0]
		}
		return 0
	}
	call("__wasm_call_ctors")
	mem := mod.Memory()

	// 5. Invoke through the module ABI.
	started := time.Now()
	req := uint32(call("plugin_alloc", uint64(len(request))))
	mem.Write(req, request)
	lenPtr := uint32(call("plugin_alloc", 4))
	mem.WriteUint32Le(lenPtr, 0)
	res := uint32(call("plugin_invoke_stream", uint64(req), uint64(len(request)), uint64(lenPtr)))
	n, _ := mem.ReadUint32Le(lenPtr)
	view, _ := mem.Read(res, n)
	responseBytes := append([]byte(nil), view...)
	call("plugin_free", uint64(req), uint64(len(request)))
	call("plugin_free", uint64(lenPtr), 4)
	call("plugin_free", uint64(res), uint64(n))
	millis := float64(time.Since(started).Microseconds()) / 1000.0

	// 6. Decode the $PIV response and its $OEM outputs.
	response := PIV.GetRootAsPIV(responseBytes, 0).RESPONSE(nil)
	if response.STATUS() != PIV.EnumValuespivStatus["OK"] {
		fail("propagate %s: %s %s", PIV.EnumNamespivStatus[response.STATUS()], response.ERROR_CODE(), response.ERROR_MESSAGE())
	}
	arena := response.PAYLOAD_ARENABytes()
	fmt.Printf("SDN-AP Go example: module %s, runtime wazero %s (%s)\n", digest[:12], versionOf("github.com/tetratelabs/wazero"), goVersion())
	var blob []byte
	tab := new(PIV.TAB)
	for k := 0; k < response.OUTPUTSLength(); k++ {
		response.OUTPUTS(tab, k)
		payload := arena[tab.OFFSET() : tab.OFFSET()+tab.SIZE()]
		blob = binary.LittleEndian.AppendUint32(blob, uint32(len(payload)))
		blob = append(blob, payload...)
		oem := OEM.GetRootAsOEM(payload, 0)
		block := zeroOf(oem.EPHEMERIS_DATA_BLOCK)
		oem.EPHEMERIS_DATA_BLOCK(block, 0)
		count := block.EPHEMERIS_DATA_LINESLength()
		last := zeroOf(block.EPHEMERIS_DATA_LINES)
		block.EPHEMERIS_DATA_LINES(last, count-1)
		radius := math.Sqrt(last.X()*last.X() + last.Y()*last.Y() + last.Z()*last.Z())
		fmt.Printf("  %s %d: %d states %s to %s, last |r| %.6f km\n", tab.PORT_ID(), k, count, block.START_TIME(), block.STOP_TIME(), radius)
	}
	check(os.MkdirAll(outDir, 0o755))
	path := filepath.Join(outDir, "go.oem")
	check(os.WriteFile(path, blob, 0o644))
	blobSum := sha256.Sum256(blob)
	fmt.Printf("  wrote %s: %d bytes, sha256 %s, propagate %.1f ms\n", path, len(blob), hex.EncodeToString(blobSum[:]), millis)
}

// zeroOf returns a new value for an accessor's object parameter, whose type may be unexported.
func zeroOf[T any](accessor func(*T, int) bool) *T { return new(T) }

func goVersion() string {
	if info, ok := debug.ReadBuildInfo(); ok {
		return info.GoVersion
	}
	return "go"
}

func check(err error) {
	if err != nil {
		fail("%v", err)
	}
}

func fail(format string, args ...any) {
	fmt.Fprintf(os.Stderr, format+"\n", args...)
	os.Exit(1)
}
