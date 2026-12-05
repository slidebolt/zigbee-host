import assert from "node:assert/strict";
import test from "node:test";
import {NetworkObservationGate} from "./network-observation-gate.js";
import type {DeviceNetworkObservation} from "./types.js";

const base: DeviceNetworkObservation = {role: "end_device", address: 20781, parentId: "0xparent", relationship: "child", depth: 2, linkQuality: 116};

test("timestamp and link-quality-only observations are published at most once per refresh interval", () => {
  const gate = new NetworkObservationGate(60_000);
  assert.equal(gate.shouldEmit("0x1", {...base, lastInboundAt: "t0"}, 0), true);
  assert.equal(gate.shouldEmit("0x1", {...base, lastInboundAt: "t1", linkQuality: 112}, 1_000), false);
  assert.equal(gate.shouldEmit("0x1", {...base, lastInboundAt: "t2", linkQuality: 120}, 59_999), false);
  assert.equal(gate.shouldEmit("0x1", {...base, lastInboundAt: "t3"}, 60_000), true);
  assert.equal(gate.shouldEmit("0x1", {...base, lastInboundAt: "t4"}, 60_500), false);
});

test("structural network changes are published immediately", () => {
  const gate = new NetworkObservationGate(60_000);
  assert.equal(gate.shouldEmit("0x1", base, 0), true);
  assert.equal(gate.shouldEmit("0x1", {...base, parentId: "0xother"}, 1_000), true);
  assert.equal(gate.shouldEmit("0x1", {...base, parentId: "0xother", address: 1}, 2_000), true);
  assert.equal(gate.shouldEmit("0x1", {...base, parentId: "0xother", address: 1, lastFailure: {at: "f1", code: "timeout", phase: "send", detail: ""}}, 3_000), true);
  assert.equal(gate.shouldEmit("0x1", {...base, parentId: "0xother", address: 1, lastFailure: {at: "f1", code: "timeout", phase: "send", detail: ""}}, 4_000), false);
});

test("devices are gated independently and ids are case-insensitive", () => {
  const gate = new NetworkObservationGate(60_000);
  assert.equal(gate.shouldEmit("0xAB", base, 0), true);
  assert.equal(gate.shouldEmit("0xab", base, 1_000), false);
  assert.equal(gate.shouldEmit("0x2", base, 1_000), true);
  gate.forget("0xab");
  assert.equal(gate.shouldEmit("0xab", base, 2_000), true);
});
