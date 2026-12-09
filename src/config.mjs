// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// Configuration travels as one $PCF FlatBuffer (SDS 1.271.0). The harness reads its settings from the $PCF's
// EPOCH_STORE table (cache days, selection, blend window and shape) and passes the same $PCF to SDN-AP.
import * as flatbuffers from "flatbuffers";
import { PCF, PCFT } from "spacedatastandards.org/lib/js/PCF/PCF.js";
import { PCFEpochStoreT } from "spacedatastandards.org/lib/js/PCF/PCFEpochStore.js";
import { PCFOutputT } from "spacedatastandards.org/lib/js/PCF/PCFOutput.js";
import { pcfBlendShape } from "spacedatastandards.org/lib/js/PCF/pcfBlendShape.js";
import { pcfEpochSelection } from "spacedatastandards.org/lib/js/PCF/pcfEpochSelection.js";
import { pcfOutputFrame } from "spacedatastandards.org/lib/js/PCF/pcfOutputFrame.js";
import { pcfTheory } from "spacedatastandards.org/lib/js/PCF/pcfTheory.js";

/// A $PCF with an EPOCH_STORE table and an OUTPUT table. Every field is optional and falls back to the schema's default.
///   cacheDays (7), maxSetsPerObject (0), selection ("NEAREST" | "LATEST_BEFORE"), blendWindowSeconds (3600),
///   blendShape ("SMOOTHSTEP" | "HERMITE"), theory (the theory SDN-AP runs: "UNSPECIFIED" = each set under its own),
///   frame ("TEME"), stepSeconds (600).
export function buildConfiguration({ cacheDays, maxSetsPerObject, selection, blendWindowSeconds, blendShape, theory = "UNSPECIFIED", frame = "TEME", stepSeconds = 600, maxStates = 500000 } = {}) {
  const pick = (table, name, what) => { if (!(name in table)) throw new Error(`unknown ${what} ${name}`); return table[name]; };
  const store = new PCFEpochStoreT();
  if (cacheDays !== undefined) store.CACHE_DAYS = cacheDays;
  if (maxSetsPerObject !== undefined) store.MAX_SETS_PER_OBJECT = maxSetsPerObject;
  if (selection !== undefined) store.SELECTION = pick(pcfEpochSelection, selection, "selection");
  if (blendWindowSeconds !== undefined) store.BLEND_WINDOW_SECONDS = blendWindowSeconds;
  if (blendShape !== undefined) store.BLEND_SHAPE = pick(pcfBlendShape, blendShape, "blend shape");
  const c = new PCFT();
  c.CONFIGURATION_ID = "sdn-ap-harness";
  c.THEORY = pick(pcfTheory, theory, "theory");
  c.EPOCH_STORE = store;
  c.OUTPUT = Object.assign(new PCFOutputT(), { FRAME: pick(pcfOutputFrame, frame, "frame"), STEP_SECONDS: stepSeconds, MAXIMUM_STATES: maxStates });
  const b = new flatbuffers.Builder(256);
  PCF.finishPCFBuffer(b, c.pack(b));
  return b.asUint8Array();
}

/// What the harness reads from a $PCF.
export function readConfiguration(bytes) {
  const c = PCF.getRootAsPCF(new flatbuffers.ByteBuffer(bytes)).unpack();
  const store = c.EPOCH_STORE ?? new PCFEpochStoreT();
  const output = c.OUTPUT ?? new PCFOutputT();
  return { cacheDays: store.CACHE_DAYS, maxSetsPerObject: store.MAX_SETS_PER_OBJECT, selection: pcfEpochSelection[store.SELECTION], blendWindowSeconds: store.BLEND_WINDOW_SECONDS, blendShape: pcfBlendShape[store.BLEND_SHAPE], theory: pcfTheory[c.THEORY],
    frame: pcfOutputFrame[output.FRAME], stepSeconds: output.STEP_SECONDS };
}
