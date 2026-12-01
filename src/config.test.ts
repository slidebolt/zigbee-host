import assert from "node:assert/strict";
import test from "node:test";
import {transmitPowerFromEnv, validateNetwork} from "./config.js";

test("validateNetwork accepts a valid persisted coordinator identity", () => {
  const network = {panID: 1234, extendedPanID: Array(8).fill(1), networkKey: Array(16).fill(2), channelList: [20]};
  assert.deepEqual(validateNetwork(network), network);
});

test("validateNetwork rejects invalid key and channel lengths", () => {
  assert.throws(() => validateNetwork({panID: 1, extendedPanID: [], networkKey: [], channelList: [20]}), /extendedPanID/);
  assert.throws(
    () => validateNetwork({panID: 1, extendedPanID: Array(8).fill(1), networkKey: Array(16).fill(2), channelList: [27]}),
    /channel/,
  );
});

test("transmit power is optional and must be a whole dBm value the radio accepts", () => {
  assert.equal(transmitPowerFromEnv(undefined), undefined);
  assert.equal(transmitPowerFromEnv(" "), undefined);
  assert.equal(transmitPowerFromEnv("20"), 20);
  assert.equal(transmitPowerFromEnv("-3"), -3);
  for (const bad of ["21", "-21", "9.5", "high"]) assert.throws(() => transmitPowerFromEnv(bad), /ZIGBEE_TRANSMIT_POWER/);
});
