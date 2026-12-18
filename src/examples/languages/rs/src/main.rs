// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

//! SDN-AP from Rust. Builds three $OCM element sets and a $PCF configuration with
//! the Space Data Standards Rust binding, wraps them in a $PIV invoke request,
//! runs the module's `propagate` method through the module ABI (plugin_alloc,
//! plugin_invoke_stream, plugin_free) on wasmtime, and decodes the $OEM
//! ephemerides it returns.
//!
//!     cargo run --release -- [module.wasm] [out-dir]
//!
//! Writes <out-dir>/rs.oem: every $OEM the module returned, in order, each as a
//! size-prefixed FlatBuffer (a little-endian uint32 length, then the bytes).
#![allow(non_snake_case)]

use std::time::Instant;

use flatbuffers::{FlatBufferBuilder, Push, PushAlignment, WIPOffset};
use sha2::{Digest, Sha256};
use spacedatastandards_org::ATM::main_generated::{AtmosphericModelFamily, ATMArgs, ATM};
use spacedatastandards_org::MET::main_generated::meanElementSource;
use spacedatastandards_org::OCM::main_generated::{
    finish_ocm_buffer, Metadata, MetadataArgs, OCMArgs, OCMMeanElements, OCMMeanElementsArgs, Perturbations, PerturbationsArgs, OCM,
};
use spacedatastandards_org::OEM::main_generated::root_as_oem;
use spacedatastandards_org::PCF::main_generated::{
    finish_pcf_buffer, pcfDensityCorrection, pcfOutputFrame, pcfTheory, pcfWeatherSource, PCFArgs, PCFOutput, PCFOutputArgs, PCF,
};
use spacedatastandards_org::PIV::main_generated::{finish_piv_buffer, pivStatus, root_as_piv, PIVArgs, PIVRequest, PIVRequestArgs, PIV};
use spacedatastandards_org::RFM::main_generated::{CelestialFrame, CelestialFrameWrapper, CelestialFrameWrapperArgs, RFMArgs, RFMUnion, RFM};
use spacedatastandards_org::TAB::main_generated::{payloadWireFormat, FlatBufferTypeRef, FlatBufferTypeRefArgs, TABArgs, TAB};
use wasmtime::{Caller, Config, Engine, Linker, MemoryType, Module, SharedMemory, Store};

// SDN-AP 0.7.26, the loadable module (its signed file, the dist of the modules repository, is SHA-256 30fda66964157b2ad03b98b1b03bc5e82719ee5d9ae3464392d86bddc6e6cfa5).
const MODULE_SHA256: &str = "c9b9b3e49054c42d8ab7fd64b246cd7d5f7f0d221efce716c16a70aee9615790";

// 1. Inputs: three synthetic element sets and one configuration.
struct ElementSet {
    norad: u32,
    name: &'static str,
    theory: meanElementSource,
    elements: [f64; 6], // mean motion (rev/day), e, i, RAAN, arg of perigee, mean anomaly (deg)
    drag: f64,          // SGP4XP: BTERM, m^2/kg; SGP4: BSTAR, 1/earth radii
    drag_rate: f64,     // SGP4XP: AGOM, m^2/kg; SGP4: MEAN_MOTION_DDOT, rev/day^3
}

const SETS: [ElementSet; 3] = [
    ElementSet { norad: 90001, name: "SDN-AP EXAMPLE LEO", theory: meanElementSource::SGP4XP, elements: [15.2, 0.001, 51.6, 120.0, 90.0, 30.0], drag: 0.01, drag_rate: 0.01 },
    ElementSet { norad: 90002, name: "SDN-AP EXAMPLE GEO", theory: meanElementSource::SGP4XP, elements: [1.0027, 0.0003, 0.05, 80.0, 10.0, 200.0], drag: 0.001, drag_rate: 0.02 },
    ElementSet { norad: 90003, name: "SDN-AP EXAMPLE HEO", theory: meanElementSource::SGP4, elements: [2.006, 0.72, 63.4, 30.0, 270.0, 10.0], drag: 0.00001, drag_rate: 0.0 },
];
const EPOCH: &str = "2026-10-20T12:00:00.000000";

