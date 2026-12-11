import {getLogger} from "../core/logger.service";
import {
  AdminStateError,
  ClusterUnavailableError,
  effectiveState,
  emptyState,
  LocalControlPlane,
  parseDesiredState,
  reduceState,
  RUNTIME_LOG_LEVELS,
  type ClusterCommand,
  type ClusterOperations,
  type ControlPlane,
  type DesiredState,
  type InstanceReport,
  type MaintenanceState,
  type StatePatch,
} from "./admin-state.service";

/** What the shared store has to offer. Texts, not objects: the plane validates everything it reads. */
export interface ClusterBackend {
  /** The stored state document, or null when none was ever written (or the store was flushed). */
  readState(): Promise<string | null>;
  /** Writes `next` only if the stored text is still `expected` (null: nothing stored). True when it was written. */
  compareAndSetState(expected: string | null, next: string): Promise<boolean>;
  /** Stores an instance's report for `ttlMs`; an instance that stops reporting disappears from {@link instances}. */
  heartbeat(id: string, report: string, ttlMs: number): Promise<void>;
  /** The reports of every instance that is still alive. */
  instances(): Promise<string[]>;
  /** Appends a command; returns its sequence number (strictly increasing). */
  addCommand(command: string): Promise<number>;
  /** Commands newer than `seq`, oldest first. */
  commandsSince(seq: number): Promise<Array<{seq: number; command: string}>>;
  /** The sequence number of the newest command ever added (0 when none). */
  commandHead(): Promise<number>;
  close(): Promise<void>;
}

export interface ClusterControlPlaneOptions {
  /** Opens the store. May reject (the store is down): the plane tries again at every poll. */
  connect: () => Promise<ClusterBackend>;
  /** Identifies this instance in the registry and in commands (the host name). */
  instanceId: string;
  pollIntervalMs: number;
  heartbeatIntervalMs: number;
  /** What this instance reports; the plane adds its id and the generation it applied. */
  report: () => Promise<Omit<InstanceReport, "id" | "appliedGeneration">> | Omit<InstanceReport, "id" | "appliedGeneration">;
  /** Runs a command addressed to this instance. A throw is logged and does not stop the commands after it. */
  onCommand: (command: ClusterCommand) => void | Promise<void>;
  now?: () => number;
}

/** An instance id; `all` is the word for every instance, so it is not one. */
const INSTANCE_ID = /^(?!all$)[A-Za-z0-9._-]{1,128}$/;
const COMMAND_TYPES: ReadonlySet<string> = new Set(["drain", "resume", "groovy_restart"]);
/** Tries to write the shared state before giving up on a busy store (every lost try means another writer succeeded). */
const MAX_WRITE_ATTEMPTS = 10;
/** A short random pause before a retry, so writers that collided do not collide again in step. */
const RETRY_JITTER_MS = 25;

const errorClass = (error: unknown): string => {
  const name = (error as {name?: unknown} | undefined)?.name;
  return typeof name === "string" ? name.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 60) || "Error" : "Error";
};

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parseCommand(text: string): ClusterCommand | undefined {
  const value = parseJson(text) as Partial<ClusterCommand> | undefined;
  if (!value || typeof value.type !== "string" || !COMMAND_TYPES.has(value.type)) return undefined;
  if (typeof value.target !== "string" || (value.target !== "all" && !INSTANCE_ID.test(value.target))) return undefined;
  return {type: value.type as ClusterCommand["type"], target: value.target};
}

function parseReport(text: string): InstanceReport | undefined {
  const value = parseJson(text) as Partial<InstanceReport> | undefined;
  if (!value || typeof value.id !== "string" || !INSTANCE_ID.test(value.id) || typeof value.appliedGeneration !== "number") return undefined;
  return value as InstanceReport;
}

