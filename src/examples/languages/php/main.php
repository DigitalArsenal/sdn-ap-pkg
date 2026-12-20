<?php
// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// SDN-AP from PHP. Builds three $OCM element sets and a $PCF configuration with
// the Space Data Standards PHP binding, wraps them in a $PIV invoke request,
// runs the module's `propagate` method through the module ABI (plugin_alloc,
// plugin_invoke_stream, plugin_free) on WasmEdge through PHP FFI and its C API,
// and decodes the $OEM ephemerides it returns.
//
//   php main.php [module.wasm] [out-dir]
//
// Writes <out-dir>/php.oem: every $OEM the module returned, in order, each as a
// size-prefixed FlatBuffer (a little-endian uint32 length, then the bytes).

use Google\FlatBuffers\ByteBuffer;
use Google\FlatBuffers\FlatbufferBuilder;

// SDN-AP 0.7.27, the loadable module (its signed file, the dist of the modules repository, is SHA-256 86d672f44fc59ba4390896c8fca6ef5d003799974af492a984b11e982e7ae4c8).
const MODULE_SHA256 = '6fce59106facf4456ff62386184170526cac3ec0523765a69e2cd2db9777f321';
$wasmPath = $argv[1] ?? __DIR__ . '/../module/sdn-ap.wasm';
$outDir = $argv[2] ?? __DIR__ . '/../out';

// The FlatBuffers runtime (wasm-v26.1.38, 25.12.19) PHP runtime and the SDS binding. The binding repeats each
// included table in every standard's directory (identical files); the first one loads.
$flatbuffers = getenv('FLATBUFFERS_DIR') ?: __DIR__ . '/../.cache/flatbuffers-wasm-v26.1.38';
foreach (['Constants', 'ByteBuffer', 'FlatbufferBuilder', 'Table', 'Struct'] as $file) require_once "$flatbuffers/php/$file.php";
spl_autoload_register(function (string $class) {
    foreach (glob(__DIR__ . "/sds/*/$class.php") as $file) { require_once $file; return; }
});

// 1. Inputs: three synthetic element sets and one configuration.
// NORAD id, name, theory, mean motion (rev/day), e, i, RAAN, arg of perigee, mean anomaly (deg), then the theory's
// drag terms: SGP4XP BTERM and AGOM (m^2/kg); SGP4 BSTAR (1/earth radii) and MEAN_MOTION_DDOT (rev/day^3)
$sets = [
    [90001, 'SDN-AP EXAMPLE LEO', meanElementSource::SGP4XP, 15.2, 0.001, 51.6, 120.0, 90.0, 30.0, 0.01, 0.01],
    [90002, 'SDN-AP EXAMPLE GEO', meanElementSource::SGP4XP, 1.0027, 0.0003, 0.05, 80.0, 10.0, 200.0, 0.001, 0.02],
    [90003, 'SDN-AP EXAMPLE HEO', meanElementSource::SGP4, 2.006, 0.72, 63.4, 30.0, 270.0, 10.0, 0.00001, 0.0],
];
const EPOCH = '2026-10-20T12:00:00.000000';

