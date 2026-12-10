import {afterEach, expect, test} from "vitest";
import type {FastifyInstance} from "fastify";
import {buildInternalApp} from "../../src/ts/http/internal-server";
import {Readiness} from "../../src/ts/http/readiness.service";
import {testConfig} from "./helpers";

const apps: FastifyInstance[] = [];
function build(options: {env?: NodeJS.ProcessEnv; groovyReady?: boolean; started?: boolean; sync?: () => Promise<never>; routes?: Array<(app: FastifyInstance) => void>} = {}) {
  const readiness = new Readiness(() => ({ready: options.groovyReady ?? true}));
  if (options.started ?? true) {
    readiness.markStarted();
    readiness.markGroovyWarm();
  }
  const app = buildInternalApp({
    config: testConfig(options.env),
    readiness,
    syncService: {sync: options.sync ?? (async () => ({discoveredVersions: 0, downloadedVersions: [], alreadyInstalledVersions: [], failedVersions: []}))},
    routes: options.routes,
  });
  apps.push(app);
  return {app, readiness};
}
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

test("/health answers while the process is alive, even when not ready", async () => {
  const {app} = build({started: false, groovyReady: false});
  const response = await app.inject({url: "/health"});
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({status: "ok"});
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.headers["x-content-type-options"]).toBe("nosniff");
});

test("/ready is 200 when every check passes", async () => {
  const response = await build().app.inject({url: "/ready"});
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({status: "ready", failing: []});
});

test("/ready is 503 and names the failing checks", async () => {
  const response = await build({groovyReady: false}).app.inject({url: "/ready"});
  expect(response.statusCode).toBe(503);
  expect(response.json()).toMatchObject({status: "not_ready", failing: ["groovy"], checks: {groovy: false, started: true}});
});

test("/ready flips to 503 as soon as draining starts", async () => {
  const {app, readiness} = build();
  expect((await app.inject({url: "/ready"})).statusCode).toBe(200);
  readiness.startDraining();
  const response = await app.inject({url: "/ready"});
  expect(response.statusCode).toBe(503);
  expect(response.json().failing).toEqual(["accepting"]);
});

test("LOCAL mode does not register the sync route at all", async () => {
  const response = await build({env: {PETRIFLOW_MODE: "LOCAL"}}).app.inject({method: "POST", url: "/admin/petriflow/sync"});
  expect(response.statusCode).toBe(404);
});

test("REMOTE mode registers the sync route", async () => {
  let calls = 0;
  const {app} = build({env: {PETRIFLOW_MODE: "REMOTE"}, sync: async () => {
    calls++;
    return {discoveredVersions: 1, downloadedVersions: ["1.0.0"], alreadyInstalledVersions: [], failedVersions: []} as never;
  }});
  const response = await app.inject({method: "POST", url: "/admin/petriflow/sync"});
  expect(response.statusCode).toBe(200);
  expect(response.json().status).toBe("synchronized");
  expect(calls).toBe(1);
});

test("unknown internal paths get the JSON 404", async () => {
  const response = await build().app.inject({url: "/metrics"});
  expect(response.statusCode).toBe(404);
  expect(response.json()).toMatchObject({status: "error", requestId: expect.any(String)});
});

test("extra internal routes can be added through the extension point", async () => {
  const {app} = build({routes: [(internal) => internal.get("/metrics", async () => "ok")]});
  expect((await app.inject({url: "/metrics"})).body).toBe("ok");
});

test("a request body on the internal port is capped at a few KiB", async () => {
  const response = await build({env: {PETRIFLOW_MODE: "REMOTE"}}).app.inject({
    method: "POST", url: "/admin/petriflow/sync", headers: {"content-type": "application/json"},
    payload: JSON.stringify({pad: "x".repeat(8192)}),
  });
  expect(response.statusCode).toBe(413);
});
