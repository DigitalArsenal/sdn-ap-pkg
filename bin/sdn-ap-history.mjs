#!/usr/bin/env node
// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import fs from "node:fs/promises";
import path from "node:path";
import { sizePrefix } from "../src/frames.mjs";
import { buildHistorySlices, readHistorySlices, verifyHistorySlices } from "../src/history.mjs";

const USAGE = `Usage: sdn-ap-history <build|query|verify> [options]

Build, verify and query deterministic daily $OCM/$MOR history slices and SHA-256 index manifests.

Commands:
  build   --records <path> --out <dir> [--objects <ids>] [--start <iso>] [--stop <iso>] [--covariance keep|strip] [--lane browser|wasmedge]
  query   --history <dir> [--objects <ids>] [--start <iso>] [--stop <iso>] [--lookback-days <n>] [--out <file>]
  verify  --history <dir>
`;

function parseArgs(argv) {
  const cmd = argv[0];
  if (!cmd || cmd === "--help" || cmd === "-h") return { help: true };
  if (!["build", "query", "verify"].includes(cmd)) {
    throw new Error(`unknown command ${cmd}`);
  }
  const opts = { cmd, records: [], objects: [] };
  const take = (i, flag) => {
    if (i + 1 >= argv.length) throw new Error(`missing value for ${flag}`);
    return argv[i + 1];
  };
  const splitList = (v) => v.split(",").map((s) => s.trim()).filter(Boolean);
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { help: true };
    switch (arg) {
      case "--records": opts.records.push(...splitList(take(i++, arg))); break;
      case "--history": opts.historyDir = take(i++, arg); break;
      case "--objects": opts.objects.push(...splitList(take(i++, arg))); break;
      case "--start": opts.start = take(i++, arg); break;
      case "--stop": opts.stop = take(i++, arg); break;
      case "--lookback-days": opts.lookbackDays = Number(take(i++, arg)); break;
      case "--covariance": opts.covariance = take(i++, arg); break;
      case "--lane": opts.lane = take(i++, arg); break;
      case "--out": opts.out = take(i++, arg); break;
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
  if (opts.cmd === "build") {
    const res = await buildHistorySlices({
      records: opts.records,
      outDir: opts.out,
      objects: opts.objects,
      start: opts.start,
      stop: opts.stop,
      covariance: opts.covariance,
      lane: opts.lane,
    });
    process.stdout.write(JSON.stringify({
      schema: res.manifest.schema,
      manifestSha256: res.manifestSha256,
      slicesSha256: res.manifest.slicesSha256,
      days: res.manifest.days.length,
      records: res.manifest.totalRecords,
      objects: res.manifest.objects.length,
      minEpoch: res.manifest.minEpoch,
      maxEpoch: res.manifest.maxEpoch,
      outDir: res.outDir,
    }) + "\n");
  } else if (opts.cmd === "verify") {
    const res = await verifyHistorySlices({ historyDir: opts.historyDir });
    process.stdout.write(JSON.stringify({
      verified: true,
      manifestSha256: res.manifestSha256,
      slicesSha256: res.manifest.slicesSha256,
      days: res.manifest.days.length,
      records: res.manifest.totalRecords,
    }) + "\n");
  } else if (opts.cmd === "query") {
    const res = await readHistorySlices({
      historyDir: opts.historyDir,
      objects: opts.objects,
      start: opts.start,
      stop: opts.stop,
      lookbackDays: opts.lookbackDays,
    });
    if (opts.out) {
      await fs.mkdir(path.dirname(opts.out), { recursive: true });
      await fs.writeFile(opts.out, sizePrefix(res.records.map((r) => r.bytes)));
    }
    process.stdout.write(JSON.stringify({
      manifestSha256: res.manifestSha256,
      selectedDays: res.selectedDays.map((d) => ({ date: d.date, sha256: d.sha256, recordCount: d.recordCount })),
      records: res.records.length,
      out: opts.out ?? null,
    }) + "\n");
  }
} catch (error) {
  process.stderr.write(`sdn-ap-history: ${error.message}\n`);
  process.exit(1);
}
