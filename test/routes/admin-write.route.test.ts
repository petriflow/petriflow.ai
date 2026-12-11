import {afterEach, expect, test, vi} from "vitest";
import type {FastifyInstance} from "fastify";
import {createLogger} from "../../src/ts/services/core/logger.service";
import {LogCapture} from "../logging/capture";
import {AUTH, buildAdminApp, TOKEN, UUID} from "./admin-helpers";

// Lets one test make two batches share a reference (a collision of 8 hex digits is otherwise out of reach).
vi.mock("../../src/ts/services/admin/batch-fingerprint", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/ts/services/admin/batch-fingerprint")>();
  return {...actual, batchRef: (id: string) => id.startsWith("collide") ? "deadbeef" : actual.batchRef(id)};
});
import {batchRef, clientRef} from "../../src/ts/services/admin/batch-fingerprint";

const apps: FastifyInstance[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

const META = {appId: "app", name: "App", version: "1"};


/** The token is set unless a test blanks it (`env: {ADMIN_TOKEN: ""}` means unset, like an empty variable in a manifest). */
function build(options: Parameters<typeof buildAdminApp>[0] = {}) {
  const out = new LogCapture();
  const harness = buildAdminApp({
    logger: createLogger({destination: out, level: "debug"}),
    ...options,
    env: {ADMIN_TOKEN: TOKEN, ...options.env},
  });
  apps.push(harness.app);
  return {...harness, out};
}
type Harness = ReturnType<typeof build>;

/** Like curl: a JSON content type only goes with a body (Fastify refuses an empty body that claims to be JSON). */
const send = (app: FastifyInstance, method: "POST" | "PUT" | "DELETE", url: string, body?: unknown, headers: Record<string, string> = AUTH) =>
  app.inject({
    method, url,
    headers: body === undefined || "content-type" in headers ? headers : {...headers, "content-type": "application/json"},
    ...(body === undefined ? {} : {payload: typeof body === "string" ? body : JSON.stringify(body)}),
  });

const MUTATING: Array<["POST" | "PUT" | "DELETE", string]> = [
  ["POST", "/admin/drain"], ["POST", "/admin/resume"], ["POST", "/admin/groovy/restart"],
  ["DELETE", "/admin/batches/abcdef12"], ["POST", "/admin/batches/sweep"], ["POST", "/admin/batches/purge?client=c-abcdef12"],
  ["PUT", "/admin/flags"], ["PUT", "/admin/maintenance"], ["PUT", "/admin/log-level"], ["DELETE", "/admin/log-level"],
];

test.each(MUTATING)("without ADMIN_TOKEN %s %s does not exist", async (method, url) => {
  const {app} = build({env: {ADMIN_TOKEN: ""}});
  expect((await send(app, method, url, {})).statusCode).toBe(404);
});

test.each(MUTATING)("with ADMIN_TOKEN %s %s needs the token", async (method, url) => {
  const {app} = build();
  expect((await send(app, method, url, {}, {"content-type": "application/json"})).statusCode).toBe(401);
});

test("drain takes the instance out of readiness and resume puts it back", async () => {
  const {app, readiness} = build();
  expect((await send(app, "POST", "/admin/drain")).json()).toEqual({draining: true});
  expect((await readiness.check()).failing).toEqual(["accepting"]);
  expect((await send(app, "POST", "/admin/resume")).json()).toEqual({draining: false});
  expect((await readiness.check()).ready).toBe(true);
});

test("a Groovy restart is delegated to the pool and its counts are returned", async () => {
  const {app, groovy} = build();
  groovy.restartDaemons.mockReturnValue({restarted: 1, deferred: 1});
  expect((await send(app, "POST", "/admin/groovy/restart")).json()).toEqual({restarted: 1, deferred: 1});
  expect(groovy.restartDaemons).toHaveBeenCalledTimes(1);
});

// ---- flags ----

test("flags: disabling and enabling a tool and a rule shows in the flags view and the plane", async () => {
  const {app, plane} = build();
  const response = await send(app, "PUT", "/admin/flags", {tools: {disable: ["list_versions"]}, rules: {disable: ["place-tokens"]}});
  expect(response.statusCode).toBe(200);
  expect(response.json().generation).toBe(1);
  expect(response.json().tools.find((tool: {name: string}) => tool.name === "list_versions").disabledBy).toBe("admin");
  expect(plane.isToolDisabled("list_versions")).toBe(true);
  expect(plane.isRuleDisabled("place-tokens")).toBe(true);

  const back = await send(app, "PUT", "/admin/flags", {tools: {enable: ["list_versions"]}, rules: {enable: ["place-tokens"]}});
  expect(back.json().generation).toBe(2);
  expect(plane.isToolDisabled("list_versions")).toBe(false);
  expect(plane.isRuleDisabled("place-tokens")).toBe(false);
});

test("flags: a name the server does not know is refused", async () => {
  const {app, plane} = build();
  for (const body of [{tools: {disable: ["no_such_tool"]}}, {rules: {disable: ["no-such-rule"]}}, {tools: {enable: ["no_such_tool"]}}]) {
    const response = await send(app, "PUT", "/admin/flags", body);
    expect(response.statusCode, JSON.stringify(body)).toBe(400);
    expect(response.json().error).toContain("unknown");
  }
  expect(plane.state().generation).toBe(0);
});

test("flags: what the environment disabled cannot be enabled, and disabling it again changes nothing", async () => {
  const {createFeatureFlags} = await import("../../src/ts/services/core/feature-flags.service");
  const flags = createFeatureFlags({PETRIFLOW_DISABLED_TOOLS: "get_schema", PETRIFLOW_DISABLED_RULES: "unique-ids"});
  const {app, plane} = build({deps: {flags}});

  const locked = await send(app, "PUT", "/admin/flags", {tools: {enable: ["get_schema"], disable: ["list_versions"]}});
  expect(locked.statusCode).toBe(409);
  expect(locked.json().error).toBe("locked_by_environment");
  expect(plane.state().generation).toBe(0);
  expect(plane.isToolDisabled("list_versions")).toBe(false); // nothing was applied

  const again = await send(app, "PUT", "/admin/flags", {tools: {disable: ["get_schema"]}, rules: {disable: ["unique-ids"]}});
  expect(again.statusCode).toBe(200);
  expect(plane.state().disabledTools).toEqual([]);
  expect(plane.state().disabledRules).toEqual([]);
});

test("flags: the same name in disable and enable is refused", async () => {
  const {app} = build();
  const response = await send(app, "PUT", "/admin/flags", {tools: {disable: ["list_versions"], enable: ["list_versions"]}});
  expect(response.statusCode).toBe(400);
});

test.each([
  ["an empty object", {}],
  ["empty lists", {tools: {}, rules: {}}],
  ["an unknown key", {tool: {disable: ["list_versions"]}}],
  ["an unknown nested key", {tools: {disable: ["list_versions"], force: true}}],
  ["names that are not strings", {tools: {disable: [1]}}],
  ["a list that is not an array", {tools: {disable: "list_versions"}}],
  ["65 names", {tools: {disable: Array.from({length: 65}, (_u, i) => `t${i}`)}}],
  ["a null body", null],
])("flags: %s is a 400 and changes nothing", async (_name, body) => {
  const {app, plane} = build();
  expect((await send(app, "PUT", "/admin/flags", JSON.stringify(body))).statusCode).toBe(400);
  expect(plane.state().generation).toBe(0);
});

test("flags: a body that is not JSON, is text, is another media type or is missing is refused", async () => {
  const {app, plane} = build();
  expect((await send(app, "PUT", "/admin/flags", "{not json")).statusCode).toBe(400);
  expect((await send(app, "PUT", "/admin/flags", "tools=1", {...AUTH, "content-type": "text/plain"})).statusCode).toBe(400);
  expect((await send(app, "PUT", "/admin/flags", "<a/>", {...AUTH, "content-type": "application/xml"})).statusCode).toBe(415);
  expect((await send(app, "PUT", "/admin/flags", undefined, AUTH)).statusCode).toBe(400);
  expect(plane.state().generation).toBe(0);
});

test("flags: an oversized body is refused by the body cap before it is parsed", async () => {
  const {app, plane} = build();
  const names = Array.from({length: 10_000}, (_u, i) => `tool_${i}`);
  expect((await send(app, "PUT", "/admin/flags", {tools: {disable: names}})).statusCode).toBe(413);
  expect(plane.state().generation).toBe(0);
});

test("flags: duplicate names in one list are accepted and collapse", async () => {
  const {app, plane} = build();
  expect((await send(app, "PUT", "/admin/flags", {tools: {disable: ["list_versions", "list_versions"]}})).statusCode).toBe(200);
  expect(plane.state().disabledTools).toEqual(["list_versions"]);
});

// ---- maintenance ----

test("maintenance: switch areas on with a reason and a deadline, then off again", async () => {
  const {app, plane} = build();
  const on = await send(app, "PUT", "/admin/maintenance", {packaging: true, reason: "storage move", durationMs: 600_000});
  expect(on.statusCode).toBe(200);
  expect(on.json()).toMatchObject({generation: 1, maintenance: {packaging: true, validation: false, reason: "storage move"}});
  expect(plane.maintenance().packaging).toBe(true);
  expect(on.json().maintenance.until).toBeGreaterThan(Date.now());

  const off = await send(app, "PUT", "/admin/maintenance", {packaging: false});
  expect(off.json().maintenance).toEqual({packaging: false, validation: false});
  expect(plane.maintenance().packaging).toBe(false);
});

test("maintenance: a null duration removes the deadline and an empty reason removes the reason (what the console sends for \"No end\")", async () => {
  const {app} = build();
  const on = await send(app, "PUT", "/admin/maintenance", {packaging: true, reason: "storage move", durationMs: 600_000});
  expect(on.json().maintenance.until).toBeGreaterThan(Date.now());
  const again = await send(app, "PUT", "/admin/maintenance", {packaging: true, reason: "", durationMs: null});
  expect(again.statusCode).toBe(200);
  expect(again.json().maintenance).toEqual({packaging: true, validation: false});
  // another area on does not lift the first
  const second = await send(app, "PUT", "/admin/maintenance", {validation: true, reason: "", durationMs: null});
  expect(second.json().maintenance).toEqual({packaging: true, validation: true});
});

test("maintenance: an error from another module graph with the plane's error name is still a 400, not a 500", async () => {
  const {app, plane} = build();
  vi.spyOn(plane, "update").mockRejectedValue(Object.assign(new Error("from the other graph"), {name: "AdminStateError"}));
  expect((await send(app, "PUT", "/admin/maintenance", {packaging: true, durationMs: 5_000})).statusCode).toBe(400);
  expect((await send(app, "PUT", "/admin/log-level", {level: "debug", durationMs: 60_000})).statusCode).toBe(400);
  expect((await send(app, "PUT", "/admin/flags", {tools: {disable: ["list_versions"]}})).statusCode).toBe(400);
});

test.each([
  ["a duration with nothing switched on", {durationMs: 5_000}],
  ["a reason with nothing switched on", {reason: "why"}],
  ["an empty object", {}],
  ["an unknown key", {packaging: true, everything: true}],
  ["a string instead of a boolean", {packaging: "yes"}],
  ["a zero duration", {packaging: true, durationMs: 0}],
  ["a negative duration", {packaging: true, durationMs: -5}],
  ["a fractional duration", {packaging: true, durationMs: 1.5}],
  ["a huge duration", {packaging: true, durationMs: 1e12}],
  ["a reason with a control character", {packaging: true, reason: "a\u0007b"}],
  ["a reason with a newline", {packaging: true, reason: "line1\nline2"}],
  ["a reason of 201 characters", {packaging: true, reason: "r".repeat(201)}],
])("maintenance: %s is a 400 and changes nothing", async (_name, body) => {
  const {app, plane} = build();
  expect((await send(app, "PUT", "/admin/maintenance", body)).statusCode).toBe(400);
  expect(plane.state().generation).toBe(0);
});

// ---- log level ----

test("log level: a more verbose level with a duration is accepted, and can be cleared", async () => {
  const {app, plane} = build({env: {LOG_LEVEL: "info"}});
  const set = await send(app, "PUT", "/admin/log-level", {level: "debug", durationMs: 300_000});
  expect(set.statusCode).toBe(200);
  expect(set.json()).toMatchObject({generation: 1, logLevel: {configured: "info"}});
  expect(set.json().logLevel.until).toBeGreaterThan(Date.now());
  expect(plane.state().logLevel?.level).toBe("debug");

  const cleared = await send(app, "DELETE", "/admin/log-level");
  expect(cleared.statusCode).toBe(200);
  expect(plane.state().logLevel).toBeUndefined();
});

test("log level: the configured level itself is allowed, a quieter one is not", async () => {
  const {app, plane} = build({env: {LOG_LEVEL: "warn"}});
  expect((await send(app, "PUT", "/admin/log-level", {level: "warn", durationMs: 60_000})).statusCode).toBe(200);
  const quieter = await send(app, "PUT", "/admin/log-level", {level: "error", durationMs: 60_000});
  expect(quieter.statusCode).toBe(400);
  expect(quieter.json().error).toBe("level_too_quiet");
  expect(plane.state().logLevel?.level).toBe("warn");
});

test("log level: with a silent configuration any level is more verbose", async () => {
  const {app} = build({env: {LOG_LEVEL: "silent"}});
  expect((await send(app, "PUT", "/admin/log-level", {level: "fatal", durationMs: 60_000})).statusCode).toBe(200);
});

test.each([
  ["silent", {level: "silent", durationMs: 60_000}],
  ["an unknown level", {level: "verbose", durationMs: 60_000}],
  ["no duration", {level: "debug"}],
  ["no level", {durationMs: 60_000}],
  ["a duration under a minute", {level: "debug", durationMs: 1_000}],
  ["a duration over a day", {level: "debug", durationMs: 90_000_000}],
  ["an unknown key", {level: "debug", durationMs: 60_000, forever: true}],
])("log level: %s is a 400", async (_name, body) => {
  const {app, plane} = build();
  expect((await send(app, "PUT", "/admin/log-level", body)).statusCode).toBe(400);
  expect(plane.state().logLevel).toBeUndefined();
});

// ---- batches ----

async function twoClients(h: Harness) {
  const a1 = await h.store.create({metadata: META, clientKey: "203.0.113.9"});
  const a2 = await h.store.create({metadata: META, clientKey: "203.0.113.9"});
  const b1 = await h.store.create({metadata: META, clientKey: "198.51.100.7"});
  return {a1, a2, b1};
}

test("batches: deleting by reference removes exactly that batch", async () => {
  const h = build();
  const {a1, a2, b1} = await twoClients(h);
  const response = await send(h.app, "DELETE", `/admin/batches/${batchRef(a1.id)}`);
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({removed: 1});
  expect((await h.store.list()).map((entry) => entry.id).sort()).toEqual([a2.id, b1.id].sort());
});

test("batches: an unknown reference is a 404", async () => {
  const h = build();
  await twoClients(h);
  const response = await send(h.app, "DELETE", "/admin/batches/00000000");
  expect(response.statusCode).toBe(404);
  expect(await h.store.list()).toHaveLength(3);
});

test("batches: two batches with the same reference are not deleted, the operator is told", async () => {
  const del = vi.fn(async () => true);
  const entry = (id: string) => ({
    id, appId: "app", validationEnabled: false, processCount: 0, retainedBytes: 1, createdAt: 1, updatedAt: 1, expiresAt: Date.now() + 60_000,
  });
  const h = build({deps: {getStore: async () => ({list: async () => [entry("collide-1"), entry("collide-2")], delete: del}) as never}});
  const response = await send(h.app, "DELETE", "/admin/batches/deadbeef");
  expect(response.statusCode).toBe(409);
  expect(response.json().error).toBe("ambiguous_ref");
  expect(del).not.toHaveBeenCalled();
});

test("batches: purge removes every batch of one client and leaves the others", async () => {
  const h = build();
  const {b1} = await twoClients(h);
  const response = await send(h.app, "POST", `/admin/batches/purge?client=${clientRef("203.0.113.9")}`);
  expect(response.json()).toEqual({removed: 2});
  expect((await h.store.list()).map((entry) => entry.id)).toEqual([b1.id]);
});

test("batches: purging a client with nothing open removes nothing", async () => {
  const h = build();
  await twoClients(h);
  expect((await send(h.app, "POST", `/admin/batches/purge?client=${clientRef("192.0.2.1")}`)).json()).toEqual({removed: 0});
  expect(await h.store.list()).toHaveLength(3);
});

test("batches: sweep reports how many expired batches were removed", async () => {
  const h = build();
  const sweep = vi.spyOn(h.store, "sweep").mockResolvedValue(4);
  expect((await send(h.app, "POST", "/admin/batches/sweep")).json()).toEqual({removed: 4});
  expect(sweep).toHaveBeenCalledTimes(1);
});

test.each([
  ["a path traversal", "/admin/batches/..%2f..%2fetc"],
  ["upper case", "/admin/batches/ABCDEF12"],
  ["nine digits", "/admin/batches/abcdef123"],
  ["seven digits", "/admin/batches/abcdef1"],
  ["a non-hex digit", "/admin/batches/abcdef1g"],
  ["a full batch id", "/admin/batches/00000000-0000-4000-8000-000000000001"],
])("batches: delete with %s is a 400 and touches nothing", async (_name, url) => {
  const h = build();
  await twoClients(h);
  const response = await send(h.app, "DELETE", url);
  expect([400, 404]).toContain(response.statusCode);
  expect(response.statusCode).not.toBe(200);
  expect(await h.store.list()).toHaveLength(3);
});

test.each([
  ["no client", "/admin/batches/purge"],
  ["an empty client", "/admin/batches/purge?client="],
  ["an address instead of a reference", "/admin/batches/purge?client=203.0.113.9"],
  ["too short", "/admin/batches/purge?client=c-abcdef1"],
  ["too long", "/admin/batches/purge?client=c-abcdef123"],
  ["upper case", "/admin/batches/purge?client=c-ABCDEF12"],
  ["a repeated parameter", `/admin/batches/purge?client=${clientRef("203.0.113.9")}&client=${clientRef("198.51.100.7")}`],
  ["an injected suffix", `/admin/batches/purge?client=${clientRef("203.0.113.9")}%0a`],
])("batches: purge with %s is a 400 and touches nothing", async (_name, url) => {
  const h = build();
  await twoClients(h);
  expect((await send(h.app, "POST", url)).statusCode).toBe(400);
  expect(await h.store.list()).toHaveLength(3);
});

test("batches: a store that cannot answer is a 503 for delete, sweep and purge", async () => {
  const down = async () => { throw new Error("connection refused 10.0.0.5"); };
  const h = build({deps: {getStore: down}});
  for (const [method, url] of [["DELETE", "/admin/batches/abcdef12"], ["POST", "/admin/batches/sweep"], ["POST", `/admin/batches/purge?client=${clientRef("1.1.1.1")}`]] as const) {
    const response = await send(h.app, method, url);
    expect(response.statusCode, url).toBe(503);
    expect(response.body).not.toContain("10.0.0.5");
  }
  // The failure is not swallowed silently: the class is logged, never the message (it can carry addresses, keys, ids).
  const failures = h.out.events("admin.store_error");
  expect(failures.length).toBeGreaterThanOrEqual(3);
  for (const line of failures) expect(line).toMatchObject({level: "warn", errorClass: "Error"});
  expect(h.out.raw.join("\n")).not.toContain("10.0.0.5");
});

// ---- scope ----

test.each([
  ["POST", "/admin/drain?scope=cluster"],
  ["POST", "/admin/groovy/restart?scope=cluster"],
  ["PUT", "/admin/flags?scope=cluster"],
  ["PUT", "/admin/maintenance?scope=cluster"],
  ["PUT", "/admin/log-level?scope=cluster"],
] as const)("scope=cluster on %s %s is a 409 while there is no cluster control plane, and changes nothing", async (method, url) => {
  const h = build();
  const response = await send(h.app, method, url, {tools: {disable: ["list_versions"]}, packaging: true, level: "debug", durationMs: 60_000});
  expect(response.statusCode).toBe(409);
  expect(response.json().error).toBe("cluster_scope_unavailable");
  expect(h.plane.state().generation).toBe(0);
  expect(h.readiness.adminDraining()).toBe(false);
  expect(h.groovy.restartDaemons).not.toHaveBeenCalled();
});

test.each(["instance", ""])("scope=%s is the default instance scope", async (scope) => {
  const h = build();
  expect((await send(h.app, "POST", `/admin/drain${scope ? `?scope=${scope}` : ""}`)).statusCode).toBe(200);
});

test.each(["everything", "CLUSTER", "cluster,instance"])("scope=%s is a 400", async (scope) => {
  const h = build();
  expect((await send(h.app, "POST", `/admin/drain?scope=${scope}`)).statusCode).toBe(400);
  expect(h.readiness.adminDraining()).toBe(false);
});

// ---- audit ----

test("every action leaves one admin.action line with only the action, scope and outcome", async () => {
  const h = build();
  const {a1} = await twoClients(h);
  await send(h.app, "POST", "/admin/drain");
  await send(h.app, "PUT", "/admin/flags", {tools: {disable: ["list_versions"]}});
  await send(h.app, "PUT", "/admin/maintenance", {packaging: true, reason: "SECRET-REASON"});
  await send(h.app, "DELETE", `/admin/batches/${batchRef(a1.id)}`);
  await send(h.app, "POST", `/admin/batches/purge?client=${clientRef("198.51.100.7")}`);
  await send(h.app, "PUT", "/admin/flags", {tools: {disable: ["no_such_tool"]}});

  const lines = h.out.events("admin.action");
  expect(lines.map((line) => [line.action, line.outcome])).toEqual([
    ["drain", "ok"], ["flags", "ok"], ["maintenance", "ok"], ["batch_delete", "ok"], ["batch_purge", "ok"], ["flags", "invalid"],
  ]);
  for (const line of lines) {
    expect(line.scope).toBe("instance");
    expect(line.reqId).toBeDefined();
  }
  expect(lines[4].count).toBe(1);

  // Request ids are random UUIDs of their own and belong in the lines; a batch id must not.
  const everything = h.out.raw.join("\n").replace(/"reqId":"[^"]*"/g, "");
  for (const secret of ["SECRET-REASON", "list_versions", batchRef(a1.id), clientRef("198.51.100.7"), "198.51.100.7", "203.0.113.9", TOKEN]) {
    expect(everything, secret).not.toContain(secret);
  }
  expect(everything).not.toMatch(UUID);
});