// One $OCM per set, its whole input: the mean elements with their theory written, the forces the theory flies
// (SGP4XP: Jacchia 1970 on the theory's own flux model, no density correction, no gravity terms, EGM-96, Brouwer mean
// motion; SGP4: WGS-72, BSTAR drag with no drag weather, Kozai mean motion), the NORAD number, TEME of date.
function ocmBytes(array $s): string
{
    [$norad, $name, $theory, $n, $e, $i, $raan, $argp, $ma, $drag, $dragRate] = $s;
    $xp = $theory === meanElementSource::SGP4XP;
    $b = new FlatbufferBuilder(1024);
    $epoch = $b->createString(EPOCH);
    OCMMeanElements::startOCMMeanElements($b);
    OCMMeanElements::addMEAN_ELEMENT_THEORY($b, $theory);
    OCMMeanElements::addEPOCH($b, $epoch);
    OCMMeanElements::addMEAN_MOTION($b, $n);
    OCMMeanElements::addECCENTRICITY($b, $e);
    OCMMeanElements::addINCLINATION($b, $i);
    OCMMeanElements::addRA_OF_ASC_NODE($b, $raan);
    OCMMeanElements::addARG_OF_PERICENTER($b, $argp);
    OCMMeanElements::addMEAN_ANOMALY($b, $ma);
    if ($xp) {
        OCMMeanElements::addBTERM($b, $drag);
        OCMMeanElements::addAGOM($b, $dragRate);
    } else {
        OCMMeanElements::addBSTAR($b, $drag);
        OCMMeanElements::addMEAN_MOTION_DDOT($b, $dragRate);
    }
    $meanElements = OCMMeanElements::endOCMMeanElements($b);
    $atmosphere = $xp ? ATM::createATM($b, AtmosphericModelFamily::JXX, 1970) : 0;
    $gravity = $b->createString($xp ? 'EGM-96' : 'WGS-72');
    Perturbations::startPerturbations($b);
    if ($xp) {
        Perturbations::addATMOSPHERIC_MODEL($b, $atmosphere);
        Perturbations::addWEATHER_SOURCE($b, pcfWeatherSource::THEORY_FLUX_MODEL);
        Perturbations::addDENSITY_CORRECTION($b, pcfDensityCorrection::NONE);
        Perturbations::addMAXIMUM_TESSERAL_DEGREE($b, 0);
        Perturbations::addMAXIMUM_ZONAL_DEGREE($b, 0);
    } else {
        Perturbations::addWEATHER_SOURCE($b, pcfWeatherSource::NONE);
    }
    Perturbations::addGRAVITY_MODEL($b, $gravity);
    $perturbations = Perturbations::endPerturbations($b);
    $objectName = $b->createString($name);
    Metadata::startMetadata($b);
    Metadata::addOBJECT_NAME($b, $objectName);
    Metadata::addNORAD_CAT_ID($b, $norad);
    $metadata = Metadata::endMetadata($b);
    $teme = CelestialFrameWrapper::createCelestialFrameWrapper($b, CelestialFrame::TEMEOFDATE);
    RFM::startRFM($b);
    RFM::addREFERENCE_FRAME_type($b, RFMUnion::CelestialFrameWrapper);
    RFM::addREFERENCE_FRAME($b, $teme);
    $frame = RFM::endRFM($b);
    $averaging = $b->createString($xp ? 'BROUWER' : 'KOZAI');
    OCM::startOCM($b);
    OCM::addMETADATA($b, $metadata);
    OCM::addPERTURBATIONS($b, $perturbations);
    OCM::addTRAJ_REF_FRAME($b, $frame);
    OCM::addORB_AVERAGING($b, $averaging);
    OCM::addMEAN_ELEMENTS($b, $meanElements);
    OCM::finishOCMBuffer($b, OCM::endOCM($b));
    return $b->sizedByteArray();
}

// THEORY UNSPECIFIED: each set runs under its own MEAN_ELEMENT_THEORY. One day from each
// epoch (the default span) at 600 s steps, in TEME. No FORCES: each record states its own.
function pcfBytes(): string
{
    $b = new FlatbufferBuilder(256);
    $id = $b->createString('sdn-ap-example');
    PCFOutput::startPCFOutput($b);
    PCFOutput::addFRAME($b, pcfOutputFrame::TEME);
    PCFOutput::addSTEP_SECONDS($b, 600.0);
    $output = PCFOutput::endPCFOutput($b);
    PCF::startPCF($b);
    PCF::addCONFIGURATION_ID($b, $id);
    PCF::addTHEORY($b, pcfTheory::UNSPECIFIED);
    PCF::addOUTPUT($b, $output);
    PCF::finishPCFBuffer($b, PCF::endPCF($b));
    return $b->sizedByteArray();
}

// 2. The $PIV request: one TAB frame per input, the payloads in one arena, each on an
// 8-byte boundary (the arena itself is 8-aligned, so every payload is too).
const ALIGN = 8;
function roundUp(int $n): int { return intdiv($n + ALIGN - 1, ALIGN) * ALIGN; }

