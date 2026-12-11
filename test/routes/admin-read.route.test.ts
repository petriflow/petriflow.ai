import {afterEach, beforeEach, expect, test, vi} from "vitest";
import type {FastifyInstance} from "fastify";
import {batchRef, clientRef} from "../../src/ts/services/admin/batch-fingerprint";
import {PackageError} from "../../src/ts/services/packaging/app-packaging.service";
import {AUTH, buildAdminApp, UUID} from "./admin-helpers";

const apps: FastifyInstance[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

const META = {appId: "app", name: "App", version: "1"};

function build(options: Parameters<typeof buildAdminApp>[0] = {}) {
  const harness = buildAdminApp(options);
  apps.push(harness.app);
  return harness;
}
const get = (app: FastifyInstance, url: string, headers: Record<string, string> = {}) => app.inject({url, headers});

let nowMs = 0;
beforeEach(() => { nowMs = Date.now(); });

test("/admin/info describes the instance, its capabilities and a hash of the effective configuration", async () => {
  const {app} = build({deps: {startedAt: nowMs - 65_000, now: () => nowMs}});
  const body = (await get(app, "/admin/info")).json();
  expect(body.instance).toMatchObject({id: "pod-a", version: "9.9.9", mode: "LOCAL", startedAt: nowMs - 65_000, uptimeSeconds: 65});
  expect(body.instance.node).toBe(process.version);
  expect(body.capabilities).toEqual({auth: false, mutating: false, cluster: false});
  expect(body.configHash).toMatch(/^[0-9a-f]{12}$/);
  expect(body.config.admin).toMatchObject({tokenConfigured: false});
  expect(body.config.groovy).toHaveProperty("javaOptsLength");
  expect(Array.isArray(body.warnings)).toBe(true);
});

test("/admin/info does not hand out host paths or the addresses of backing services", async () => {
  const {app} = build({env: {VALKEY_ADDRESSES: "10.0.0.5:6379", VALKEY_USERNAME: "svc", VALKEY_PASSWORD: "hunter2", VALKEY_KEY_PREFIX: "internalprefix", PACKAGE_BATCH_STORE: "valkey"}});
  const response = await get(app, "/admin/info");
  const body = response.json();
  expect(body.config).not.toHaveProperty("paths");
  expect(body.config.packaging).not.toHaveProperty("batchDir");
  expect(body.config.valkey).toMatchObject({configured: true, mode: "standalone"});
  for (const secret of ["10.0.0.5", "hunter2", "svc", "internalprefix", process.cwd(), "/tmp/"]) {
    expect(response.body, secret).not.toContain(secret);
  }
  expect(body.configHash).toMatch(/^[0-9a-f]{12}$/);
});

test("/admin/status is polled, so it never builds the batch store; /admin/batches does", async () => {
  const {app, deps} = build();
  const getStore = vi.fn(deps.getStore);
  const peekStore = vi.fn(async () => undefined);
  deps.getStore = getStore;
  deps.peekStore = peekStore;

  expect((await get(app, "/admin/status")).json().batches).toEqual({open: 0, retainedBytes: 0});
  expect(getStore).not.toHaveBeenCalled();
  expect(peekStore).toHaveBeenCalled();

  await get(app, "/admin/batches");
  expect(getStore).toHaveBeenCalledTimes(1);
});

test("capabilities follow the token, and the token never appears", async () => {
  const token = "z".repeat(40);
  const {app} = build({env: {ADMIN_TOKEN: token}});
  const response = await get(app, "/admin/info", {authorization: `Bearer ${token}`});
  expect(response.json().capabilities).toEqual({auth: true, mutating: true, cluster: false});
  expect(response.body).not.toContain(token);
});

test("the config hash changes with the configuration and is the same for the same one", async () => {
  const hash = async (env: NodeJS.ProcessEnv) => (await get(build({env}).app, "/admin/info")).json().configHash;
  expect(await hash({})).toBe(await hash({}));
  expect(await hash({})).not.toBe(await hash({GROOVY_POOL_SIZE: "7"}));
});

test("/admin/status reports readiness, drains, the Groovy pool, memory and the generations", async () => {
  const {app, readiness, plane} = build({deps: {uploadsActive: () => 2}});
  await plane.update({disabledTools: {add: ["get_schema"]}});
  readiness.setAdminDrain(true);

  const response = await get(app, "/admin/status");

  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({
    ready: false, failing: ["accepting"], checks: {started: true, groovy: true, accepting: false},
    draining: {admin: true, shutdown: false},
    groovy: {ready: true, daemons: 2, healthyDaemons: 2, queueLength: 3, inflight: 1},
    uploadsActive: 2,
    batches: {open: 0, retainedBytes: 0},
    desired: {generation: 1}, applied: {generation: 1},
  });
  expect(response.json().memory.rss).toBeGreaterThan(0);
});

test("/admin/status still answers when the batch store cannot", async () => {
  const {app} = build({deps: {peekStore: async () => { throw new PackageError("down", 503); }}});
  const body = (await get(app, "/admin/status")).json();
  expect(body.batches).toBeNull();
  expect(body.ready).toBe(true);
});

test("/admin/versions lists versions with install state and content hash, plus the last sync", async () => {
  const run = {at: "2026-01-01T00:00:00.000Z", status: "synchronized" as const, report: {discoveredVersions: 1, downloadedVersions: [], alreadyInstalledVersions: ["1.2.3"], failedVersions: []}};
  const {app, sync} = build();
  sync.lastRun.mockReturnValue(run);
  const body = (await get(app, "/admin/versions")).json();
  expect(body).toMatchObject({
    mode: "LOCAL", source: "snapshot",
    versions: [{version: "1.2.3", latest: true, prerelease: false, releaseDate: "2026-01-01", installed: true, contentHash: "a".repeat(64)}],
    lastSync: run,
  });
});

test("/admin/versions marks versions that are not installed and omits an unknown hash", async () => {
  const {app} = build({env: {PETRIFLOW_MODE: "REMOTE"}, deps: {storage: {hasVersion: () => false, readVersionDigest: () => undefined}}});
  const body = (await get(app, "/admin/versions")).json();
  expect(body.source).toBe("remote");
  expect(body.versions[0].installed).toBe(false);
  expect(body.versions[0]).not.toHaveProperty("contentHash");
});

test("/admin/batches lists batches by fingerprint only and groups them by client", async () => {
  const {app, store} = build();
  const first = await store.create({metadata: META, clientKey: "203.0.113.9", validationEnabled: true});
  await store.addProcesses(first.id, []);
  const second = await store.create({metadata: META, clientKey: "203.0.113.9"});
  await store.create({metadata: META});

  const response = await get(app, "/admin/batches");
  const body = response.json();

  expect(body).toMatchObject({store: "filesystem", open: 3, truncated: false});
  expect(body.batches).toHaveLength(3);
  expect(body.batches.map((batch: {ref: string}) => batch.ref).sort()).toEqual(
    [first.id, second.id, (await store.list()).find((entry) => !entry.clientKey)!.id].map(batchRef).sort(),
  );
  const forFirst = body.batches.find((batch: {ref: string}) => batch.ref === batchRef(first.id));
  expect(forFirst).toMatchObject({appId: "app", processCount: 0, validate: true, client: clientRef("203.0.113.9")});
  expect(forFirst.ageSeconds).toBeGreaterThanOrEqual(0);
  expect(forFirst.expiresInSeconds).toBeGreaterThan(0);
  expect(body.clients).toEqual([{client: clientRef("203.0.113.9"), batches: 2, retainedBytes: expect.any(Number)}]);
});

test("no admin response contains a batch id or a client address", async () => {
  const {app, store} = build();
  await store.create({metadata: META, clientKey: "203.0.113.9"});
  for (const url of ["/admin/info", "/admin/status", "/admin/versions", "/admin/batches", "/admin/flags", "/admin/cluster"]) {
    const text = (await get(app, url)).body;
    expect(text, url).not.toMatch(UUID);
    expect(text, url).not.toContain("203.0.113.9");
  }
});

test("/admin/batches answers 503 when the store cannot", async () => {
  const {app} = build({deps: {getStore: async () => { throw new PackageError("down", 503); }}});
  const response = await get(app, "/admin/batches");
  expect(response.statusCode).toBe(503);
  expect(response.json()).toEqual({status: "error", error: "Batch store unavailable"});
});

test("/admin/batches caps the listing at 500 entries and says so", async () => {
  const {app, deps} = build();
  const entry = (i: number) => ({
    id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, appId: "app", validationEnabled: false, processCount: 0,
    retainedBytes: 1, createdAt: nowMs, updatedAt: nowMs, expiresAt: nowMs + 60_000,
  });
  deps.getStore = async () => ({list: async () => Array.from({length: 600}, (_u, i) => entry(i)), stats: async () => ({openBatches: 600, retainedBytes: 600})}) as never;
  const body = (await get(app, "/admin/batches")).json();
  expect(body.batches).toHaveLength(500);
  expect(body.truncated).toBe(true);
  expect(body.open).toBe(600);
});

test("/admin/flags shows who disabled what, the maintenance state and the log level", async () => {
  const {app, plane, log} = build({env: {LOG_LEVEL: "warn"}});
  await plane.update({
    disabledTools: {add: ["list_versions"]}, disabledRules: {add: ["place-tokens"]},
    maintenance: {packaging: true, reason: "disk move"}, logLevel: {level: "debug", durationMs: 120_000},
  });
  log.level = "debug";

  const body = (await get(app, "/admin/flags")).json();

  expect(body.generation).toBe(1);
  expect(body.tools.find((tool: {name: string}) => tool.name === "list_versions")).toEqual({name: "list_versions", disabledBy: "admin"});
  expect(body.tools.find((tool: {name: string}) => tool.name === "get_schema")).toEqual({name: "get_schema", disabledBy: null});
  expect(body.rules.find((rule: {name: string}) => rule.name === "place-tokens")).toEqual({name: "place-tokens", disabledBy: "admin"});
  expect(body.maintenance).toMatchObject({packaging: true, validation: false, reason: "disk move"});
  expect(body.logLevel).toMatchObject({configured: "warn", effective: "debug"});
  expect(body.logLevel.until).toBeGreaterThan(Date.now());
  expect(body.unknown).toEqual({tools: [], rules: []});
});

test("/admin/flags marks what the environment disabled and reports unknown names", async () => {
  const {createFeatureFlags} = await import("../../src/ts/services/core/feature-flags.service");
  const flags = createFeatureFlags({PETRIFLOW_DISABLED_TOOLS: "get_schema,nonsense", PETRIFLOW_DISABLED_RULES: "unique-ids,bogus"});
  const {app} = build({deps: {flags}});
  const body = (await get(app, "/admin/flags")).json();
  expect(body.tools.find((tool: {name: string}) => tool.name === "get_schema").disabledBy).toBe("environment");
  expect(body.rules.find((rule: {name: string}) => rule.name === "unique-ids").disabledBy).toBe("environment");
  expect(body.unknown).toEqual({tools: ["nonsense"], rules: ["bogus"]});
});

test("/admin/cluster lists this instance when there is no cluster control plane", async () => {
  const {app} = build();
  const body = (await get(app, "/admin/cluster")).json();
  expect(body).toMatchObject({scope: "instance", clusterAvailable: false});
  expect(body.instances).toHaveLength(1);
  expect(body.instances[0]).toMatchObject({
    id: "pod-a", version: "9.9.9", mode: "LOCAL", ready: true, draining: false,
    groovy: {healthy: 2, daemons: 2, queue: 3}, generation: 0, appliedGeneration: 0,
    versions: [{version: "1.2.3", contentHash: "a".repeat(64)}],
  });
  expect(body.instances[0].configHash).toMatch(/^[0-9a-f]{12}$/);
});

test("/admin/cluster shows an instance that an operator drained as draining", async () => {
  const {app, readiness} = build();
  readiness.setAdminDrain(true);
  const body = (await get(app, "/admin/cluster")).json();
  expect(body.instances[0]).toMatchObject({ready: false, draining: true});
});

test("without admin dependencies the internal app has no admin routes", async () => {
  const {app} = build({withoutAdmin: true});
  expect((await get(app, "/admin/info")).statusCode).toBe(404);
});

test("read routes need the token when one is configured", async () => {
  const token = "q".repeat(40);
  const {app} = build({env: {ADMIN_TOKEN: token}});
  for (const url of ["/admin/info", "/admin/status", "/admin/versions", "/admin/batches", "/admin/flags", "/admin/cluster"]) {
    expect((await get(app, url)).statusCode, url).toBe(401);
    expect((await get(app, url, {authorization: `Bearer ${token}`})).statusCode, url).toBe(200);
  }
});

test("the sync status route exists only in REMOTE mode and reports the last run or null", async () => {
  const local = build();
  expect((await get(local.app, "/admin/petriflow/sync/status")).statusCode).toBe(404);

  const remote = build({env: {PETRIFLOW_MODE: "REMOTE"}});
  expect((await get(remote.app, "/admin/petriflow/sync/status")).json()).toEqual({lastRun: null});
  const run = {at: "2026-01-01T00:00:00.000Z", status: "failed" as const, error: "GitHub is down"};
  remote.sync.lastRun.mockReturnValue(run);
  expect((await get(remote.app, "/admin/petriflow/sync/status")).json()).toEqual({lastRun: run});
});

test("AUTH helper is a valid bearer header for the shared test token", () => {
  expect(AUTH.authorization.startsWith("Bearer ")).toBe(true);
});
