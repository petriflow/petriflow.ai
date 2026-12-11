import {vi} from "vitest";
import type {FastifyBaseLogger, FastifyInstance} from "fastify";
import {buildInternalApp} from "../../src/ts/http/internal-server";
import {Readiness} from "../../src/ts/http/readiness.service";
import {LocalControlPlane, type ControlPlane} from "../../src/ts/services/admin/admin-state.service";
import {buildReport, executeCommand, type AdminDeps} from "../../src/ts/services/admin/admin-view.service";
import {ClusterControlPlane} from "../../src/ts/services/admin/cluster-control-plane.service";
import {FakeClusterBackend} from "../services/cluster-backend.fake";
import {createFeatureFlags, knownToolNames} from "../../src/ts/services/core/feature-flags.service";
import {MemoryBatchStore, type PackageBatchLimits} from "../../src/ts/services/packaging/package-batch.service";
import {testConfig} from "../http/helpers";

export const TOKEN = "t".repeat(16) + "OKEN".repeat(4) + "-admin-token";
export const AUTH = {authorization: `Bearer ${TOKEN}`};

export const LIMITS: PackageBatchLimits = {
  maxProcesses: 100, maxPackageBytes: 50 * 1024 * 1024, maxBatches: 10, maxRetainedBytes: 200 * 1024 * 1024,
  idleTtlMs: 30 * 60_000, maxLifetimeMs: 2 * 60 * 60_000, maxBatchesPerClient: 0,
};

export const RULES = ["unique-ids", "place-tokens", "action-validation"];

export interface AdminHarnessOptions {
  env?: NodeJS.ProcessEnv;
  deps?: Partial<AdminDeps>;
  logger?: FastifyBaseLogger;
  /** No admin deps at all (the internal app as it was before the admin API). */
  withoutAdmin?: boolean;
  /** A cluster control plane over a fake shared store (pass `backend` to put several instances on the same one). */
  cluster?: {backend?: FakeClusterBackend; instanceId?: string};
  /** A folder of admin UI files (a fixture); the real one is `src/admin-ui`. */
  adminUiDir?: string;
}

/** An internal app wired with fakes for everything the admin routes read or drive. */
export function buildAdminApp(options: AdminHarnessOptions = {}) {
  const readiness = new Readiness(() => ({ready: true}));
  readiness.markStarted();
  readiness.markGroovyWarm();
  const backend = options.cluster?.backend ?? new FakeClusterBackend();
  // Built before `deps` and reading it later: the plane reports and obeys through the same deps the routes use.
  let late!: AdminDeps;
  const plane: ControlPlane = options.cluster
    ? new ClusterControlPlane({
      connect: async () => backend.connection(),
      instanceId: options.cluster.instanceId ?? "pod-a",
      pollIntervalMs: 60_000, heartbeatIntervalMs: 10_000,
      report: () => buildReport(late),
      onCommand: (command) => executeCommand(late, command),
    })
    : new LocalControlPlane();
  const store = new MemoryBatchStore(LIMITS);
  const groovy = {
    health: vi.fn(() => ({ready: true, daemons: 2, healthyDaemons: 2, queueLength: 3})),
    inflight: vi.fn(() => 1),
    restartDaemons: vi.fn(() => ({restarted: 2, deferred: 0})),
  };
  const sync = {
    sync: vi.fn(async () => ({discoveredVersions: 1, downloadedVersions: ["1.0.0"], alreadyInstalledVersions: [], failedVersions: []})),
    lastRun: vi.fn(() => undefined as ReturnType<AdminDeps["sync"]["lastRun"]>),
  };
  const config = testConfig(options.env);
  const log = {level: config.log.level as string};
  const deps: AdminDeps = {
    config, readiness, controlPlane: plane, groovy,
    getStore: async () => store,
    peekStore: async () => store,
    sync,
    versions: {listVersions: () => [{version: "1.2.3", releaseDate: "2026-01-01", prerelease: false, latest: true}]},
    storage: {hasVersion: () => true, readVersionDigest: () => "a".repeat(64)},
    flags: createFeatureFlags({}),
    knownTools: knownToolNames,
    ruleNames: () => RULES,
    log,
    version: "9.9.9",
    instanceId: options.cluster?.instanceId ?? "pod-a",
    startedAt: Date.now() - 5_000,
    uploadsActive: () => 0,
    ...options.deps,
  };
  late = deps;
  const app: FastifyInstance = buildInternalApp({
    config, readiness, syncService: sync, logger: options.logger,
    ...(options.withoutAdmin ? {} : {admin: deps}),
    adminUiDir: options.adminUiDir,
  });
  return {app, deps, readiness, plane, store, groovy, sync, config, log, backend};
}

export const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
