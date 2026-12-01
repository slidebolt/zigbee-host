import assert from "node:assert/strict";
import {mkdtemp, readFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {NetworkObservationStore, neighborsFromLqiTable} from "./network-observations.js";

test("network observations retain address history and packet link quality across restarts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "zigbee-network-"));
  const file = path.join(root, "network-observations.json");
  const store = new NetworkObservationStore(file);
  await store.load();
  await store.observeAddress("0x1", "router", 25760, "2026-11-17T18:00:00Z");
  await store.observeInbound("0x1", "router", 26510, 147, "2026-11-17T18:01:00Z");
  await store.observeTopology("0x1", {parentId: "0x2", relationship: "child", depth: 2}, "2026-11-17T18:02:00Z");

  const restored = new NetworkObservationStore(file);
  await restored.load();
  assert.deepEqual(restored.get("0x1"), {
    role: "router", address: 26510, previousAddress: 25760, addressChangedAt: "2026-11-17T18:01:00Z",
    lastInboundAt: "2026-11-17T18:01:00Z", linkQuality: 147, linkQualityObservedAt: "2026-11-17T18:01:00Z",
    parentId: "0x2", relationship: "child", depth: 2, topologyObservedAt: "2026-11-17T18:02:00Z",
  });
  assert.doesNotMatch(await readFile(file, "utf8"), /networkKey|token|password/i);
});

test("neighbor tables name known neighbors, decode their role and relationship, and sort strongest first", () => {
  const known = new Map([[0x0000, "0xcoord"], [0x1234, "0xrouter"]]);
  const neighbors = neighborsFromLqiTable([
    {nwkAddress: 0x1234, deviceType: 1, relationship: 2, lqi: 98, depth: 1},
    {nwkAddress: 0xbeef, deviceType: 2, relationship: 1, lqi: 41, depth: 2},
    {nwkAddress: 0x0000, deviceType: 0, relationship: 0, lqi: 180, depth: 0},
    {nwkAddress: 0x0042, deviceType: 7, relationship: 7, lqi: 3, depth: 15},
  ], (address) => known.get(address));
  assert.deepEqual(neighbors, [
    {id: "0xcoord", address: 0, deviceType: "coordinator", relationship: "parent", linkQuality: 180, depth: 0},
    {id: "0xrouter", address: 0x1234, deviceType: "router", relationship: "sibling", linkQuality: 98, depth: 1},
    {id: "0xbeef", address: 0xbeef, deviceType: "end_device", relationship: "child", linkQuality: 41, depth: 2},
    {id: "0x0042", address: 0x42, deviceType: "unknown", relationship: "unknown", linkQuality: 3, depth: 15},
  ]);
});
