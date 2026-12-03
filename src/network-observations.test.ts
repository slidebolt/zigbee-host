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

test("neighbor tables name neighbors by reported IEEE address and flag stale or unknown addresses", () => {
  const byAddress = new Map([[0x653e, "0xb0ce181400034616"], [0x1111, "0xreused"]]);
  const hostAddresses = new Map([["0xb0ce181400034616", 0x653e], ["0x00124b0030c3081a", 0x1111]]);
  const neighbors = neighborsFromLqiTable([
    // A known bulb that rejoined at a new address: named by IEEE, stale host address flagged.
    {eui64: "0xB0CE181400034616", nwkAddress: 0xa6ef, deviceType: 2, relationship: 1, lqi: 170, depth: 2},
    // A reused 16-bit address must not be credited to the device that used to have it.
    {eui64: "0x00124b0030c3081a", nwkAddress: 0x1111, deviceType: 1, relationship: 2, lqi: 90, depth: 1},
    // An IEEE address zigbee-host does not know.
    {eui64: "0x1234567890abcdef", nwkAddress: 0x2222, deviceType: 2, relationship: 1, lqi: 50, depth: 2},
    // The router did not know the IEEE address: fall back to the 16-bit address.
    {eui64: "0xffffffffffffffff", nwkAddress: 0x653e, deviceType: 2, relationship: 1, lqi: 10, depth: 2},
  ], (address) => byAddress.get(address), (ieee) => hostAddresses.get(ieee));
  assert.deepEqual(neighbors, [
    {id: "0xb0ce181400034616", address: 0xa6ef, deviceType: "end_device", relationship: "child", linkQuality: 170, depth: 2, hostAddress: 0x653e},
    {id: "0x00124b0030c3081a", address: 0x1111, deviceType: "router", relationship: "sibling", linkQuality: 90, depth: 1},
    {id: "0x1234567890abcdef", address: 0x2222, deviceType: "end_device", relationship: "child", linkQuality: 50, depth: 2, unknownDevice: true},
    {id: "0xb0ce181400034616", address: 0x653e, deviceType: "end_device", relationship: "child", linkQuality: 10, depth: 2},
  ]);
});

