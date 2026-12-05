import type {DeviceNetworkObservation} from "./types.js";

/** How often a device is re-published when only timestamps or link quality changed. */
export const NETWORK_REFRESH_MS = 60_000;

/**
 * Decides when an inbound-message network observation is worth a full
 * device.upserted. Every message from a device produces an observation, and
 * most differ only in lastInboundAt or a jittery link quality; publishing each
 * one re-saved the device and all its entities in SlideBolt several times per
 * light command. Structural changes publish at once; the rest at most once per
 * refresh interval per device.
 */
export class NetworkObservationGate {
  readonly #lastEmit = new Map<string, {at: number; summary: string}>();

  constructor(private readonly refreshMs = NETWORK_REFRESH_MS) {}

  shouldEmit(deviceId: string, network: DeviceNetworkObservation | undefined, now = Date.now()): boolean {
    const id = deviceId.toLowerCase();
    const summary = networkSummary(network);
    const last = this.#lastEmit.get(id);
    if (last && last.summary === summary && now - last.at < this.refreshMs) return false;
    this.#lastEmit.set(id, {at: now, summary});
    return true;
  }

  forget(deviceId: string): void {
    this.#lastEmit.delete(deviceId.toLowerCase());
  }
}

/** The fields whose change is news on its own: position in the mesh and failures. */
function networkSummary(network: DeviceNetworkObservation | undefined): string {
  if (!network) return "";
  return JSON.stringify([
    network.role,
    network.address,
    network.parentId ?? null,
    network.relationship ?? null,
    network.depth ?? null,
    network.topologyError ?? null,
    network.lastFailure?.at ?? null,
    network.neighborTableError ?? null,
  ]);
}