/** More verbose wins: an operator who asked for debug on the fleet is not silenced by an instance's own quieter level. */
function moreVerbose(a: DesiredState["logLevel"], b: DesiredState["logLevel"]): DesiredState["logLevel"] {
  if (!a || !b) return a ?? b;
  return RUNTIME_LOG_LEVELS.indexOf(a.level) >= RUNTIME_LOG_LEVELS.indexOf(b.level) ? a : b;
}

function mergeMaintenance(a: MaintenanceState, b: MaintenanceState): MaintenanceState {
  const sources = [a, b].filter(source => source.packaging || source.validation);
  if (sources.length === 0) return {packaging: false, validation: false};
  const open = sources.some(source => source.until === undefined);
  const reason = a.reason ?? b.reason;
  return {
    packaging: a.packaging || b.packaging,
    validation: a.validation || b.validation,
    ...(reason !== undefined ? {reason} : {}),
    ...(open ? {} : {until: Math.max(...sources.map(source => source.until!))}),
  };
}

/**
 * The control plane of a deployment with a shared store (Valkey). Two states add up: the **local** one (what an operator
 * changed on this instance only) and the **shared** one (what is stored for every instance), copied here at every poll. All
 * reads that the hot paths make (`/mcp`, packaging, validation) are answered from memory, so the store being slow or down
 * never reaches them: a poll that fails is logged once per outage and the last state stays.
 *
 * Besides the state the poll carries out one-shot commands (drain, resume, restart Groovy) newer than the last one seen, and
 * writes this instance's report (the registry); both are bounded by the same failure handling.
 *
 * shortcut: deadlines (`until`) are absolute times from the clock of the instance that wrote them, so clock skew between
 * instances moves a deadline by the skew; for deadlines of minutes and NTP-synchronized nodes that does not matter.
 */
export class ClusterControlPlane implements ControlPlane {
  readonly kind = "valkey";
  readonly clusterCapable = true;
  readonly cluster: ClusterOperations;

  private readonly local: LocalControlPlane;
  private readonly shared: LocalControlPlane;
  private readonly now: () => number;
  private backend?: ClusterBackend;
  private connecting?: Promise<ClusterBackend>;
  private running?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private closed = false;
  private failing = false;
  private rejectedLogged = false;
  private lastSeq?: number;
  private lastBeat?: number;
  /** The stored text this instance last took over (or wrote): a poll applies a text only when it differs from it. */
  private lastApplied?: string;
  /** Counts the writes made here; a poll that began before one must not replace what the write put in. */
  private writeEpoch = 0;

  constructor(private readonly options: ClusterControlPlaneOptions) {
    this.now = options.now ?? Date.now;
    this.local = new LocalControlPlane({now: this.now});
    this.shared = new LocalControlPlane({now: this.now});
    this.cluster = {
      updateCluster: (patch) => this.updateCluster(patch),
      sendCommand: (command) => this.sendCommand(command),
      instances: () => this.listInstances(),
      desiredGeneration: () => this.desiredGeneration(),
    };
  }

  // ---- ControlPlane: what the rest of the process reads ----

  state(): DesiredState {
    const local = this.local.state();
    const shared = this.shared.state();
    const logLevel = moreVerbose(local.logLevel, shared.logLevel);
    return {
      // The shared generation: what the instances converge to. A change made on this instance only does not move it.
      generation: shared.generation,
      updatedAt: Math.max(local.updatedAt, shared.updatedAt),
      disabledTools: [...new Set([...local.disabledTools, ...shared.disabledTools])].sort(),
      disabledRules: [...new Set([...local.disabledRules, ...shared.disabledRules])].sort(),
      maintenance: mergeMaintenance(local.maintenance, shared.maintenance),
      ...(logLevel ? {logLevel} : {}),
    };
  }

  appliedGeneration(): number {
    return this.shared.appliedGeneration();
  }

  /** An instance-scope change: this process only. */
  async update(patch: StatePatch): Promise<DesiredState> {
    await this.local.update(patch);
    return this.state();
  }