function pivRequest(string $method, array $frames): string
{
    $b = new FlatbufferBuilder(4096);
    $offsets = [];
    $size = 0;
    foreach ($frames as $f) {
        $offsets[] = roundUp($size);
        $size = end($offsets) + strlen($f[4]);
    }
    $arena = str_repeat("\0", roundUp($size));
    foreach ($frames as $k => $f) $arena = substr_replace($arena, $f[4], $offsets[$k], strlen($f[4]));
    $b->startVector(1, strlen($arena), ALIGN);
    for ($k = strlen($arena) - 1; $k >= 0; $k--) $b->putByte(ord($arena[$k]));
    $arenaVector = $b->endVector();
    $tabs = [];
    foreach ($frames as $k => [$port, $schema, $ident, $root, $payload]) {
        $portS = $b->createString($port);
        $schemaS = $b->createString($schema);
        $identS = $b->createString($ident);
        $rootS = $b->createString($root);
        FlatBufferTypeRef::startFlatBufferTypeRef($b);
        FlatBufferTypeRef::addSCHEMA_NAME($b, $schemaS);
        FlatBufferTypeRef::addFILE_IDENTIFIER($b, $identS);
        FlatBufferTypeRef::addROOT_TYPE($b, $rootS);
        FlatBufferTypeRef::addWIRE_FORMAT($b, payloadWireFormat::FLATBUFFER);
        $typeRef = FlatBufferTypeRef::endFlatBufferTypeRef($b);
        TAB::startTAB($b);
        TAB::addOFFSET($b, $offsets[$k]);
        TAB::addSIZE($b, strlen($payload));
        TAB::addALIGNMENT($b, ALIGN);
        TAB::addWIRE_FORMAT($b, payloadWireFormat::FLATBUFFER);
        TAB::addTYPE_REF($b, $typeRef);
        TAB::addPORT_ID($b, $portS);
        $tabs[] = TAB::endTAB($b);
    }
    $inputs = PIVRequest::createINPUTSVector($b, $tabs);
    $methodId = $b->createString($method);
    PIVRequest::startPIVRequest($b);
    PIVRequest::addMETHOD_ID($b, $methodId);
    PIVRequest::addINPUTS($b, $inputs);
    PIVRequest::addPAYLOAD_ARENA($b, $arenaVector);
    $request = PIVRequest::endPIVRequest($b);
    PIV::startPIV($b);
    PIV::addREQUEST($b, $request);
    PIV::finishPIVBuffer($b, PIV::endPIV($b));
    return $b->sizedByteArray();
}

$frames = array_map(fn($s) => ['ocm', 'OCM.fbs', '$OCM', 'OCM', ocmBytes($s)], $sets);
$frames[] = ['configuration', 'PCF.fbs', '$PCF', 'PCF', pcfBytes()];
$request = pivRequest('propagate', $frames);

// 3. Load the pinned module and check its SHA-256.
$wasm = file_get_contents($wasmPath);
$digest = hash('sha256', $wasm);
if ($digest !== MODULE_SHA256) { fwrite(STDERR, "module sha256 $digest, expected " . MODULE_SHA256 . "\n"); exit(1); }

