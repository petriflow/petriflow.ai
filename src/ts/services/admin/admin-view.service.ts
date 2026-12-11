import {createHash} from "node:crypto";
import type {Readiness} from "../../http/readiness.service";
import {isClusterUnavailableError, type ClusterCommand, type ControlPlane} from "./admin-state.service";
import {batchRef, clientRef} from "./batch-fingerprint";
import {configWarnings} from "../core/config-warnings";
import {summarizeConfig, type Config} from "../core/config.service";
import type {FeatureFlags} from "../core/feature-flags.service";
import type {PackageBatchStore} from "../packaging/package-batch.service";
import type {PetriflowVersion, SyncReport, SyncRun} from "../petriflow/release-sync.service";

/** Everything the admin routes read or drive. Injected, so the routes are tested without a real server behind them. */
export interface AdminDeps {
  config: Config;
  readiness: Pick<Readiness, "check" | "setAdminDrain" | "adminDraining" | "shuttingDown">;
  controlPlane: ControlPlane;
  groovy: {
    health(): {ready: boolean; daemons: number; healthyDaemons: number; queueLength: number};
    inflight(): number;
    restartDaemons(): {restarted: number; deferred: number};
  };
  /** The packaging batch store (created on first use), or undefined when the packaging routes are not registered. */
  getStore: () => Promise<PackageBatchStore | undefined>;
  /** The store only if it already exists: for polled routes (`/admin/status`), which must not start a Valkey connection. */
  peekStore: () => Promise<PackageBatchStore | undefined>;
  sync: {sync(): Promise<SyncReport>; lastRun(): SyncRun | undefined};
  versions: {listVersions(): PetriflowVersion[]};
  storage: {hasVersion(version: string): boolean; readVersionDigest(version: string): string | undefined};
  /** The environment floor of disabled tools and rules. */
  flags: FeatureFlags;
  knownTools: readonly string[];
  ruleNames: () => string[];
  /** The process logger: only its `level` is read and, by the log-level route, changed through the control plane. */
  log: {level: string};
  version: string;
  instanceId: string;
  startedAt: number;
  uploadsActive: () => number;
  now?: () => number;
}

/** The batch store could not answer. The route maps it to 503 and logs `errorClass`; the store has logged the cause (without ids). */
export class AdminStoreError extends Error {
  constructor(readonly errorClass: string) {
    super("Batch store unavailable");
    this.name = "AdminStoreError";
  }
}

/** A class name that is safe to log: the message and stack of a store error can carry addresses, keys and batch ids. */
export function errorClassOf(error: unknown): string {
  const name = (error as {name?: unknown} | undefined)?.name;
  return typeof name === "string" ? name.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 60) || "Error" : "Error";
}

/**
 * The effective configuration as an operator may see it through an endpoint that is open when no ADMIN_TOKEN is set:
 * without host paths, and without the addresses and key prefix of backing services (those stay in the startup log).
 */
function adminConfigView(config: Config) {
  const {paths: _paths, ...summary} = summarizeConfig(config);
  const {batchDir: _batchDir, ...packaging} = summary.packaging;
  const {addresses: _addresses, keyPrefix: _keyPrefix, ...valkey} = summary.valkey;
  return {...summary, packaging, valkey};
}

const MAX_LISTED_BATCHES = 500;
const clock = (deps: AdminDeps) => deps.now?.() ?? Date.now();

/** A version string that is not valid semver makes the storage throw; for a listing it simply is not installed. */
function attempt<T>(work: () => T, fallback: T): T {
  try {
    return work();
  } catch {
    return fallback;
  }
}

export function configHash(config: Config): string {
  return createHash("sha256").update(JSON.stringify(summarizeConfig(config))).digest("hex").slice(0, 12);
}

export function capabilities(deps: AdminDeps) {
  const mutating = Boolean(deps.config.admin.token);
  return {auth: mutating, mutating, cluster: deps.controlPlane.clusterCapable};
}

