import type {Events, Models} from "zigbee-herdsman";
import * as zhc from "zigbee-herdsman-converters";
import type {Definition, OnEvent, Tz} from "zigbee-herdsman-converters";
import type {CoordinatorConnection, CoordinatorEvent} from "./coordinator-connection.js";
import {flattenExposes} from "./device-utils.js";
import {StateStore, type DeviceState, type DeviceStateSnapshot} from "./state-store.js";
import {ReachabilityTracker} from "./reachability.js";
import {NetworkObservationStore, neighborsFromLqiTable, reportedIeee} from "./network-observations.js";
import {OperationDispatcher, OperationSupersededError, parseDispatcherOptions, type DispatcherStatus} from "./operation-dispatcher.js";
import type {
  DeviceInfo,
  ExposedProperty,
  ResolvedDevice,
  StateEvent,
  StateOrigin,
  SetResult,
} from "./types.js";

const ACCESS_SET = 0b010;
const ACCESS_GET = 0b100;

export interface ZigbeeServiceOptions {
  connection: CoordinatorConnection;
  stateFile: string;
  networkObservationsFile?: string;
  output?: (event: string, data: unknown) => void;
  /** Maximum physical reads/writes allowed across different devices. */
  maxInFlight?: number;
  /** Maximum polling reads allowed to occupy the radio concurrently. */
  maxBackgroundInFlight?: number;
}

export interface SetSchedulingOptions {
  operationId?: string;
  onDispatch?: () => void | Promise<void>;
  /** Light fade time in milliseconds; converters that support it send it as the ZCL transition time. */
  transitionMs?: number;
}

/** The message a toZigbee converter sees: the property being set, plus the fade, which converters read from `transition` in seconds. */
export function converterMessage(property: string, value: unknown, transitionMs?: number): Record<string, unknown> {
  return {[property]: value, ...(transitionMs === undefined ? {} : {transition: transitionMs / 1000})};
}

export class ZigbeeOperationError extends Error {
  constructor(readonly code: string, readonly phase: "send" | "read" | "observe", readonly retryable: boolean, message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

export class ZigbeeService {
  readonly #connection: CoordinatorConnection;
  readonly #output: (event: string, data: unknown) => void;
  readonly #definitions = new Map<string, Definition>();
  readonly #state: StateStore;
  #started = false;
  #unsubscribe?: () => void;
  readonly #deviceWaiters = new Set<{
    predicate: (device: DeviceInfo) => boolean;
    resolve: (device: DeviceInfo) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }>();
  readonly #stateWaiters = new Set<{
    ieeeAddress: string;
    property: string;
    predicate: (value: unknown, event: StateEvent) => boolean;
    origins: Set<StateOrigin>;
    resolve: (event: StateEvent) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }>();
  readonly #stateSubscribers = new Set<(event: StateEvent) => void>();
  readonly #reachability = new ReachabilityTracker();
  readonly #network?: NetworkObservationStore;
  readonly #dispatcher: OperationDispatcher;
  #lastTopologyRefresh = 0;
  #topologyRefresh?: Promise<void>;