/// One $OCM per set, its whole input: the mean elements with their theory written, the forces the theory flies
/// (SGP4XP: Jacchia 1970 on the theory's own flux model, no density correction, no gravity terms, EGM-96, Brouwer mean
/// motion; SGP4: WGS-72, BSTAR drag with no drag weather, Kozai mean motion), the NORAD number, TEME of date.
fn ocm_bytes(s: &ElementSet) -> Vec<u8> {
    let xp = s.theory == meanElementSource::SGP4XP;
    let mut b = FlatBufferBuilder::with_capacity(1024);
    let epoch = b.create_string(EPOCH);
    let [n, e, i, raan, argp, ma] = s.elements;
    let (bterm, agom, bstar, mean_motion_ddot) = if xp { (s.drag, s.drag_rate, 0.0, 0.0) } else { (0.0, 0.0, s.drag, s.drag_rate) };
    let mean_elements = OCMMeanElements::create(&mut b, &OCMMeanElementsArgs {
        MEAN_ELEMENT_THEORY: s.theory,
        EPOCH: Some(epoch),
        MEAN_MOTION: n,
        ECCENTRICITY: e,
        INCLINATION: i,
        RA_OF_ASC_NODE: raan,
        ARG_OF_PERICENTER: argp,
        MEAN_ANOMALY: ma,
        BSTAR: bstar,
        MEAN_MOTION_DDOT: mean_motion_ddot,
        BTERM: bterm,
        AGOM: agom,
        ..Default::default()
    });
    let atmosphere = xp.then(|| ATM::create(&mut b, &ATMArgs { MODEL: AtmosphericModelFamily::JXX, YEAR: 1970 }));
    let gravity = b.create_string(if xp { "EGM-96" } else { "WGS-72" });
    let perturbations = Perturbations::create(&mut b, &PerturbationsArgs {
        ATMOSPHERIC_MODEL: atmosphere,
        GRAVITY_MODEL: Some(gravity),
        MAXIMUM_TESSERAL_DEGREE: 0,
        MAXIMUM_ZONAL_DEGREE: 0,
        WEATHER_SOURCE: if xp { pcfWeatherSource::THEORY_FLUX_MODEL } else { pcfWeatherSource::NONE },
        DENSITY_CORRECTION: pcfDensityCorrection::NONE,
        ..Default::default()
    });
    let name = b.create_string(s.name);
    let metadata = Metadata::create(&mut b, &MetadataArgs { OBJECT_NAME: Some(name), NORAD_CAT_ID: s.norad, ..Default::default() });
    let teme = CelestialFrameWrapper::create(&mut b, &CelestialFrameWrapperArgs { frame: CelestialFrame::TEMEOFDATE });
    let frame = RFM::create(&mut b, &RFMArgs {
        REFERENCE_FRAME_type: RFMUnion::CelestialFrameWrapper,
        REFERENCE_FRAME: Some(teme.as_union_value()),
        ..Default::default()
    });
    let averaging = b.create_string(if xp { "BROUWER" } else { "KOZAI" });
    let ocm = OCM::create(&mut b, &OCMArgs {
        METADATA: Some(metadata),
        PERTURBATIONS: Some(perturbations),
        TRAJ_REF_FRAME: Some(frame),
        ORB_AVERAGING: Some(averaging),
        MEAN_ELEMENTS: Some(mean_elements),
        ..Default::default()
    });
    finish_ocm_buffer(&mut b, ocm);
    b.finished_data().to_vec()
}