  subscribe(listener: (state: DesiredState) => void): () => void {
    const offs = [this.local, this.shared].map(plane => plane.subscribe(() => listener(this.state())));
    return () => offs.forEach(off => off());
  }

  isToolDisabled(name: string): boolean {
    return this.local.isToolDisabled(name) || this.shared.isToolDisabled(name);
  }

  isRuleDisabled(name: string): boolean {
    return this.local.isRuleDisabled(name) || this.shared.isRuleDisabled(name);
  }

  maintenance(): {packaging: boolean; validation: boolean; reason?: string} {
    const a = this.local.maintenance();
    const b = this.shared.maintenance();
    const reason = a.reason ?? b.reason;
    return {packaging: a.packaging || b.packaging, validation: a.validation || b.validation, ...(reason !== undefined ? {reason} : {})};
  }

  // ---- lifecycle ----

  /** Polls now and then at every interval. The timer does not keep the process alive. */
  start(): void {
    if (this.timer || this.closed) return;
    void this.sync();
    this.timer = setInterval(() => void this.sync(), this.options.pollIntervalMs);
    this.timer.unref();
  }

  /** Stops polling and closes the store at once. A poll still waiting on it fails quietly: shutdown has a time limit to keep. */
  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    this.timer = undefined;
    const backend = this.backend;
    this.backend = undefined;
    await backend?.close().catch(() => undefined);
  }

  /** One poll: shared state, commands, heartbeat. Never rejects; calls that overlap share one poll. */
  sync(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.running ??= this.poll().finally(() => { this.running = undefined; });
    return this.running;
  }

  private async poll(): Promise<void> {
    try {
      const backend = await this.connected();
      await this.pullState(backend);
      await this.pullCommands(backend);
      await this.pushReport(backend);
      this.succeeded();
    } catch (error) {
      this.failed(error);
    }
  }

  // ---- store access ----

  private connected(): Promise<ClusterBackend> {
    if (this.backend) return Promise.resolve(this.backend);
    this.connecting ??= this.options.connect()
      .then((backend) => {
        if (this.closed) {
          void backend.close().catch(() => undefined);
          throw new ClusterUnavailableError();
        }
        this.backend = backend;
        return backend;
      })
      .finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  /** Logged when an outage starts, not on every poll or call that fails during it. The error class only: messages carry addresses. */
  private failed(error: unknown): void {
    if (this.failing || this.closed) return;
    this.failing = true;
    getLogger().error({event: "admin.control_plane_error", errorClass: errorClass(error)}, "The cluster control plane cannot reach its store; the last state stays in force");
  }

  private succeeded(): void {
    if (!this.failing) return;
    this.failing = false;
    getLogger().info({event: "admin.control_plane_recovered"}, "The cluster control plane reaches its store again");
  }

  private async pullState(backend: ClusterBackend): Promise<void> {
    const epoch = this.writeEpoch;
    const text = await backend.readState();
    // Nothing stored: the store is new or was flushed. Nobody asked for anything to be lifted, so the state stays.
    if (text === null) return;
    const state = parseDesiredState(parseJson(text));
    if (!state) {
      if (!this.rejectedLogged) {
        this.rejectedLogged = true;
        getLogger().error({event: "admin.state_rejected"}, "The stored cluster state is not valid and is ignored; the last good state stays in force");
      }
      return;
    }
    this.rejectedLogged = false;
    // A write made here while this read was on its way is newer than what was read: the next poll sees it.
    if (epoch !== this.writeEpoch) return;
    // The text, not the generation: a store that was flushed and rewritten counts from 1 again.
    if (text !== this.lastApplied) {
      this.lastApplied = text;
      this.shared.replace(state);
    }
  }

  private async pullCommands(backend: ClusterBackend): Promise<void> {
    // The first poll only learns where the log ends: what was ordered before this instance existed is not carried out.
    const head = await backend.commandHead();
    if (this.lastSeq === undefined) {
      this.lastSeq = head;
      return;
    }
    // The numbering went back (a flushed store starts again at 1): read the new log from its start, or every new command, and
    // the ones already in it, would look old.
    if (head < this.lastSeq) this.lastSeq = 0;
    const entries = (await backend.commandsSince(this.lastSeq)).sort((a, b) => a.seq - b.seq);
    for (const {seq, command} of entries) {
      this.lastSeq = seq;
      const parsed = parseCommand(command);
      if (!parsed || (parsed.target !== "all" && parsed.target !== this.options.instanceId)) continue;
      try {
        await this.options.onCommand(parsed);
        getLogger().info({event: "admin.command", type: parsed.type, seq}, "Cluster command carried out");
      } catch (error) {
        getLogger().warn({event: "admin.command_failed", type: parsed.type, seq, errorClass: errorClass(error)}, "A cluster command failed");
      }
    }
  }

  private async pushReport(backend: ClusterBackend): Promise<void> {
    const now = this.now();
    if (this.lastBeat !== undefined && now - this.lastBeat < this.options.heartbeatIntervalMs) return;
    const report = await this.options.report();
    const text = JSON.stringify({id: this.options.instanceId, ...report, appliedGeneration: this.appliedGeneration()});
    // The report is written by a poll, so it cannot come more often than polls do: it must outlive three of whichever is longer.
    await backend.heartbeat(this.options.instanceId, text, 3 * Math.max(this.options.heartbeatIntervalMs, this.options.pollIntervalMs));
    this.lastBeat = now;
  }

  // ---- cluster operations ----

  /** The store, or an unavailable error for the caller; the outage itself is logged here. */
  private async reach(): Promise<ClusterBackend> {
    try {
      return await this.connected();
    } catch (error) {
      this.failed(error);
      throw new ClusterUnavailableError();
    }
  }

  private async guarded<T>(work: (backend: ClusterBackend) => Promise<T>): Promise<T> {
    const backend = await this.reach();
    try {
      const result = await work(backend);
      this.succeeded();
      return result;
    } catch (error) {
      if (error instanceof AdminStateError || error instanceof ClusterUnavailableError) throw error;
      this.failed(error);
      throw new ClusterUnavailableError();
    }
  }

  private updateCluster(patch: StatePatch): Promise<DesiredState> {
    return this.guarded(async (backend) => {
      for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
        if (attempt > 0) await new Promise(resolve => setTimeout(resolve, Math.random() * RETRY_JITTER_MS));
        const text = await backend.readState();
        const now = this.now();
        // An unreadable document is replaced: whoever repairs the state does not have to know what was wrong with it.
        const current = (text === null ? undefined : parseDesiredState(parseJson(text))) ?? emptyState(now);
        const next = reduceState(effectiveState(current, now), patch, now); // refuses a bad patch before anything is written
        const written = JSON.stringify(next);
        if (await backend.compareAndSetState(text, written)) {
          this.writeEpoch++;
          this.lastApplied = written;
          this.shared.replace(next);
          return this.state();
        }
      }
      throw new ClusterUnavailableError(); // another writer got in between every time
    });
  }

  private sendCommand(command: ClusterCommand): Promise<{seq: number}> {
    if (!COMMAND_TYPES.has(command.type) || (command.target !== "all" && !INSTANCE_ID.test(command.target))) {
      return Promise.reject(new AdminStateError("a command needs a known type and a target of `all` or an instance id"));
    }
    return this.guarded(async (backend) => ({seq: await backend.addCommand(JSON.stringify({type: command.type, target: command.target}))}));
  }

  private listInstances(): Promise<InstanceReport[]> {
    return this.guarded(async (backend) =>
      (await backend.instances()).map(parseReport).filter((report): report is InstanceReport => report !== undefined)
        .sort((a, b) => a.id.localeCompare(b.id)));
  }

  private desiredGeneration(): Promise<number> {
    return this.guarded(async (backend) => {
      const text = await backend.readState();
      return text === null ? 0 : parseDesiredState(parseJson(text))?.generation ?? 0;
    });
  }
}
