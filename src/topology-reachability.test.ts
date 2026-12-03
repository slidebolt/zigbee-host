import assert from "node:assert/strict";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import type {CoordinatorConnection} from "./coordinator-connection.js";
import {ZigbeeService} from "./zigbee-service.js";

function fakeDevice(ieeeAddr: string, type: string, networkAddress: number, lqi: () => Promise<unknown[]> = async () => []) {
  return {ieeeAddr, type, networkAddress, interviewState: "SUCCESSFUL", manufacturerName: "x", modelID: "x", endpoints: [], meta: {}, lqi} as never;
}

test("a router answering the neighbor-table scan counts as reachable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zh-topology-"));
  try {
    const devices = [
      fakeDevice("0x0000000000000001", "Coordinator", 0, async () => []),
      fakeDevice("0x00000000000000aa", "Router", 0x1111, async () => []),
      fakeDevice("0x00000000000000bb", "Router", 0x2222, async () => { throw new Error("Delivery failed"); }),
    ];
    const connection = {
      connected: true,
      subscribe: () => () => undefined,
      devices: (predicate?: (device: never) => boolean) => predicate ? devices.filter(predicate) : devices,
    } as unknown as CoordinatorConnection;
    const events: Array<{event: string; data: unknown}> = [];
    const service = new ZigbeeService({connection, stateFile: join(dir, "state.json"), networkObservationsFile: join(dir, "network.json"), output: (event, data) => events.push({event, data})});

    await service.refreshNetworkDiagnostics(true);

    const listed = await service.listDevices();
    const answered = listed.find((device) => device.ieeeAddress === "0x00000000000000aa")!;
    assert.equal(answered.reachability?.status, "reachable");
    assert.ok(answered.network?.lastOutboundSuccessAt);
    const failed = listed.find((device) => device.ieeeAddress === "0x00000000000000bb")!;
    assert.equal(failed.reachability?.status, "unknown");
    assert.ok(events.some(({event, data}) => event === "device_reachability" && (data as {deviceId: string}).deviceId === "0x00000000000000aa"));
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test("a child that rejoined at a new address is attributed by IEEE address and its stale address is reported", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zh-topology-"));
  try {
    const bulb = "0xb0ce181400034616";
    const devices = [
      fakeDevice("0x0000000000000001", "Coordinator", 0),
      fakeDevice("0x00000000000000aa", "Router", 0x1111, async () => [
        {eui64: bulb, nwkAddress: 0xa6ef, deviceType: 2, relationship: 1, lqi: 170, depth: 2},
      ]),
      fakeDevice(bulb, "EndDevice", 0x653e),
    ];
    const connection = {
      connected: true,
      subscribe: () => () => undefined,
      devices: (predicate?: (device: never) => boolean) => predicate ? devices.filter(predicate) : devices,
    } as unknown as CoordinatorConnection;
    const events: Array<{event: string; data: unknown}> = [];
    const service = new ZigbeeService({connection, stateFile: join(dir, "state.json"), networkObservationsFile: join(dir, "network.json"), output: (event, data) => events.push({event, data})});

    await service.refreshNetworkDiagnostics(true);

    const listed = await service.listDevices();
    const router = listed.find((device) => device.ieeeAddress === "0x00000000000000aa")!;
    assert.deepEqual(router.network?.neighbors?.map(({id, address, hostAddress}) => ({id, address, hostAddress})), [{id: bulb, address: 0xa6ef, hostAddress: 0x653e}]);
    assert.deepEqual(events.find(({event}) => event === "network_address_mismatch")?.data, {deviceId: bulb, hostAddress: 0x653e, reportedAddress: 0xa6ef, reportedBy: "0x00000000000000aa"});
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