// 4. The host: WasmEdge's C API through FFI. A shared memory, nine WASI preview1 calls and
// wasi.thread-spawn. The propagate path calls none of the WASI functions; fd_write forwards
// diagnostics to stderr, the rest report EBADF. thread-spawn refuses: the module runs
// single-threaded. WasmEdge_Result (one uint32_t) is declared as uint32_t, and
// WasmEdge_Value (a uint128_t value and its type, 32 bytes) by its layout.
$wasmedge = getenv('WASMEDGE_DIR') ?: getenv('HOME') . '/.wasmedge';
$lib = "$wasmedge/lib/" . (PHP_OS_FAMILY === 'Darwin' ? 'libwasmedge.dylib' : 'libwasmedge.so');
$we = FFI::cdef(<<<'C'
typedef struct { uint32_t Length; const char *Buf; } WasmEdge_String;
typedef struct { bool HasMax; bool Shared; uint32_t Min; uint32_t Max; } WasmEdge_Limit;
typedef struct { uint8_t Data[8]; } WasmEdge_ValType;
typedef struct { uint64_t Lo; uint64_t Hi; WasmEdge_ValType Type; uint64_t Padding; } WasmEdge_Value;
typedef uint32_t (*WasmEdge_HostFunc_t)(void *Data, const void *Frame, const WasmEdge_Value *Params, WasmEdge_Value *Returns);
const char *WasmEdge_VersionGet(void);
void *WasmEdge_ConfigureCreate(void);
void WasmEdge_ConfigureAddProposal(void *Conf, int Proposal);
void *WasmEdge_LoaderCreate(void *Conf);
uint32_t WasmEdge_LoaderParseFromBuffer(void *Loader, void **Module, const char *Buf, uint32_t Size);
void *WasmEdge_ValidatorCreate(void *Conf);
uint32_t WasmEdge_ValidatorValidate(void *Validator, const void *Module);
void *WasmEdge_ExecutorCreate(void *Conf, void *Stat);
void *WasmEdge_StoreCreate(void);
WasmEdge_String WasmEdge_StringCreateByCString(const char *Str);
void *WasmEdge_ModuleInstanceCreate(WasmEdge_String Name);
void *WasmEdge_MemoryTypeCreate(WasmEdge_Limit Limit);
void *WasmEdge_MemoryInstanceCreate(void *Type);
uint8_t *WasmEdge_MemoryInstanceGetPointer(void *Memory, uint32_t Offset, uint32_t Length);
void *WasmEdge_CallingFrameGetMemoryInstance(const void *Frame, uint32_t Index);
void WasmEdge_ModuleInstanceAddMemory(void *Module, WasmEdge_String Name, void *Memory);
WasmEdge_ValType WasmEdge_ValTypeGenI32(void);
WasmEdge_ValType WasmEdge_ValTypeGenI64(void);
void *WasmEdge_FunctionTypeCreate(const WasmEdge_ValType *Params, uint32_t ParamLen, const WasmEdge_ValType *Returns, uint32_t ReturnLen);
void *WasmEdge_FunctionInstanceCreate(void *Type, WasmEdge_HostFunc_t Func, void *Data, uint64_t Cost);
void WasmEdge_ModuleInstanceAddFunction(void *Module, WasmEdge_String Name, void *Func);
uint32_t WasmEdge_ExecutorRegisterImport(void *Exec, void *Store, const void *Module);
uint32_t WasmEdge_ExecutorInstantiate(void *Exec, void **Instance, void *Store, const void *Module);
void *WasmEdge_ModuleInstanceFindFunction(const void *Instance, WasmEdge_String Name);
const void *WasmEdge_FunctionInstanceGetFunctionType(const void *Func);
uint32_t WasmEdge_FunctionTypeGetReturnsLength(const void *Type);
uint32_t WasmEdge_ExecutorInvoke(void *Exec, const void *Func, const WasmEdge_Value *Params, uint32_t ParamLen, WasmEdge_Value *Returns, uint32_t ReturnLen);
const char *WasmEdge_ResultGetMessage(uint32_t Result);
C, $lib);

function check(FFI $we, int $result, string $what): void
{
    if ($result !== 0) throw new RuntimeException("$what: " . $we->WasmEdge_ResultGetMessage($result));
}

$conf = $we->WasmEdge_ConfigureCreate();
$we->WasmEdge_ConfigureAddProposal($conf, 16); // WasmEdge_Proposal_Threads
$loader = $we->WasmEdge_LoaderCreate($conf);
$validator = $we->WasmEdge_ValidatorCreate($conf);
$exec = $we->WasmEdge_ExecutorCreate($conf, null);
$store = $we->WasmEdge_StoreCreate();
$ast = $we->new('void *');
check($we, $we->WasmEdge_LoaderParseFromBuffer($loader, FFI::addr($ast), $wasm, strlen($wasm)), 'parse');
check($we, $we->WasmEdge_ValidatorValidate($validator, $ast), 'validate');

$name = fn(string $s) => $we->WasmEdge_StringCreateByCString($s);
$env = $we->WasmEdge_ModuleInstanceCreate($name('env'));
$limit = $we->new('WasmEdge_Limit');
$limit->HasMax = true;
$limit->Shared = true;
$limit->Min = 32;
$limit->Max = 32768;
$memory = $we->WasmEdge_MemoryInstanceCreate($we->WasmEdge_MemoryTypeCreate($limit));
$we->WasmEdge_ModuleInstanceAddMemory($env, $name('memory'), $memory);
check($we, $we->WasmEdge_ExecutorRegisterImport($exec, $store, $env), 'register env');