// THEORY UNSPECIFIED: each set runs under its own MEAN_ELEMENT_THEORY. One day from each
// epoch (the default span) at 600 s steps, in TEME. No FORCES: each record states its own.
fn pcf_bytes() -> Vec<u8> {
    let mut b = FlatBufferBuilder::with_capacity(256);
    let id = b.create_string("sdn-ap-example");
    let output = PCFOutput::create(&mut b, &PCFOutputArgs { FRAME: pcfOutputFrame::TEME, STEP_SECONDS: 600.0, ..Default::default() });
    let pcf = PCF::create(&mut b, &PCFArgs { CONFIGURATION_ID: Some(id), THEORY: pcfTheory::UNSPECIFIED, OUTPUT: Some(output), ..Default::default() });
    finish_pcf_buffer(&mut b, pcf);
    b.finished_data().to_vec()
}

// 2. The $PIV request: one TAB frame per input, the payloads in one arena, each on an
// 8-byte boundary (the arena itself is 8-aligned, so every payload is too).
const ALIGN: usize = 8;

/// Starts a byte vector on an 8-byte boundary: the builder aligns a vector to its element
/// type, and this marker type declares 8 bytes.
struct Align8;
impl Push for Align8 {
    type Output = u8;
    unsafe fn push(&self, _dst: &mut [u8], _written_len: usize) {}
    fn alignment() -> PushAlignment {
        PushAlignment::new(ALIGN)
    }
}

struct Frame {
    port: &'static str,
    schema: &'static str,
    ident: &'static str,
    root: &'static str,
    payload: Vec<u8>,
}

fn round_up(n: usize) -> usize {
    n.div_ceil(ALIGN) * ALIGN
}

fn piv_request(method: &str, frames: &[Frame]) -> Vec<u8> {
    let mut b = FlatBufferBuilder::with_capacity(4096);
    let mut offsets = Vec::with_capacity(frames.len());
    let mut size = 0;
    for f in frames {
        offsets.push(round_up(size));
        size = offsets[offsets.len() - 1] + f.payload.len();
    }
    let mut arena = vec![0u8; round_up(size)];
    for (f, &offset) in frames.iter().zip(&offsets) {
        arena[offset..offset + f.payload.len()].copy_from_slice(&f.payload);
    }
    b.start_vector::<Align8>(arena.len());
    for &byte in arena.iter().rev() {
        b.push(byte);
    }
    let arena_vector = b.end_vector::<u8>(arena.len());
    let tabs: Vec<WIPOffset<TAB>> = frames
        .iter()
        .zip(&offsets)
        .map(|(f, &offset)| {
            let port = b.create_string(f.port);
            let schema = b.create_string(f.schema);
            let ident = b.create_string(f.ident);
            let root = b.create_string(f.root);
            let type_ref = FlatBufferTypeRef::create(&mut b, &FlatBufferTypeRefArgs {
                SCHEMA_NAME: Some(schema),
                FILE_IDENTIFIER: Some(ident),
                ROOT_TYPE: Some(root),
                WIRE_FORMAT: payloadWireFormat::FLATBUFFER,
                ..Default::default()
            });
            TAB::create(&mut b, &TABArgs {
                OFFSET: offset as u32,
                SIZE: f.payload.len() as u32,
                ALIGNMENT: ALIGN as u32,
                WIRE_FORMAT: payloadWireFormat::FLATBUFFER,
                TYPE_REF: Some(type_ref),
                PORT_ID: Some(port),
                ..Default::default()
            })
        })
        .collect();
    let inputs = b.create_vector(&tabs);
    let method_id = b.create_string(method);
    let request = PIVRequest::create(&mut b, &PIVRequestArgs {
        METHOD_ID: Some(method_id),
        INPUTS: Some(inputs),
        PAYLOAD_ARENA: Some(arena_vector),
        ..Default::default()
    });
    let piv = PIV::create(&mut b, &PIVArgs { REQUEST: Some(request), ..Default::default() });
    finish_piv_buffer(&mut b, piv);
    b.finished_data().to_vec()
}