function versionHashes(deps: AdminDeps) {
  return deps.versions.listVersions().map(({version}) => {
    const contentHash = attempt(() => deps.storage.readVersionDigest(version), undefined);
    return {version, ...(contentHash ? {contentHash} : {})};
  });
}

export function buildInfo(deps: AdminDeps) {
  return {
    instance: {
      id: deps.instanceId,
      version: deps.version,
      mode: deps.config.mode,
      startedAt: deps.startedAt,
      uptimeSeconds: Math.max(0, Math.floor((clock(deps) - deps.startedAt) / 1000)),
      node: process.version,
    },
    capabilities: capabilities(deps),
    config: adminConfigView(deps.config),
    configHash: configHash(deps.config),
    warnings: configWarnings(deps.config),
  };
}

export async function buildStatus(deps: AdminDeps) {
  const report = await deps.readiness.check();
  const memory = process.memoryUsage();
  const generation = deps.controlPlane.state().generation;
  // Polled by dashboards: never creates the store. Until the first batch request there is none, and nothing is held.
  let batches: {open: number; retainedBytes: number} | null = {open: 0, retainedBytes: 0};
  try {
    const stats = await (await deps.peekStore())?.stats();
    if (stats) batches = {open: stats.openBatches, retainedBytes: stats.retainedBytes};
  } catch {
    batches = null;
  }
  return {
    ready: report.ready,
    failing: report.failing,
    checks: report.checks,
    draining: {admin: deps.readiness.adminDraining(), shutdown: deps.readiness.shuttingDown()},
    groovy: {...deps.groovy.health(), inflight: deps.groovy.inflight()},
    uploadsActive: deps.uploadsActive(),
    batches,
    memory: {rss: memory.rss, heapUsed: memory.heapUsed},
    desired: {generation},
    // What this instance has taken over. Equal to desired for a process on its own; behind it for an instance that has not
    // polled the shared state yet (the cluster view lists every instance's value).
    applied: {generation: deps.controlPlane.appliedGeneration()},
  };
}

export function buildVersions(deps: AdminDeps) {
  const lastSync = deps.sync.lastRun();
  return {
    mode: deps.config.mode,
    source: deps.config.mode === "LOCAL" ? "snapshot" : "remote",
    versions: deps.versions.listVersions().map((entry) => {
      const contentHash = attempt(() => deps.storage.readVersionDigest(entry.version), undefined);
      return {
        version: entry.version,
        latest: entry.latest,
        prerelease: entry.prerelease,
        releaseDate: entry.releaseDate,
        installed: attempt(() => deps.storage.hasVersion(entry.version), false),
        ...(contentHash ? {contentHash} : {}),
      };
    }),
    ...(lastSync ? {lastSync} : {}),
  };
}

export async function buildBatches(deps: AdminDeps) {
  const now = clock(deps);
  let entries;
  try {
    entries = (await (await deps.getStore())?.list()) ?? [];
  } catch (error) {
    throw new AdminStoreError(errorClassOf(error));
  }

  const clients = new Map<string, {batches: number; retainedBytes: number}>();
  for (const entry of entries) {
    if (!entry.clientKey) continue;
    const key = clientRef(entry.clientKey);
    const held = clients.get(key) ?? {batches: 0, retainedBytes: 0};
    held.batches++;
    held.retainedBytes += entry.retainedBytes;
    clients.set(key, held);
  }

  return {
    store: deps.config.packaging.batchStore,
    open: entries.length,
    retainedBytes: entries.reduce((sum, entry) => sum + entry.retainedBytes, 0),
    truncated: entries.length > MAX_LISTED_BATCHES,
    batches: entries.slice(0, MAX_LISTED_BATCHES).map((entry) => ({
      ref: batchRef(entry.id),
      appId: entry.appId,
      processCount: entry.processCount,
      retainedBytes: entry.retainedBytes,
      ageSeconds: Math.max(0, Math.floor((now - entry.createdAt) / 1000)),
      expiresInSeconds: Math.max(0, Math.floor((entry.expiresAt - now) / 1000)),
      validate: entry.validationEnabled,
      ...(entry.clientKey ? {client: clientRef(entry.clientKey)} : {}),
    })),
    clients: [...clients].map(([client, held]) => ({client, ...held})),
  };
}

