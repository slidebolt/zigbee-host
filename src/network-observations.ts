import {mkdir, readFile, rename, writeFile} from "node:fs/promises";
import path from "node:path";
import type {DeviceNetworkObservation, DeviceReachability, NetworkNeighbor} from "./types.js";

const DEVICE_TYPES: NetworkNeighbor["deviceType"][] = ["coordinator", "router", "end_device", "unknown"];
const RELATIONSHIPS: NetworkNeighbor["relationship"][] = ["parent", "child", "sibling", "none", "previous_child"];

const UNKNOWN_EUI64 = new Set(["0xffffffffffffffff", "0x0000000000000000"]);

/** The neighbor's IEEE address as the reporting router gave it, or undefined when the router did not know it. */
export function reportedIeee(eui64: string | undefined): string | undefined {
  const ieee = eui64?.toLowerCase();
  return ieee && /^0x[0-9a-f]{16}$/.test(ieee) && !UNKNOWN_EUI64.has(ieee) ? ieee : undefined;
}

/**
 * Turns a raw ZDO LQI table into neighbor records. A neighbor is named by the
 * IEEE address the router reports for it; the 16-bit address is only a fallback
 * for routers that do not know the IEEE address, because 16-bit addresses change
 * when a device rejoins and can then point at the wrong device.
 *
 * `hostAddressFor` returns the 16-bit address zigbee-host has stored for an IEEE
 * address (undefined when the device is not known). When it differs from the
 * address the router reports, the neighbor carries `hostAddress`: zigbee-host is
 * sending to an address the device no longer uses.
 */
export function neighborsFromLqiTable(
  table: ReadonlyArray<{eui64?: string; nwkAddress: number; deviceType: number; relationship: number; lqi: number; depth: number}>,
  idForAddress: (address: number) => string | undefined,
  hostAddressFor: (ieee: string) => number | undefined = () => undefined,
): NetworkNeighbor[] {
  return table.map((entry): NetworkNeighbor => {
    const ieee = reportedIeee(entry.eui64);
    const hostAddress = ieee ? hostAddressFor(ieee) : undefined;
    return {
      id: ieee ?? idForAddress(entry.nwkAddress) ?? `0x${entry.nwkAddress.toString(16).padStart(4, "0")}`,
      address: entry.nwkAddress,
      deviceType: DEVICE_TYPES[entry.deviceType] ?? "unknown",
      relationship: RELATIONSHIPS[entry.relationship] ?? "unknown",
      linkQuality: entry.lqi,
      depth: entry.depth,
      ...(ieee && hostAddress === undefined ? {unknownDevice: true} : {}),
      ...(hostAddress !== undefined && hostAddress !== entry.nwkAddress ? {hostAddress} : {}),
    };
  }).sort((a, b) => b.linkQuality - a.linkQuality);
}

export class NetworkObservationStore {
  readonly #file: string;
  readonly #records = new Map<string, DeviceNetworkObservation>();
  #write = Promise.resolve();

  constructor(file: string) { this.#file = file; }

  async load(): Promise<void> {
    try {
      const decoded = JSON.parse(await readFile(this.#file, "utf8")) as Record<string, DeviceNetworkObservation>;
      for (const [id, value] of Object.entries(decoded)) this.#records.set(id.toLowerCase(), value);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  get(id: string): DeviceNetworkObservation | undefined { return this.#records.get(id.toLowerCase()); }

  async observeAddress(id: string, role: DeviceNetworkObservation["role"], address: number, at = new Date().toISOString()): Promise<DeviceNetworkObservation> {
    const previous = this.get(id);
    if (previous?.role === role && previous.address === address) return previous;
    const changed = previous !== undefined && previous.address !== address;
    return this.#save(id, {
      ...previous, role, address,
      ...(changed ? {previousAddress: previous.address, addressChangedAt: at} : {}),
    });
  }

  async observeInbound(id: string, role: DeviceNetworkObservation["role"], address: number, linkQuality: number | undefined, at = new Date().toISOString()): Promise<DeviceNetworkObservation> {
    const previous = this.get(id);
    const changed = previous !== undefined && previous.address !== address;
    return this.#save(id, {
      ...previous, role, address,
      ...(changed ? {previousAddress: previous.address, addressChangedAt: at} : {}),
      lastInboundAt: at,
      ...(Number.isFinite(linkQuality) ? {linkQuality, linkQualityObservedAt: at} : {}),
    });
  }

  async observeOutboundSuccess(id: string, at = new Date().toISOString()): Promise<DeviceNetworkObservation | undefined> {
    const current = this.get(id);
    return current ? this.#save(id, {...current, lastOutboundSuccessAt: at}) : undefined;
  }

  async observeFailure(id: string, failure: NonNullable<DeviceReachability["lastFailure"]>): Promise<DeviceNetworkObservation | undefined> {
    const current = this.get(id);
    return current ? this.#save(id, {...current, lastFailure: failure}) : undefined;
  }

  async observeTopology(id: string, patch: Partial<DeviceNetworkObservation>, at = new Date().toISOString()): Promise<DeviceNetworkObservation | undefined> {
    const current = this.get(id);
    return current ? this.#save(id, {...current, ...patch, topologyObservedAt: at}) : undefined;
  }

  async #save(id: string, value: DeviceNetworkObservation): Promise<DeviceNetworkObservation> {
    this.#records.set(id.toLowerCase(), value);
    const serialized = `${JSON.stringify(Object.fromEntries(this.#records), null, 2)}\n`;
    this.#write = this.#write.catch(() => undefined).then(async () => {
      await mkdir(path.dirname(this.#file), {recursive: true});
      const temp = `${this.#file}.tmp`;
      await writeFile(temp, serialized, "utf8");
      await rename(temp, this.#file);
    });
    await this.#write;
    return value;
  }
}
