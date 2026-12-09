// Copyright 2026 Edgesource Corporation
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// The module call envelope the harness shares: a typed port payload, the status check that names a refusal, the
// payloads of an output port. Bytes only.

/// The port type of a FlatBuffer standard: `code` is its three-letter file identifier ("OMM", "PCF", "PRW").
export const type = (code) => ({ schemaName: `${code}.fbs`, fileIdentifier: `$${code}`, rootTypeName: code, wireFormat: "flatbuffer" });
export const typed = (portId, code, payload) => ({ portId, typeRef: type(code), payload });

/// A module's refusal comes back by name: `what: status N <errorCode> <errorMessage>`.
export function check(result, what) {
  if ((result.statusCode ?? 0) !== 0) throw new Error(`${what}: status ${result.statusCode} ${result.errorCode ?? ""} ${result.errorMessage ?? ""}`.trim());
  return result;
}
export const payloads = (result, port) => result.outputs.filter((o) => o.portId === port).map((o) => new Uint8Array(o.payload));
export const sameBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

/// A record for an input port of `call` (an entry of CALLS), typed as the table says; a port the call does not declare is refused.
export function sendPort(call, portId, payload) {
  const code = call.inputs[portId];
  if (!code) throw new Error(`${call.methodId} declares no input port ${portId}`);
  return typed(portId, code, payload);
}
/// The records a module returned on an output port of `call`; a port the call does not declare is refused.
export function received(result, call, portId) {
  if (!(portId in call.outputs)) throw new Error(`${call.methodId} declares no output port ${portId}`);
  return payloads(result, portId);
}