export function buildFlags(deps: AdminDeps) {
  const state = deps.controlPlane.state();
  const disabledBy = (enabledByEnvironment: boolean, byAdmin: boolean) =>
    !enabledByEnvironment ? "environment" : byAdmin ? "admin" : null;
  const ruleNames = deps.ruleNames();
  return {
    generation: state.generation,
    tools: deps.knownTools.map((name) => ({name, disabledBy: disabledBy(deps.flags.isToolEnabled(name), state.disabledTools.includes(name))})),
    rules: ruleNames.map((name) => ({name, disabledBy: disabledBy(deps.flags.isRuleEnabled(name), state.disabledRules.includes(name))})),
    maintenance: state.maintenance,
    logLevel: {
      configured: deps.config.log.level,
      effective: deps.log.level,
      ...(state.logLevel ? {until: state.logLevel.until} : {}),
    },
    unknown: {tools: deps.flags.unknownToolNames(deps.knownTools), rules: deps.flags.unknownRuleNames(ruleNames)},
  };
}

/** One instance as the cluster listing shows it; a shared control plane lists every instance with the same fields. */
export async function buildInstanceSummary(deps: AdminDeps) {
  const report = await deps.readiness.check();
  const health = deps.groovy.health();
  const generation = deps.controlPlane.state().generation;
  return {
    id: deps.instanceId,
    version: deps.version,
    mode: deps.config.mode,
    ready: report.ready,
    draining: deps.readiness.adminDraining() || deps.readiness.shuttingDown(),
    uptimeSeconds: Math.max(0, Math.floor((clock(deps) - deps.startedAt) / 1000)),
    groovy: {healthy: health.healthyDaemons, daemons: health.daemons, queue: health.queueLength},
    generation,
    appliedGeneration: deps.controlPlane.appliedGeneration(),
    configHash: configHash(deps.config),
    versions: versionHashes(deps),
  };
}

/**
 * What a heartbeat carries: this instance's summary without the id and generations, which the control plane adds from what it
 * knows. The registry, not a call to the other pods, is the only way the cluster view learns about them.
 */
export async function buildReport(deps: AdminDeps) {
  const {id: _id, generation: _generation, appliedGeneration: _applied, ...report} = await buildInstanceSummary(deps);
  return report;
}

/** Runs a command that came through the cluster control plane (or the route, for this instance). */
export function executeCommand(deps: Pick<AdminDeps, "readiness" | "groovy">, command: ClusterCommand): void {
  switch (command.type) {
    case "drain": deps.readiness.setAdminDrain(true); break;
    case "resume": deps.readiness.setAdminDrain(false); break;
    case "groovy_restart": deps.groovy.restartDaemons(); break;
  }
}

export async function buildCluster(deps: AdminDeps) {
  const self = await buildInstanceSummary(deps);
  const cluster = deps.controlPlane.cluster;
  if (!cluster) return {scope: "instance" as const, clusterAvailable: false, instances: [self]};

  try {
    const [registered, desiredGeneration] = await Promise.all([cluster.instances(), cluster.desiredGeneration()]);
    // This instance is always listed with what it is now, not with its last heartbeat (or nothing, before its first one).
    const instances = [...registered.filter((report) => report.id !== self.id), self].sort((a, b) => a.id.localeCompare(b.id));
    return {
      scope: "cluster" as const,
      clusterAvailable: true,
      desiredGeneration,
      converged: instances.filter((instance) => instance.appliedGeneration === desiredGeneration).length,
      total: instances.length,
      instances,
    };
  } catch (error) {
    if (!isClusterUnavailableError(error)) throw error;
    // The store cannot be reached: say so, and still show this instance.
    return {scope: "instance" as const, clusterAvailable: true, degraded: true, instances: [self]};
  }
}