$i32 = $we->WasmEdge_ValTypeGenI32();
$i64 = $we->WasmEdge_ValTypeGenI64();
$at = fn($frame, int $offset, int $length) => $we->WasmEdge_MemoryInstanceGetPointer($we->WasmEdge_CallingFrameGetMemoryInstance($frame, 0), $offset, $length);
$putU32 = function ($frame, int $offset, int $value) use ($at) { FFI::memcpy($at($frame, $offset, 4), pack('V', $value), 4); };
$getU32 = fn($frame, int $offset) => unpack('V', FFI::string($at($frame, $offset, 4), 4))[1];
$ret = function ($returns, int $value) use ($i32) {
    $returns[0]->Lo = $value & 0xffffffff;
    $returns[0]->Hi = 0;
    $returns[0]->Type = $i32;
    return 0;
};
$keepAlive = [];
$add = function ($module, string $fname, array $params, array $results, callable $fn) use ($we, $name, &$keepAlive) {
    $p = $we->new('WasmEdge_ValType[' . max(1, count($params)) . ']');
    foreach ($params as $k => $t) $p[$k] = $t;
    $r = $we->new('WasmEdge_ValType[' . max(1, count($results)) . ']');
    foreach ($results as $k => $t) $r[$k] = $t;
    $type = $we->WasmEdge_FunctionTypeCreate($p, count($params), $r, count($results));
    $keepAlive[] = $fn;
    $we->WasmEdge_ModuleInstanceAddFunction($module, $name($fname), $we->WasmEdge_FunctionInstanceCreate($type, $fn, null, 0));
};
const EBADF = 8;
$wasi = $we->WasmEdge_ModuleInstanceCreate($name('wasi_snapshot_preview1'));
$add($wasi, 'args_get', [$i32, $i32], [$i32], fn($d, $f, $a, $r) => $ret($r, 0));
$add($wasi, 'args_sizes_get', [$i32, $i32], [$i32], function ($d, $f, $a, $r) use ($ret, $putU32) {
    $putU32($f, $a[0]->Lo, 0);
    $putU32($f, $a[1]->Lo, 0);
    return $ret($r, 0);
});
$add($wasi, 'fd_close', [$i32], [$i32], fn($d, $f, $a, $r) => $ret($r, EBADF));
$add($wasi, 'fd_fdstat_get', [$i32, $i32], [$i32], fn($d, $f, $a, $r) => $ret($r, EBADF));
$add($wasi, 'fd_read', [$i32, $i32, $i32, $i32], [$i32], fn($d, $f, $a, $r) => $ret($r, EBADF));
$add($wasi, 'fd_seek', [$i32, $i64, $i32, $i32], [$i32], fn($d, $f, $a, $r) => $ret($r, EBADF));
$add($wasi, 'fd_write', [$i32, $i32, $i32, $i32], [$i32], function ($d, $f, $a, $r) use ($ret, $at, $putU32, $getU32) {
    $total = 0;
    for ($k = 0; $k < $a[2]->Lo; $k++) {
        $ptr = $getU32($f, $a[1]->Lo + 8 * $k);
        $len = $getU32($f, $a[1]->Lo + 8 * $k + 4);
        fwrite(STDERR, FFI::string($at($f, $ptr, $len), $len));
        $total += $len;
    }
    $putU32($f, $a[3]->Lo, $total);
    return $ret($r, 0);
});
$add($wasi, 'proc_exit', [$i32], [], function ($d, $f, $a, $r) {
    fwrite(STDERR, "module exited with {$a[0]->Lo}\n");
    return 1; // WasmEdge_Result_Terminate
});
$add($wasi, 'sched_yield', [], [$i32], fn($d, $f, $a, $r) => $ret($r, 0));
check($we, $we->WasmEdge_ExecutorRegisterImport($exec, $store, $wasi), 'register wasi_snapshot_preview1');
$threads = $we->WasmEdge_ModuleInstanceCreate($name('wasi'));
$add($threads, 'thread-spawn', [$i32], [$i32], fn($d, $f, $a, $r) => $ret($r, -1));
check($we, $we->WasmEdge_ExecutorRegisterImport($exec, $store, $threads), 'register wasi');