  constructor(options: ZigbeeServiceOptions) {
    this.#connection = options.connection;
    this.#state = new StateStore(options.stateFile);
    if (options.networkObservationsFile) this.#network = new NetworkObservationStore(options.networkObservationsFile);
    this.#output = options.output ?? ((event, data) => console.log(JSON.stringify({event, data})));
    const configured = parseDispatcherOptions();
    this.#dispatcher = new OperationDispatcher({
      maxInFlight: options.maxInFlight ?? configured.maxInFlight,
      maxBackgroundInFlight: options.maxBackgroundInFlight ?? configured.maxBackgroundInFlight,
      output: this.#output,
    });
  }

  async start(): Promise<void> {
    if (this.#started) return;
    if (!this.#connection.connected) throw new Error("Device runtime cannot start before the coordinator connection");
    await this.#state.load();
    await this.#network?.load();
    this.#unsubscribe = this.#connection.subscribe((event) => this.#handleCoordinatorEvent(event));
    this.#started = true;
    for (const device of this.#connection.devices((candidate) => candidate.type !== "Coordinator")) {
      this.#reachability.ensure(device.ieeeAddr);
      await this.#network?.observeAddress(device.ieeeAddr, this.#role(device.type), device.networkAddress);
      const definition = await this.#resolveDefinition(device);
      await this.#callOnEvent(device, "start");
      if (definition?.configure && device.meta.configured !== definition.version) {
        await this.#configure(device).catch((error) => this.#eventError("configure", error));
      }
    }
    void this.refreshNetworkDiagnostics().catch((error) => this.#eventError("network_diagnostics", error));
  }

  async stop(): Promise<void> {
    if (!this.#started) return;
    if (this.#connection.connected) {
      for (const device of this.#connection.devices((candidate) => candidate.type !== "Coordinator")) {
        await this.#callOnEvent(device, "stop").catch(() => undefined);
      }
    }
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#started = false;
    this.#rejectWaiters(new Error("Coordinator stopped"));
  }

  async waitForDevice(predicate: (device: DeviceInfo) => boolean, timeoutMs: number): Promise<DeviceInfo> {
    const existing = (await this.listDevices()).find(predicate);
    if (existing) return existing;
    return await new Promise<DeviceInfo>((resolve, reject) => {
      const waiter = {
        predicate,
        resolve: (device: DeviceInfo): void => {
          clearTimeout(waiter.timer);
          this.#deviceWaiters.delete(waiter);
          resolve(device);
        },
        reject: (error: Error): void => {
          clearTimeout(waiter.timer);
          this.#deviceWaiters.delete(waiter);
          reject(error);
        },
        timer: setTimeout(() => undefined, timeoutMs),
      };
      clearTimeout(waiter.timer);
      waiter.timer = setTimeout(() => waiter.reject(new Error(`Timed out after ${timeoutMs}ms waiting for device interview`)), timeoutMs);
      this.#deviceWaiters.add(waiter);
    });
  }

  async waitForState(
    ieeeAddress: string,
    property: string,
    predicate: (value: unknown, event: StateEvent) => boolean,
    timeoutMs: number,
    origins: StateOrigin[] = ["device", "read-response"],
  ): Promise<StateEvent> {
    return await new Promise<StateEvent>((resolve, reject) => {
      const waiter = {
        ieeeAddress: ieeeAddress.toLowerCase(),
        property,
        predicate,
        origins: new Set(origins),
        resolve: (event: StateEvent): void => {
          clearTimeout(waiter.timer);
          this.#stateWaiters.delete(waiter);
          resolve(event);
        },
        reject: (error: Error): void => {
          clearTimeout(waiter.timer);
          this.#stateWaiters.delete(waiter);
          reject(error);
        },
        timer: setTimeout(() => undefined, timeoutMs),
      };
      clearTimeout(waiter.timer);
      waiter.timer = setTimeout(
        () => waiter.reject(new Error(`Timed out after ${timeoutMs}ms waiting for device-reported '${property}'`)),
        timeoutMs,
      );
      this.#stateWaiters.add(waiter);
    });
  }

  subscribeState(subscriber: (event: StateEvent) => void): () => void {
    this.#stateSubscribers.add(subscriber);
    return () => this.#stateSubscribers.delete(subscriber);
  }

  async permitJoin(seconds: number): Promise<void> {
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 254) {
      throw new Error("Join duration must be an integer from 1 through 254 seconds");
    }
    await this.#connection.permitJoin(seconds);
    this.#output("permit_join", {permitted: true, seconds});
  }

  async closeJoin(): Promise<void> {
    await this.#connection.permitJoin(0);
  }

  async listDevices(): Promise<DeviceInfo[]> {
    const result: DeviceInfo[] = [];
    for (const device of this.#connection.devices((candidate) => candidate.type !== "Coordinator")) {
      const definition = await this.#resolveDefinition(device);
      result.push({
        ieeeAddress: device.ieeeAddr,
        networkAddress: device.networkAddress,
        type: device.type,
        interviewState: device.interviewState,
        manufacturerName: device.manufacturerName,
        modelID: device.modelID,
        definition: definition ? {
          vendor: definition.vendor,
          model: definition.model,
          description: definition.description,
          generated: definition.generated === true,
        } : undefined,
        exposes: definition ? flattenExposes(definition, device) : [],
        reachability: this.#reachability.get(device.ieeeAddr) ?? {status: "unknown"},
        network: this.#network?.get(device.ieeeAddr),
      });
    }
    return result;
  }

  async getDevice(selector: string): Promise<DeviceInfo> {
    const {device, definition} = await this.#findDevice(selector);
    return {
      ieeeAddress: device.ieeeAddr,
      networkAddress: device.networkAddress,
      type: device.type,
      interviewState: device.interviewState,
      manufacturerName: device.manufacturerName,
      modelID: device.modelID,
      definition: {
        vendor: definition.vendor,
        model: definition.model,
        description: definition.description,
        generated: definition.generated === true,
      },
      exposes: flattenExposes(definition, device),
      reachability: this.#reachability.get(device.ieeeAddr) ?? {status: "unknown"},
      network: this.#network?.get(device.ieeeAddr),
    };
  }

  async refreshNetworkDiagnostics(force = false): Promise<void> {
    if (!force && Date.now() - this.#lastTopologyRefresh < 60_000) return;
    if (this.#topologyRefresh) return this.#topologyRefresh;
    this.#topologyRefresh = this.#scanTopology().finally(() => { this.#topologyRefresh = undefined; });
    return this.#topologyRefresh;
  }

  async #scanTopology(): Promise<void> {
    this.#lastTopologyRefresh = Date.now();
    const nodes = this.#connection.devices();
    const byAddress = new Map(nodes.map((device) => [device.networkAddress, device]));
    const byIeee = new Map(nodes.map((device) => [device.ieeeAddr.toLowerCase(), device]));
    // Prefer the IEEE address the router reports: a 16-bit address can be stale or reused.
    const neighborDevice = (entry: {eui64?: string; nwkAddress: number}) => {
      const ieee = reportedIeee(entry.eui64);
      return ieee ? byIeee.get(ieee) : byAddress.get(entry.nwkAddress);
    };
    const parentCandidates = new Map<string, Array<{parentId: string; depth: number; linkQuality: number}>>();
    for (const parent of nodes.filter((device) => device.type === "Coordinator" || device.type === "Router")) {
      try {
        const table = await parent.lqi();
        if (parent.type === "Coordinator") await this.#network?.observeAddress(parent.ieeeAddr, "coordinator", parent.networkAddress);
        else {
          // A router answering the neighbor-table request is proof of contact; plain
          // routers rarely send anything unsolicited, so without this they read as
          // "unknown" (or stale) while they are working.
          this.#markReachable(parent.ieeeAddr);
          await this.#network?.observeAddress(parent.ieeeAddr, "router", parent.networkAddress);
          await this.#network?.observeOutboundSuccess(parent.ieeeAddr);
        }
        await this.#network?.observeTopology(parent.ieeeAddr, {
          neighbors: neighborsFromLqiTable(table, (address) => byAddress.get(address)?.ieeeAddr, (ieee) => byIeee.get(ieee)?.networkAddress),
          neighborsObservedAt: new Date().toISOString(),
          neighborTableError: undefined,
        });
        for (const entry of table) {
          const known = neighborDevice(entry);
          if (known && known.networkAddress !== entry.nwkAddress) {
            this.#output("network_address_mismatch", {deviceId: known.ieeeAddr, hostAddress: known.networkAddress, reportedAddress: entry.nwkAddress, reportedBy: parent.ieeeAddr});
          } else if (!known && reportedIeee(entry.eui64)) {
            this.#output("network_unknown_neighbor", {ieeeAddress: reportedIeee(entry.eui64), address: entry.nwkAddress, reportedBy: parent.ieeeAddr});
          }
          if (entry.relationship !== 1) continue;
          const child = known;
          if (!child) continue;
          const candidates = parentCandidates.get(child.ieeeAddr) ?? [];
          candidates.push({parentId: parent.ieeeAddr, depth: entry.depth, linkQuality: entry.lqi});
          parentCandidates.set(child.ieeeAddr, candidates);
        }
      } catch (error) {
        await this.#network?.observeTopology(parent.ieeeAddr, {neighborTableError: error instanceof Error ? error.message : String(error)});
      }
    }
    for (const node of nodes.filter((device) => device.type !== "Coordinator")) {
      const candidates = parentCandidates.get(node.ieeeAddr) ?? [];
      const patch = candidates.length === 1
        ? {parentId: candidates[0]!.parentId, relationship: "child", depth: candidates[0]!.depth, parentLinkQuality: candidates[0]!.linkQuality, topologyError: undefined}
        : {parentId: undefined, relationship: undefined, depth: undefined, topologyError: candidates.length > 1 ? "multiple_parent_candidates" : "parent_not_observed"};
      await this.#network?.observeTopology(node.ieeeAddr, patch);
    }
    this.#output("network_diagnostics", {refreshedAt: new Date().toISOString(), devices: await this.listDevices()});
  }

  async set(selector: string, property: string, value: unknown, endpointName?: string, scheduling: SetSchedulingOptions = {}): Promise<SetResult> {
    const started = Date.now();
    const {device, definition} = await this.#findDevice(selector);
    const exposed = this.#findExpose(definition, device, property, ACCESS_SET, endpointName);
    const endpoint = this.#endpointFor(device, definition, exposed);
    const converter = definition.toZigbee.find((candidate) => (!candidate.key || candidate.key.includes(property)) && candidate.convertSet);
    if (!converter?.convertSet) throw new Error(`No set converter is available for '${property}'`);

    const context = this.#operationContext(device, definition, property, endpoint, exposed.endpoint);
    this.#output("zigbee_service.set.queued", {...context, value, operationId: scheduling.operationId});
    const meta = this.#toZigbeeMeta(device, definition, property, value, exposed.endpoint, scheduling.transitionMs);
    let result;
    try {
      result = await this.#dispatcher.run({
        deviceId: device.ieeeAddr,
        priority: "command",
        operationId: scheduling.operationId,
        replaceKey: `${property}:${exposed.endpoint ?? ""}`,
        onDispatch: scheduling.onDispatch,
      }, async () => {
        const convertStarted = Date.now();
        this.#output("zigbee_service.convert_set.start", {...context, value, operationId: scheduling.operationId});
        const converted = await converter.convertSet!(endpoint, property, value, meta);
        this.#output("zigbee_service.convert_set.done", {...context, value, operationId: scheduling.operationId, expected: converted?.state ?? {[property]: value}, durationMs: Date.now() - convertStarted});
        return converted;
      });
      this.#markReachable(device.ieeeAddr);
      void this.#network?.observeOutboundSuccess(device.ieeeAddr);
    } catch (error) {
      if (error instanceof OperationSupersededError) {
        this.#output("zigbee_service.set.superseded", {...context, value, operationId: scheduling.operationId, supersededBy: error.supersededBy, durationMs: Date.now() - started});
        throw error;
      }
      this.#output("zigbee_service.convert_set.failed", {...context, value, durationMs: Date.now() - started, error: error instanceof Error ? error.message : String(error)});
      throw this.#operationError(device.ieeeAddr, "send", error);
    }
    const expected = result?.state ?? {[property]: value};
    if (result?.state) await this.#publishState(device, result.state, "optimistic");
    const state = this.#state.get(device.ieeeAddr);
    this.#output("command", {device: device.ieeeAddr, property, value, expected, state});
    this.#output("zigbee_service.set.done", {...context, value, expected, durationMs: Date.now() - started});
    return {state, expected};
  }

  async get(selector: string, property: string, endpointName?: string): Promise<DeviceState> {
    return this.#get(selector, property, endpointName, "reconcile");
  }

  async getBackground(selector: string, property: string, endpointName?: string): Promise<DeviceState> {
    return this.#get(selector, property, endpointName, "background");
  }

  /**
   * Ask a device to identify itself (ZCL genIdentify.identify): most bulbs,
   * plugs and router boards blink or pulse for `seconds`. Devices without the
   * Identify cluster are rejected before anything is sent.
   */
  async identify(selector: string, seconds: number): Promise<{deviceId: string; endpoint: number; seconds: number}> {
    const started = Date.now();
    const {device} = await this.#findDevice(selector);
    const endpoint = device.endpoints.find((candidate) => candidate.supportsInputCluster("genIdentify"));
    if (!endpoint) throw new Error(`'${device.ieeeAddr}' does not expose identify`);
    const context = {deviceId: device.ieeeAddr, endpoint: endpoint.ID, seconds};
    this.#output("zigbee_service.identify.queued", context);
    try {
      await this.#dispatcher.run({deviceId: device.ieeeAddr, priority: "command"}, () =>
        endpoint.command("genIdentify", "identify", {identifytime: seconds}, {disableDefaultResponse: false}));
      this.#markReachable(device.ieeeAddr);
      void this.#network?.observeOutboundSuccess(device.ieeeAddr);
    } catch (error) {
      this.#output("zigbee_service.identify.failed", {...context, durationMs: Date.now() - started, error: error instanceof Error ? error.message : String(error)});
      throw this.#operationError(device.ieeeAddr, "send", error);
    }
    this.#output("zigbee_service.identify.done", {...context, durationMs: Date.now() - started});
    return context;
  }

  dispatcherStatus(): DispatcherStatus {
    return this.#dispatcher.status();
  }

  configureDispatcher(maxInFlight: number, maxBackgroundInFlight?: number): DispatcherStatus {
    return this.#dispatcher.configure(maxInFlight, maxBackgroundInFlight);
  }

  async #get(selector: string, property: string, endpointName: string | undefined, priority: "reconcile" | "background"): Promise<DeviceState> {
    const started = Date.now();
    const {device, definition} = await this.#findDevice(selector);
    const exposed = this.#findExpose(definition, device, property, ACCESS_GET, endpointName);
    const endpoint = this.#endpointFor(device, definition, exposed);
    const converter = definition.toZigbee.find((candidate) => (!candidate.key || candidate.key.includes(property)) && candidate.convertGet);
    if (!converter?.convertGet) throw new Error(`No get converter is available for '${property}'`);
    const context = this.#operationContext(device, definition, property, endpoint, exposed.endpoint);
    this.#output("zigbee_service.get.queued", {...context, priority});
    try {
      await this.#dispatcher.run({deviceId: device.ieeeAddr, priority}, async () => {
        const convertStarted = Date.now();
        this.#output("zigbee_service.convert_get.start", {...context, priority});
        await converter.convertGet!(endpoint, property, this.#toZigbeeMeta(device, definition, property, undefined, exposed.endpoint));
        this.#output("zigbee_service.convert_get.done", {...context, priority, durationMs: Date.now() - convertStarted});
      });
    } catch (error) {
      this.#output("zigbee_service.convert_get.failed", {...context, durationMs: Date.now() - started, error: error instanceof Error ? error.message : String(error)});
      throw this.#operationError(device.ieeeAddr, "read", error);
    }
    const state = this.#state.get(device.ieeeAddr);
    this.#output("zigbee_service.get.done", {...context, durationMs: Date.now() - started, state});
    return state;
  }

  async getCachedState(selector: string): Promise<DeviceState> {
    const {device} = await this.#findDevice(selector);
    return this.#state.get(device.ieeeAddr);
  }

  async getStateSnapshot(selector: string): Promise<DeviceStateSnapshot> {
    const {device} = await this.#findDevice(selector);
    return this.#state.snapshot(device.ieeeAddr);
  }

  getStateSnapshotById(ieeeAddress: string): DeviceStateSnapshot {
    return this.#state.snapshot(ieeeAddress);
  }

  async markPending(selector: string, commandId: string, values: DeviceState, requestedAt: string): Promise<void> {
    const {device} = await this.#findDevice(selector);
    await this.#state.markPending(device.ieeeAddr, commandId, values, requestedAt);
  }

  async clearPending(selector: string, commandId: string): Promise<void> {
    const {device} = await this.#findDevice(selector);
    await this.#state.clearPending(device.ieeeAddr, commandId);
  }

  async #findDevice(selector: string): Promise<ResolvedDevice> {
    const normalized = selector.toLowerCase();
    const matches: ResolvedDevice[] = [];
    for (const device of this.#connection.devices((candidate) => candidate.type !== "Coordinator")) {
      const definition = await this.#resolveDefinition(device);
      if (!definition) continue;
      if ([device.ieeeAddr, device.modelID, definition.model].some((value) => value?.toLowerCase() === normalized)) {
        matches.push({device, definition});
      }
    }
    if (matches.length === 0) throw new Error(`No paired device matches '${selector}'`);
    if (matches.length > 1) throw new Error(`'${selector}' matches multiple devices; use the IEEE address`);
    return matches[0]!;
  }

  #findExpose(definition: Definition, device: Models.Device, property: string, requiredAccess: number, endpointName?: string): ExposedProperty {
    const matches = flattenExposes(definition, device).filter((expose) => expose.property === property && (endpointName === undefined || expose.endpoint === endpointName) && (expose.access & requiredAccess) !== 0);
    if (matches.length === 0) {
      const operation = requiredAccess === ACCESS_SET ? "set" : "get";
      throw new Error(`Device '${definition.model}' does not expose '${property}' for ${operation}`);
    }
    return matches[0]!;
  }

  #endpointFor(device: Models.Device, definition: Definition, exposed: ExposedProperty): Models.Endpoint {
    const mapping = definition.endpoint?.(device);
    const id = exposed.endpoint ? mapping?.[exposed.endpoint] : mapping?.default;
    const endpoint = id === undefined ? device.endpoints[0] : device.getEndpoint(id);
    if (!endpoint) throw new Error(`No endpoint is available for '${exposed.property}'`);
    return endpoint;
  }

  #toZigbeeMeta(device: Models.Device, definition: Definition, property: string, value: unknown, endpointName?: string, transitionMs?: number): Tz.Meta {
    return {
      endpoint_name: endpointName,
      options: {},
      message: converterMessage(property, value, transitionMs),
      device,
      state: this.#state.get(device.ieeeAddr),
      mapped: definition,
      publish: (payload) => void this.#publishState(device, payload, "optimistic"),
    };
  }

  async #resolveDefinition(device: Models.Device, force = false): Promise<Definition | undefined> {
    if (force) this.#definitions.delete(device.ieeeAddr);
    const cached = this.#definitions.get(device.ieeeAddr);
    if (cached) return cached;
    const definition = await zhc.findByDevice(device, true);
    if (definition) {
      this.#output("definition_resolved", {
        ieeeAddress: device.ieeeAddr,
        zigbeeManufacturer: device.manufacturerName,
        zigbeeModel: device.modelID,
        vendor: definition.vendor,
        model: definition.model,
        description: definition.description,
        generated: definition.generated === true,
        capabilities: flattenExposes(definition, device).map((expose) => expose.property),
      });
    }
    // During deviceJoined the interview has not populated modelID/manufacturerName yet.
    // Do not retain the generated fallback or it will hide the real definition when
    // the interview completes a moment later.
    if (definition && !definition.generated) this.#definitions.set(device.ieeeAddr, definition);
    return definition;
  }

  async #configure(device: Models.Device): Promise<void> {
    const definition = await this.#resolveDefinition(device);
    if (!definition?.configure) return;
    const coordinator = this.#connection.devicesByType("Coordinator")[0];
    const endpoint = coordinator?.endpoints[0];
    if (!endpoint) throw new Error("Coordinator endpoint is unavailable");
    this.#output("device_configuration_started", {ieeeAddress: device.ieeeAddr, model: definition.model});
    try {
      await definition.configure(device, endpoint, definition);
      device.meta.configured = definition.version;
      device.save();
      this.#output("device_configured", {device: device.ieeeAddr, model: definition.model, definitionVersion: definition.version});
    } catch (error) {
      this.#output("device_configuration_failed", {device: device.ieeeAddr, model: definition.model, message: error instanceof Error ? error.message : String(error)});
      throw error;
    }
  }

  async #handleMessage(data: Events.MessagePayload): Promise<void> {
    const started = Date.now();
    const network = await this.#network?.observeInbound(data.device.ieeeAddr, this.#role(data.device.type), data.device.networkAddress, data.linkquality);
    this.#markInbound(data.device.ieeeAddr);
    if (network) this.#output("device_network_observation", {deviceId: data.device.ieeeAddr, network});
    this.#output("zigbee_service.message.received", {
      device: data.device.ieeeAddr,
      modelID: data.device.modelID,
      cluster: data.cluster,
      type: data.type,
      endpoint: data.endpoint?.ID,
      linkQuality: data.linkquality,
    });
    const definition = await this.#resolveDefinition(data.device);
    if (!definition) return;
    const converters = definition.fromZigbee.filter((converter) => {
      const types = Array.isArray(converter.type) ? converter.type : [converter.type];
      return converter.cluster === data.cluster && types.includes(data.type as never);
    });
    this.#output("zigbee_service.message.converters", {
      device: data.device.ieeeAddr,
      model: definition.model,
      cluster: data.cluster,
      type: data.type,
      count: converters.length,
      durationMs: Date.now() - started,
    });
    if (converters.length === 0) return;

    const publish = (payload: DeviceState): void => {
      zhc.postProcessConvertedFromZigbeeMessage(definition, payload, {}, data.device);
      void this.#publishState(data.device, payload, data.type === "readResponse" ? "read-response" : "device");
    };
    let payload: DeviceState = {};
    for (const converter of converters) {
      const convertStarted = Date.now();
      const converted = await converter.convert(
        definition,
        data as never,
        publish,
        {},
        {device: data.device, state: this.#state.get(data.device.ieeeAddr), deviceExposesChanged: () => undefined},
      );
      this.#output("zigbee_service.message.converted", {
        device: data.device.ieeeAddr,
        model: definition.model,
        cluster: data.cluster,
        type: data.type,
        payload: converted ?? {},
        durationMs: Date.now() - convertStarted,
      });
      if (converted) payload = {...payload, ...converted};
    }
    if (Object.keys(payload).length > 0) publish(payload);
    this.#output("zigbee_service.message.done", {device: data.device.ieeeAddr, cluster: data.cluster, type: data.type, payload, durationMs: Date.now() - started});
  }

  async #publishState(device: Models.Device, payload: DeviceState, origin: StateOrigin): Promise<DeviceState> {
    const started = Date.now();
    this.#output("zigbee_service.state.publish.start", {device: device.ieeeAddr, modelID: device.modelID, origin, payload});
    const state = origin === "optimistic" ? this.#state.get(device.ieeeAddr) : await this.#state.merge(device.ieeeAddr, payload, origin);
    const event: StateEvent = {device: device.ieeeAddr, modelID: device.modelID, payload, state, origin};
    if (origin !== "optimistic") this.#markReachable(device.ieeeAddr);
    this.#output("state", event);
    for (const subscriber of this.#stateSubscribers) subscriber(event);
    for (const waiter of [...this.#stateWaiters]) {
      const value = payload[waiter.property];
      if (
        device.ieeeAddr.toLowerCase() === waiter.ieeeAddress &&
        Object.hasOwn(payload, waiter.property) &&
        waiter.origins.has(origin) &&
        waiter.predicate(value, event)
      ) {
        waiter.resolve(event);
      }
    }
    this.#output("zigbee_service.state.publish.done", {device: device.ieeeAddr, modelID: device.modelID, origin, payload, durationMs: Date.now() - started});
    return state;
  }

  #operationContext(device: Models.Device, definition: Definition, property: string, endpoint: Models.Endpoint, endpointName?: string): Record<string, unknown> {
    return {
      device: device.ieeeAddr,
      modelID: device.modelID,
      model: definition.model,
      property,
      endpoint: endpoint.ID,
      endpointName,
    };
  }

  async #callOnEvent(device: Models.Device, type: OnEvent.Event["type"]): Promise<void> {
    const definition = await this.#resolveDefinition(device);
    const base = {
      device,
      state: this.#state.get(device.ieeeAddr),
      options: {},
      deviceExposesChanged: () => undefined,
    };
    if (type === "stop") {
      await definition?.onEvent?.({type, data: {ieeeAddr: device.ieeeAddr}});
      return;
    }
    if (type === "deviceInterview") return;
    const event = {type, data: base} as OnEvent.Event;
    await zhc.onEvent(event);
    await definition?.onEvent?.(event);
  }

  #handleCoordinatorEvent(event: CoordinatorEvent): void {
    if (event.type === "deviceJoined") {
      const {device} = event.data;
      this.#output("device_joined", {ieeeAddress: device.ieeeAddr, networkAddress: device.networkAddress});
      void this.#network?.observeAddress(device.ieeeAddr, this.#role(device.type), device.networkAddress);
      void this.#callOnEvent(device, "deviceJoined").catch((error) => this.#eventError("deviceJoined", error));
    } else if (event.type === "deviceInterview") {
      const {device, status} = event.data;
      this.#output("device_interview", {ieeeAddress: device.ieeeAddr, status, modelID: device.modelID});
      if (status === "successful") {
        void this.#resolveDefinition(device, true)
          .then(() => this.#configure(device))
          .then(() => this.listDevices())
          .then((devices) => {
            this.#output("devices", devices);
            const ready = devices.find((candidate) => candidate.ieeeAddress === device.ieeeAddr);
            if (ready) this.#notifyDevice(ready);
          })
          .catch((error) => this.#eventError("configure", error));
      }
    } else if (event.type === "deviceAnnounce") {
      const {device} = event.data;
      this.#markInbound(device.ieeeAddr);
      void this.#network?.observeInbound(device.ieeeAddr, this.#role(device.type), device.networkAddress, device.linkquality);
      void this.refreshNetworkDiagnostics().catch((error) => this.#eventError("network_diagnostics", error));
      void this.#callOnEvent(device, "deviceAnnounce").catch((error) => this.#eventError("deviceAnnounce", error));
    } else if (event.type === "deviceNetworkAddressChanged") {
      const {device} = event.data;
      void this.#network?.observeAddress(device.ieeeAddr, this.#role(device.type), device.networkAddress);
      void this.refreshNetworkDiagnostics().catch((error) => this.#eventError("network_diagnostics", error));
      void this.#callOnEvent(device, "deviceNetworkAddressChanged").catch((error) => this.#eventError("deviceNetworkAddressChanged", error));
    } else if (event.type === "deviceLeave") {
      const {ieeeAddr} = event.data;
      this.#definitions.delete(ieeeAddr);
      this.#output("device_left", {ieeeAddress: ieeeAddr});
    } else if (event.type === "permitJoinChanged") {
      this.#output("permit_join", event.data);
    } else if (event.type === "adapterDisconnected") {
      this.#reachability.markAllUnknown("coordinator_disconnected");
      this.#output("adapter_disconnected", {});
    } else if (event.type === "message") {
      void this.#handleMessage(event.data).catch((error) => this.#eventError("message", error));
    }
  }

  #eventError(context: string, error: unknown): void {
    this.#output("error", {context, message: error instanceof Error ? error.message : String(error)});
  }

  #markReachable(ieeeAddress: string): void {
    const {record, changed} = this.#reachability.markReachable(ieeeAddress);
    if (changed) this.#output("device_reachability", {deviceId: ieeeAddress, reachability: record});
  }

  #markInbound(ieeeAddress: string): void {
    const {record, changed} = this.#reachability.markInbound(ieeeAddress);
    if (changed) this.#output("device_reachability", {deviceId: ieeeAddress, reachability: record});
  }

  #operationError(ieeeAddress: string, phase: "send" | "read", error: unknown): ZigbeeOperationError {
    const detail = error instanceof Error ? error.message : String(error);
    const code = detail.includes("Delivery failed") ? "device_unreachable" : detail.includes("Coordinator connection is not open") ? "coordinator_disconnected" : /timed? out|timeout/i.test(detail) ? "transport_timeout" : "zigbee_operation_failed";
    if (code === "device_unreachable" || code === "transport_timeout") {
      const at = new Date().toISOString();
      const {record, changed} = this.#reachability.markUnreachable(ieeeAddress, code, {at, code, phase, detail});
      void this.#network?.observeFailure(ieeeAddress, {at, code, phase, detail});
      if (changed) this.#output("device_reachability", {deviceId: ieeeAddress, reachability: record});
      void this.refreshNetworkDiagnostics().catch((scanError) => this.#eventError("network_diagnostics", scanError));
    }
    return new ZigbeeOperationError(code, phase, code !== "zigbee_operation_failed", detail, {cause: error});
  }

  #role(type: string): "coordinator" | "router" | "end_device" | "unknown" {
    if (type === "Coordinator") return "coordinator";
    if (type === "Router") return "router";
    if (type === "EndDevice") return "end_device";
    return "unknown";
  }

  #notifyDevice(device: DeviceInfo): void {
    for (const waiter of [...this.#deviceWaiters]) {
      if (waiter.predicate(device)) waiter.resolve(device);
    }
  }

  #rejectWaiters(error: Error): void {
    for (const waiter of [...this.#deviceWaiters]) waiter.reject(error);
    for (const waiter of [...this.#stateWaiters]) waiter.reject(error);
  }
}