fn main() -> wasmtime::Result<()> {
    let args: Vec<String> = std::env::args().collect();
    let wasm_path = args.get(1).map(String::as_str).unwrap_or("../module/sdn-ap.wasm");
    let out_dir = args.get(2).map(String::as_str).unwrap_or("../out");

    let mut frames: Vec<Frame> = SETS
        .iter()
        .map(|s| Frame { port: "ocm", schema: "OCM.fbs", ident: "$OCM", root: "OCM", payload: ocm_bytes(s) })
        .collect();
    frames.push(Frame { port: "configuration", schema: "PCF.fbs", ident: "$PCF", root: "PCF", payload: pcf_bytes() });
    let request = piv_request("propagate", &frames);

    // 3. Load the pinned module and check its SHA-256.
    let wasm = std::fs::read(wasm_path)?;
    let digest: String = Sha256::digest(&wasm).iter().map(|b| format!("{b:02x}")).collect();
    if digest != MODULE_SHA256 {
        wasmtime::bail!("module sha256 {digest}, expected {MODULE_SHA256}");
    }

    // 4. The host: a shared memory, nine WASI preview1 calls and wasi.thread-spawn. The
    // propagate path calls none of the WASI functions; fd_write forwards diagnostics to
    // stderr, the rest report EBADF. thread-spawn refuses: the module runs single-threaded.
    let mut config = Config::new();
    config.wasm_threads(true);
    config.shared_memory(true);
    let engine = Engine::new(&config)?;
    let mut store = Store::new(&engine, ());
    let memory = SharedMemory::new(&engine, MemoryType::shared(32, 32768))?;
    let mut linker: Linker<()> = Linker::new(&engine);
    linker.define(&store, "env", "memory", memory.clone())?;
    const EBADF: i32 = 8;
    let wasi = "wasi_snapshot_preview1";
    let mem = memory.clone();
    linker.func_wrap(wasi, "args_get", |_: i32, _: i32| -> i32 { 0 })?;
    linker.func_wrap(wasi, "args_sizes_get", move |argc: i32, size: i32| -> i32 {
        write(&mem, argc as usize, &0u32.to_le_bytes());
        write(&mem, size as usize, &0u32.to_le_bytes());
        0
    })?;
    linker.func_wrap(wasi, "fd_close", |_: i32| -> i32 { EBADF })?;
    linker.func_wrap(wasi, "fd_fdstat_get", |_: i32, _: i32| -> i32 { EBADF })?;
    linker.func_wrap(wasi, "fd_read", |_: i32, _: i32, _: i32, _: i32| -> i32 { EBADF })?;
    linker.func_wrap(wasi, "fd_seek", |_: i32, _: i64, _: i32, _: i32| -> i32 { EBADF })?;
    let mem = memory.clone();
    linker.func_wrap(wasi, "fd_write", move |_fd: i32, iovs: i32, count: i32, written: i32| -> i32 {
        let mut total = 0u32;
        for k in 0..count as usize {
            let ptr = u32_at(&mem, iovs as usize + 8 * k) as usize;
            let len = u32_at(&mem, iovs as usize + 8 * k + 4) as usize;
            eprint!("{}", String::from_utf8_lossy(&read(&mem, ptr, len)));
            total += len as u32;
        }
        write(&mem, written as usize, &total.to_le_bytes());
        0
    })?;
    linker.func_wrap(wasi, "proc_exit", |_: Caller<'_, ()>, code: i32| -> wasmtime::Result<()> {
        wasmtime::bail!("module exited with {code}")
    })?;
    linker.func_wrap(wasi, "sched_yield", || -> i32 { 0 })?;
    linker.func_wrap("wasi", "thread-spawn", |_: i32| -> i32 { -1 })?;
    let module = Module::new(&engine, &wasm)?;
    let instance = linker.instantiate(&mut store, &module)?;
    instance.get_typed_func::<(), ()>(&mut store, "__wasm_call_ctors")?.call(&mut store, ())?;
    let alloc = instance.get_typed_func::<i32, i32>(&mut store, "plugin_alloc")?;
    let free = instance.get_typed_func::<(i32, i32), ()>(&mut store, "plugin_free")?;
    let invoke_stream = instance.get_typed_func::<(i32, i32, i32), i32>(&mut store, "plugin_invoke_stream")?;

    // 5. Invoke through the module ABI.
    let started = Instant::now();
    let req = alloc.call(&mut store, request.len() as i32)?;
    write(&memory, req as usize, &request);
    let len_ptr = alloc.call(&mut store, 4)?;
    write(&memory, len_ptr as usize, &0u32.to_le_bytes());
    let res = invoke_stream.call(&mut store, (req, request.len() as i32, len_ptr))?;
    let len = u32_at(&memory, len_ptr as usize) as usize;
    let response_bytes = read(&memory, res as usize, len);
    free.call(&mut store, (req, request.len() as i32))?;
    free.call(&mut store, (len_ptr, 4))?;
    free.call(&mut store, (res, len as i32))?;
    let millis = started.elapsed().as_secs_f64() * 1000.0;

    // 6. Decode the $PIV response and its $OEM outputs.
    let piv = root_as_piv(&response_bytes)?;
    let response = piv.RESPONSE().ok_or_else(|| wasmtime::format_err!("the module returned no $PIV response"))?;
    if response.STATUS() != pivStatus::OK {
        wasmtime::bail!("propagate {:?}: {:?} {:?}", response.STATUS(), response.ERROR_CODE(), response.ERROR_MESSAGE());
    }
    let arena = response.PAYLOAD_ARENA().map(|v| v.bytes()).unwrap_or(&[]);
    println!("SDN-AP Rust example: module {}, runtime wasmtime {}", &digest[..12], WASMTIME_VERSION);
    let mut blob = Vec::new();
    for (k, tab) in response.OUTPUTS().into_iter().flatten().enumerate() {
        let payload = &arena[tab.OFFSET() as usize..(tab.OFFSET() + tab.SIZE()) as usize];
        blob.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        blob.extend_from_slice(payload);
        let oem = root_as_oem(payload)?;
        let block = oem.EPHEMERIS_DATA_BLOCK().unwrap().get(0);
        let lines = block.EPHEMERIS_DATA_LINES().unwrap();
        let last = lines.get(lines.len() - 1);
        let r = (last.X() * last.X() + last.Y() * last.Y() + last.Z() * last.Z()).sqrt();
        println!(
            "  {} {}: {} states {} to {}, last |r| {:.6} km",
            tab.PORT_ID().unwrap_or(""), k, lines.len(), block.START_TIME().unwrap_or(""), block.STOP_TIME().unwrap_or(""), r
        );
    }
    std::fs::create_dir_all(out_dir)?;
    let path = format!("{out_dir}/rs.oem");
    std::fs::write(&path, &blob)?;
    let blob_digest: String = Sha256::digest(&blob).iter().map(|b| format!("{b:02x}")).collect();
    println!("  wrote {path}: {} bytes, sha256 {blob_digest}, propagate {millis:.1} ms", blob.len());
    Ok(())
}

const WASMTIME_VERSION: &str = "50.0.0";

// Shared memory is read and written through its raw cells (no other thread runs here).
fn read(memory: &SharedMemory, at: usize, len: usize) -> Vec<u8> {
    memory.data()[at..at + len].iter().map(|cell| unsafe { *cell.get() }).collect()
}

fn write(memory: &SharedMemory, at: usize, bytes: &[u8]) {
    for (cell, &byte) in memory.data()[at..at + bytes.len()].iter().zip(bytes) {
        unsafe { *cell.get() = byte };
    }
}

fn u32_at(memory: &SharedMemory, at: usize) -> u32 {
    let b = read(memory, at, 4);
    u32::from_le_bytes([b[0], b[1], b[2], b[3]])
}
