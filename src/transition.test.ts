import assert from "node:assert/strict";
import test from "node:test";
import {toZigbee} from "zigbee-herdsman-converters";
import {converterMessage} from "./zigbee-service.js";

/** A stand-in endpoint that records the ZCL commands a converter sends. */
function recordingEndpoint() {
  const sent: {cluster: string; command: string; payload: Record<string, unknown>}[] = [];
  const endpoint = {
    ID: 1,
    getDevice: () => ({manufacturerID: 0x1160, manufacturerName: "sengled", modelID: "E11-N1EA", ieeeAddr: "0x00124b0000000001", type: "Router"}),
    command: async (cluster: string, command: string, payload: Record<string, unknown>) => { sent.push({cluster, command, payload}); },
    read: async () => ({}),
    write: async () => undefined,
    supportsInputCluster: () => true,
    getClusterAttributeValue: () => undefined,
    clusters: {},
    constructor: {name: "Endpoint"},
  };
  return {endpoint, sent};
}

function meta(property: string, value: unknown, transitionMs?: number) {
  return {message: converterMessage(property, value, transitionMs), options: {}, state: {}, mapped: {}, device: {}, endpoint_name: undefined, publish: () => undefined} as never;
}

test("the fade is passed to converters in seconds, and only when requested", () => {
  assert.deepEqual(converterMessage("color", {r: 255, g: 0, b: 0}, 1_500), {color: {r: 255, g: 0, b: 0}, transition: 1.5});
  assert.deepEqual(converterMessage("brightness", 90), {brightness: 90});
  assert.deepEqual(converterMessage("brightness", 90, 0), {brightness: 90, transition: 0});
});

test("a color change with a fade reaches the bulb as a ZCL transition time", async () => {
  const {endpoint, sent} = recordingEndpoint();
  await toZigbee.light_color.convertSet!(endpoint as never, "color", {r: 255, g: 0, b: 0}, meta("color", {r: 255, g: 0, b: 0}, 1_500));
  const move = sent.find((entry) => entry.cluster === "lightingColorCtrl");
  assert.ok(move, `expected a color command, got ${JSON.stringify(sent)}`);
  assert.equal(move.payload.transtime, 15, "1.5 s is 15 tenths of a second");
});

test("a brightness change with a fade reaches the bulb as a ZCL transition time", async () => {
  const {endpoint, sent} = recordingEndpoint();
  await toZigbee.light_onoff_brightness.convertSet!(endpoint as never, "brightness", 90, meta("brightness", 90, 2_000));
  const level = sent.find((entry) => entry.cluster === "genLevelCtrl");
  assert.ok(level, `expected a level command, got ${JSON.stringify(sent)}`);
  assert.equal(level.payload.transtime, 20);
});
