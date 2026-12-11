import {getLogger} from "../core/logger.service";
import {getSingleton} from "../core/singleton-registry.service";

/**
 * The runtime state an operator can change without a redeploy ("desired state"): kill switches for tools and rules,
 * maintenance and a temporary log level. It only ever tightens what the environment configured: it adds disabled
 * features, refuses work, or logs more. Enforcement points read it synchronously through {@link getControlPlane}; the
 * implementation behind it decides where the state lives (this process now, a shared store for a fleet later).
 */

export const RUNTIME_LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace"] as const;
export type RuntimeLogLevel = typeof RUNTIME_LOG_LEVELS[number];

export interface MaintenanceState {
  packaging: boolean;
  validation: boolean;
  /** Free text for operators (logs and the admin API); never shown to clients. */
  reason?: string;
  /** Epoch ms after which maintenance is over by itself. */
  until?: number;
}

export interface DesiredState {
  /** Starts at 0 and goes up by one per update; an instance reports the generation it applied. */
  generation: number;
  updatedAt: number;
  /** Runtime additions to PETRIFLOW_DISABLED_TOOLS / _RULES, sorted. */
  disabledTools: string[];
  disabledRules: string[];
  maintenance: MaintenanceState;
  /** Absent when the configured level is in force. */
  logLevel?: {level: RuntimeLogLevel; until: number};
}

export interface NameListPatch {
  add?: string[];
  remove?: string[];
}

export interface StatePatch {
  disabledTools?: NameListPatch;
  disabledRules?: NameListPatch;
  maintenance?: {
    packaging?: boolean;
    validation?: boolean;
    /** `null` removes the reason. */
    reason?: string | null;
    /** From now; `null` removes the deadline. */
    durationMs?: number | null;
  };
  /** `null` goes back to the configured level. */
  logLevel?: {level: RuntimeLogLevel; durationMs: number} | null;
}

/** A one-shot order for one instance (`target` is its id) or every instance (`all`). Executed once by each instance that sees it. */
export interface ClusterCommand {
  type: "drain" | "resume" | "groovy_restart";
  target: "all" | string;
}

/** One instance as the registry shows it (what its heartbeat carried). */
export interface InstanceReport {
  id: string;
  version: string;
  mode: string;
  ready: boolean;
  draining: boolean;
  uptimeSeconds: number;
  groovy: {healthy: number; daemons: number; queue: number};
  /** The shared generation this instance has applied. */
  appliedGeneration: number;
  configHash: string;
  versions: Array<{version: string; contentHash?: string}>;
}

/** The control plane could not reach its shared store; nothing was changed. */
export class ClusterUnavailableError extends Error {
  constructor() {
    super("cluster control plane unavailable");
    this.name = "ClusterUnavailableError";
  }
}

export const isClusterUnavailableError = (error: unknown): error is ClusterUnavailableError =>
  error instanceof Error && error.name === "ClusterUnavailableError";

export interface ClusterOperations {
  /** Changes the state every instance applies. Rejects with {@link ClusterUnavailableError} when the store cannot be reached. */
  updateCluster(patch: StatePatch): Promise<DesiredState>;
  /** Rejects with {@link ClusterUnavailableError}. `seq` orders commands. */
  sendCommand(command: ClusterCommand): Promise<{seq: number}>;
  /** Every live instance. Rejects with {@link ClusterUnavailableError}. */
  instances(): Promise<InstanceReport[]>;
  /** The generation currently stored (what instances converge to). Rejects with {@link ClusterUnavailableError}. */
  desiredGeneration(): Promise<number>;
}

export interface ControlPlane {
  readonly kind: "local" | "valkey";
  /** True when an update reaches every instance of a deployment, not only this process. */
  readonly clusterCapable: boolean;
  /** The state in force now: parts whose deadline passed are already gone. */
  state(): DesiredState;
  /** The generation of the state this process has applied (what it reports to the cluster registry). */
  appliedGeneration(): number;
  /** Present exactly when `clusterCapable`: what a plane that reaches every instance can do beyond this process. */
  readonly cluster?: ClusterOperations;
  update(patch: StatePatch): Promise<DesiredState>;
  subscribe(listener: (state: DesiredState) => void): () => void;
  /** Runtime additions only: the environment floor is the caller's business. */
  isToolDisabled(name: string): boolean;
  isRuleDisabled(name: string): boolean;
  maintenance(): {packaging: boolean; validation: boolean; reason?: string};
}

/** A patch the plane refuses; nothing was changed. */
export class AdminStateError extends Error {
  constructor(message: string, readonly code: "invalid" = "invalid") {
    super(message);
    this.name = "AdminStateError";
  }
}

/**
 * True for an {@link AdminStateError} from any copy of this module: the xmcp adapter bundle and the main process each carry
 * their own class while sharing the plane singleton, so `instanceof` can be false for an error the other copy threw.
 */
export function isAdminStateError(error: unknown): error is AdminStateError {
  return error instanceof Error && error.name === "AdminStateError";
}

const NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const MAX_NAMES = 64;
const MAX_REASON = 200;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;
const MAINTENANCE_MS = {min: 1_000, max: 7 * 24 * 3_600_000};
const LOG_LEVEL_MS = {min: 60_000, max: 24 * 3_600_000};

function refuse(message: string): never {
  throw new AdminStateError(message);
}

function checkNames(what: string, names: string[] | undefined): void {
  if (names === undefined) return;
  if (!Array.isArray(names) || names.length > MAX_NAMES) refuse(`${what}: at most ${MAX_NAMES} names per list`);
  for (const name of names) {
    if (typeof name !== "string" || !NAME.test(name)) refuse(`${what}: names are 1 to 64 letters, digits, "_", "." or "-"`);
  }
}

function checkDuration(what: string, value: number, range: {min: number; max: number}): void {
  if (!Number.isInteger(value) || value < range.min || value > range.max) {
    refuse(`${what} must be a whole number of milliseconds from ${range.min} to ${range.max}`);
  }
}

function validate(patch: StatePatch): void {
  checkNames("disabledTools.add", patch.disabledTools?.add);
  checkNames("disabledTools.remove", patch.disabledTools?.remove);
  checkNames("disabledRules.add", patch.disabledRules?.add);
  checkNames("disabledRules.remove", patch.disabledRules?.remove);

  const maintenance = patch.maintenance;
  if (maintenance) {
    const {reason, durationMs} = maintenance;
    if (typeof reason === "string" && (reason.length > MAX_REASON || CONTROL_CHARACTER.test(reason))) {
      refuse(`maintenance.reason must be at most ${MAX_REASON} characters without control characters`);
    }
    if (typeof durationMs === "number") checkDuration("maintenance.durationMs", durationMs, MAINTENANCE_MS);
  }

  const logLevel = patch.logLevel;
  if (logLevel) {
    if (!RUNTIME_LOG_LEVELS.includes(logLevel.level)) refuse(`logLevel.level must be one of ${RUNTIME_LOG_LEVELS.join(", ")}`);
    checkDuration("logLevel.durationMs", logLevel.durationMs, LOG_LEVEL_MS);
  }
}

/** The state before anything was changed. */
export function emptyState(now: number): DesiredState {
  return {generation: 0, updatedAt: now, disabledTools: [], disabledRules: [], maintenance: {packaging: false, validation: false}};
}

/** The state with every part whose deadline has passed removed. */
export function effectiveState(state: DesiredState, now: number): DesiredState {
  const maintenanceOver = state.maintenance.until !== undefined && now >= state.maintenance.until;
  const logLevel = state.logLevel && now < state.logLevel.until ? {...state.logLevel} : undefined;
  return {
    generation: state.generation,
    updatedAt: state.updatedAt,
    disabledTools: [...state.disabledTools],
    disabledRules: [...state.disabledRules],
    maintenance: maintenanceOver ? {packaging: false, validation: false} : {...state.maintenance},
    ...(logLevel ? {logLevel} : {}),
  };
}

/**
 * The state after `patch`, one generation later. Pure: the same rules for the state of this process and for the state shared
 * through Valkey. `current` is what is in force now (see {@link effectiveState}), so a maintenance whose deadline passed is
 * not brought back by an unrelated update. Throws {@link AdminStateError} and changes nothing when the patch is refused.
 */
export function reduceState(current: DesiredState, patch: StatePatch, now: number): DesiredState {
  validate(patch);

  const tools = new Set(current.disabledTools);
  for (const name of patch.disabledTools?.add ?? []) tools.add(name);
  for (const name of patch.disabledTools?.remove ?? []) tools.delete(name);
  const rules = new Set(current.disabledRules);
  for (const name of patch.disabledRules?.add ?? []) rules.add(name);
  for (const name of patch.disabledRules?.remove ?? []) rules.delete(name);

  let maintenance: MaintenanceState = {...current.maintenance};
  const change = patch.maintenance;
  if (change) {
    if (change.packaging !== undefined) maintenance.packaging = change.packaging;
    if (change.validation !== undefined) maintenance.validation = change.validation;
    if (change.reason === null || change.reason === "") delete maintenance.reason;
    else if (change.reason !== undefined) maintenance.reason = change.reason;
    if (change.durationMs === null) delete maintenance.until;
    else if (change.durationMs !== undefined) maintenance.until = now + change.durationMs;
  }
  if (!maintenance.packaging && !maintenance.validation) {
    // A reason or a deadline for maintenance that is not on would be dropped without a word: say so instead.
    if (change && (typeof change.durationMs === "number" || (typeof change.reason === "string" && change.reason !== ""))) {
      refuse("maintenance.reason and maintenance.durationMs need packaging or validation to be switched on");
    }
    maintenance = {packaging: false, validation: false};
  }

  let logLevel = current.logLevel;
  if (patch.logLevel === null) logLevel = undefined;
  else if (patch.logLevel) logLevel = {level: patch.logLevel.level, until: now + patch.logLevel.durationMs};

  return {
    generation: current.generation + 1,
    updatedAt: now,
    disabledTools: [...tools].sort(),
    disabledRules: [...rules].sort(),
    maintenance,
    ...(logLevel ? {logLevel} : {}),
  };
}

