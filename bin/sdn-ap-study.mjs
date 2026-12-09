#!/usr/bin/env node
// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import { runStudy } from "../src/study.mjs";

const USAGE = `Usage: sdn-ap-study (--records <path> | --history <dir>) [--out <dir>] [options]

Reproduce bit-identical $OEM ephemerides, formal covariances and a SHA-256 provenance manifest
from archived $OMM, $OCM and $MOR records or a verified daily history store using wasm/sdn-ap.wasm.

Options:
  --records <path>            File or directory of archived $OMM/$OCM/$MOR records (repeatable or comma-separated)
  --history <dir>             Daily history-slice directory produced by sdn-ap-history (repeatable)
  --lookback-days <days>      Prior slice lookback days before --start when reading --history (default: 7)
  --objects <ids>             Comma-separated NORAD_CAT_ID, OBJECT_ID or ENTITY_ID filter (default: all)
  --start <iso-utc>           Output grid start time (default: earliest input epoch)
  --stop <iso-utc>            Output grid stop time (default: latest input epoch, or start + 24 h)
  --horizon-hours <hours>     Output span past start time (alternative to --stop)
  --step <seconds>            Output step size in seconds (default: 600)
  --frame <frame>             TEME, GCRF, EME2000 or ITRF (default: TEME)
  --selection <mode>          NEAREST or LATEST_BEFORE (default: NEAREST)
  --blend-window <seconds>    Handover blend window in seconds (default: 3600)
  --blend-shape <shape>       SMOOTHSTEP or HERMITE (default: SMOOTHSTEP)
  --max-sets-per-object <n>   Per-object epoch store cap, 0 = unbounded (default: 0)
  --cache-days <days>         Epoch aging window in days, 0 = keep all epochs (default: 0)
  --lane <browser|wasmedge>   Execution lane (default: browser)
  --out <dir>                 Output directory for oem/*.oem and manifest.json
  --help                      Show this help
`;

function parseArgs(argv) {
  const opts = { records: [], historyDirs: [], objects: [] };
  const take = (i, flag) => {
    if (i + 1 >= argv.length) throw new Error(`missing value for ${flag}`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
      return opts;
    }
    const splitList = (v) => v.split(",").map((s) => s.trim()).filter(Boolean);
    switch (arg) {
      case "--records": opts.records.push(...splitList(take(i++, arg))); break;
      case "--history": opts.historyDirs.push(...splitList(take(i++, arg))); break;
      case "--lookback-days": opts.lookbackDays = Number(take(i++, arg)); break;
      case "--objects": opts.objects.push(...splitList(take(i++, arg))); break;
      case "--start": opts.start = take(i++, arg); break;
      case "--stop": opts.stop = take(i++, arg); break;
      case "--horizon-hours": opts.horizonHours = Number(take(i++, arg)); break;
      case "--step": opts.stepSeconds = Number(take(i++, arg)); break;
      case "--frame": opts.frame = take(i++, arg); break;
      case "--selection": opts.selection = take(i++, arg); break;
      case "--blend-window": opts.blendWindowSeconds = Number(take(i++, arg)); break;
      case "--blend-shape": opts.blendShape = take(i++, arg); break;
      case "--max-sets-per-object": opts.maxSetsPerObject = Number(take(i++, arg)); break;
      case "--cache-days": opts.cacheDays = Number(take(i++, arg)); break;
      case "--lane": opts.lane = take(i++, arg); break;
      case "--out": opts.outDir = take(i++, arg); break;
      default:
        throw new Error(`unknown option ${arg}`);
    }
  }
  return opts;
}

try {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  const result = await runStudy(opts);
  process.stdout.write(JSON.stringify({
    manifestSha256: result.manifestSha256,
    outputsSha256: result.manifest.outputs.outputsSha256,
    outputs: result.manifest.outputs.count,
    states: result.manifest.outputs.states,
    covarianceLines: result.manifest.outputs.covarianceLines,
    outDir: opts.outDir ?? null,
  }) + "\n");
} catch (error) {
  process.stderr.write(`sdn-ap-study: ${error.message}\n`);
  process.exit(1);
}