$instance = $we->new('void *');
check($we, $we->WasmEdge_ExecutorInstantiate($exec, FFI::addr($instance), $store, $ast), 'instantiate');
$call = function (string $fname, int ...$args) use ($we, $exec, $instance, $name, $i32) {
    $fn = $we->WasmEdge_ModuleInstanceFindFunction($instance, $name($fname));
    if ($fn === null) throw new RuntimeException("no export $fname");
    $params = $we->new('WasmEdge_Value[' . max(1, count($args)) . ']');
    foreach ($args as $k => $v) { $params[$k]->Lo = $v & 0xffffffff; $params[$k]->Type = $i32; }
    $returns = $we->new('WasmEdge_Value[1]');
    $count = $we->WasmEdge_FunctionTypeGetReturnsLength($we->WasmEdge_FunctionInstanceGetFunctionType($fn));
    check($we, $we->WasmEdge_ExecutorInvoke($exec, $fn, $params, count($args), $returns, $count), $fname);
    return $count > 0 ? $returns[0]->Lo & 0xffffffff : 0;
};
$read = fn(int $offset, int $length) => FFI::string($we->WasmEdge_MemoryInstanceGetPointer($memory, $offset, $length), $length);
$write = fn(int $offset, string $bytes) => FFI::memcpy($we->WasmEdge_MemoryInstanceGetPointer($memory, $offset, strlen($bytes)), $bytes, strlen($bytes));
$call('__wasm_call_ctors'); // constructors, without main: the direct invoke surface

// 5. Invoke through the module ABI.
$started = hrtime(true);
$req = $call('plugin_alloc', strlen($request));
$write($req, $request);
$lenPtr = $call('plugin_alloc', 4);
$write($lenPtr, pack('V', 0));
$res = $call('plugin_invoke_stream', $req, strlen($request), $lenPtr);
$len = unpack('V', $read($lenPtr, 4))[1];
$responseBytes = $read($res, $len);
$call('plugin_free', $req, strlen($request));
$call('plugin_free', $lenPtr, 4);
$call('plugin_free', $res, $len);
$millis = (hrtime(true) - $started) / 1e6;

// 6. Decode the $PIV response and its $OEM outputs.
$responseBuffer = ByteBuffer::wrap($responseBytes);
if (!PIV::PIVBufferHasIdentifier($responseBuffer)) throw new RuntimeException('the response is not a $PIV record');
$response = PIV::getRootAsPIV($responseBuffer)->getRESPONSE();
if ($response->getSTATUS() !== pivStatus::OK) {
    fwrite(STDERR, 'propagate ' . pivStatus::Name($response->getSTATUS()) . ': ' . $response->getERROR_CODE() . ' ' . $response->getERROR_MESSAGE() . "\n");
    exit(1);
}
$arena = $response->getPAYLOAD_ARENABytes();
printf("SDN-AP PHP example: module %s, runtime WasmEdge %s (C API through FFI, PHP %s)\n", substr($digest, 0, 12), $we->WasmEdge_VersionGet(), PHP_VERSION);
$blob = '';
for ($k = 0; $k < $response->getOUTPUTSLength(); $k++) {
    $tab = $response->getOUTPUTS($k);
    $payload = substr($arena, $tab->getOFFSET(), $tab->getSIZE());
    $blob .= pack('V', strlen($payload)) . $payload;
    $block = OEM::getRootAsOEM(ByteBuffer::wrap($payload))->getEPHEMERIS_DATA_BLOCK(0);
    $n = $block->getEPHEMERIS_DATA_LINESLength();
    $last = $block->getEPHEMERIS_DATA_LINES($n - 1);
    $r = sqrt($last->getX() ** 2 + $last->getY() ** 2 + $last->getZ() ** 2);
    printf("  %s %d: %d states %s to %s, last |r| %.6f km\n", $tab->getPORT_ID(), $k, $n, $block->getSTART_TIME(), $block->getSTOP_TIME(), $r);
}
@mkdir($outDir, 0777, true);
$path = "$outDir/php.oem";
file_put_contents($path, $blob);
printf("  wrote %s: %d bytes, sha256 %s, propagate %.1f ms\n", $path, strlen($blob), hash('sha256', $blob), $millis);