const isNameList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= MAX_NAMES && value.every((name) => typeof name === "string" && NAME.test(name));

/**
 * A state document read from a shared store, or undefined when it is not one. The same shape and limits as a patch: the
 * store is trusted, but a buggy writer or a version skew must not be able to put the plane into a state it never allows.
 */
export function parseDesiredState(value: unknown): DesiredState | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  if (!Number.isSafeInteger(v.generation) || (v.generation as number) < 0) return undefined;
  if (typeof v.updatedAt !== "number" || !Number.isFinite(v.updatedAt)) return undefined;
  if (!isNameList(v.disabledTools) || !isNameList(v.disabledRules)) return undefined;

  const m = v.maintenance as Record<string, unknown> | undefined;
  if (!m || typeof m !== "object" || typeof m.packaging !== "boolean" || typeof m.validation !== "boolean") return undefined;
  if (m.reason !== undefined && (typeof m.reason !== "string" || m.reason.length > MAX_REASON || CONTROL_CHARACTER.test(m.reason))) return undefined;
  // A deadline further away than a patch could have set it is not one this server wrote: refuse it (a timer cannot hold it either).
  if (m.until !== undefined && (typeof m.until !== "number" || !Number.isFinite(m.until) || m.until > v.updatedAt + MAINTENANCE_MS.max)) return undefined;

  const l = v.logLevel as Record<string, unknown> | undefined;
  if (l !== undefined && (typeof l !== "object" || l === null || !RUNTIME_LOG_LEVELS.includes(l.level as RuntimeLogLevel)
    || typeof l.until !== "number" || !Number.isFinite(l.until) || l.until > v.updatedAt + LOG_LEVEL_MS.max)) return undefined;

  return {
    generation: v.generation as number,
    updatedAt: v.updatedAt,
    disabledTools: [...new Set(v.disabledTools)].sort(),
    disabledRules: [...new Set(v.disabledRules)].sort(),
    maintenance: {
      packaging: m.packaging, validation: m.validation,
      ...(m.reason !== undefined ? {reason: m.reason as string} : {}),
      ...(m.until !== undefined ? {until: m.until as number} : {}),
    },
    ...(l ? {logLevel: {level: l.level as RuntimeLogLevel, until: l.until as number}} : {}),
  };
}

export interface LocalControlPlaneOptions {
  now?: () => number;
}

/** State in this process's memory: lost on restart, not shared with other instances. */
export class LocalControlPlane implements ControlPlane {
  readonly kind = "local";
  readonly clusterCapable = false;

  private readonly now: () => number;
  private readonly listeners = new Set<(state: DesiredState) => void>();
  private current: DesiredState;

  constructor(options: LocalControlPlaneOptions = {}) {
    this.now = options.now ?? Date.now;
    this.current = emptyState(this.now());
  }

  state(): DesiredState {
    return effectiveState(this.current, this.now());
  }

  appliedGeneration(): number {
    return this.current.generation;
  }

  async update(patch: StatePatch): Promise<DesiredState> {
    this.current = reduceState(this.state(), patch, this.now());
    const state = this.state();
    this.notify(state);
    return state;
  }

  /**
   * Takes over a state read from elsewhere (the shared state of a cluster). Listeners are told when the state changed.
   * No validation here: callers pass what {@link parseDesiredState} accepted.
   */
  replace(state: DesiredState): void {
    // Content, not generation: a store that was flushed and rewritten starts counting again, so the same generation can mean
    // a different state.
    const changed = JSON.stringify(state) !== JSON.stringify(this.current);
    this.current = state;
    if (changed) this.notify(this.state());
  }

  private notify(state: DesiredState): void {
    for (const listener of this.listeners) {
      try {
        listener(state);
      } catch (error) {
        getLogger().warn({event: "admin.listener_failed", errorClass: (error as Error)?.name ?? "Error"}, "A control plane listener failed");
      }
    }
  }

  subscribe(listener: (state: DesiredState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  isToolDisabled(name: string): boolean {
    return this.current.disabledTools.includes(name);
  }

  isRuleDisabled(name: string): boolean {
    return this.current.disabledRules.includes(name);
  }

  /** Read on every packaging request, validation call and Groovy job: no copying, no sorting. */
  maintenance(): {packaging: boolean; validation: boolean; reason?: string} {
    const {packaging, validation, reason, until} = this.current.maintenance;
    if (until !== undefined && this.now() >= until) return {packaging: false, validation: false};
    return {packaging, validation, ...(reason !== undefined ? {reason} : {})};
  }
}

// Both module graphs (the main process and the xmcp adapter, which holds the MCP middleware) must see the same plane.
const holder = getSingleton<{current: ControlPlane}>("netgrif.petriflow.ai/control-plane", () => ({current: new LocalControlPlane()}));

export function getControlPlane(): ControlPlane {
  return holder.current;
}

/** Used at startup to choose the implementation, and by tests. */
export function setControlPlane(plane: ControlPlane): void {
  holder.current = plane;
}
