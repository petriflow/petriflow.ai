import {afterEach, expect, test} from "vitest";
import type {FastifyInstance} from "fastify";
import {createFeatureFlags} from "../../src/ts/services/core/feature-flags.service";
import {createLogger} from "../../src/ts/services/core/logger.service";
import {ClusterControlPlane} from "../../src/ts/services/admin/cluster-control-plane.service";
import {LogCapture} from "../logging/capture";
import {FakeClusterBackend} from "../services/cluster-backend.fake";
import {AUTH, buildAdminApp, TOKEN} from "./admin-helpers";

const apps: FastifyInstance[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

function pod(backend: FakeClusterBackend, instanceId: string, extra: Parameters<typeof buildAdminApp>[0] = {}) {
  const out = new LogCapture();
  const harness = buildAdminApp({
    env: {ADMIN_TOKEN: TOKEN}, cluster: {backend, instanceId}, logger: createLogger({destination: out, level: "debug"}), ...extra,
  });
  apps.push(harness.app);
  return {...harness, out, plane: harness.plane as ClusterControlPlane};
}
type Pod = ReturnType<typeof pod>;

const send = (p: Pod, method: "POST" | "PUT" | "DELETE" | "GET", url: string, body?: unknown) =>
  p.app.inject({
    method, url,
    headers: body === undefined ? AUTH : {...AUTH, "content-type": "application/json"},
    ...(body === undefined ? {} : {payload: JSON.stringify(body)}),
  });

test("a cluster flag change is stored for everyone, shows here at once and reaches another instance at its next poll", async () => {
  const backend = new FakeClusterBackend();
  const a = pod(backend, "pod-a");
  const b = pod(backend, "pod-b");

  const response = await send(a, "PUT", "/admin/flags?scope=cluster", {tools: {disable: ["list_versions"]}});
  expect(response.statusCode).toBe(200);
  expect(response.json().generation).toBe(1);
  expect(response.json().tools.find((tool: {name: string}) => tool.name === "list_versions").disabledBy).toBe("admin");
  expect(JSON.parse(backend.state!)).toMatchObject({generation: 1, disabledTools: ["list_versions"]});

  expect((await send(b, "GET", "/admin/flags")).json().tools.find((tool: {name: string}) => tool.name === "list_versions").disabledBy).toBeNull();
  await b.plane.sync();
  expect((await send(b, "GET", "/admin/flags")).json().tools.find((tool: {name: string}) => tool.name === "list_versions").disabledBy).toBe("admin");
  expect(b.plane.isToolDisabled("list_versions")).toBe(true);
});

test("an instance change stays on that instance, even with a cluster control plane", async () => {
  const backend = new FakeClusterBackend();
  const a = pod(backend, "pod-a");
  const b = pod(backend, "pod-b");
  expect((await send(a, "PUT", "/admin/flags", {tools: {disable: ["list_versions"]}})).statusCode).toBe(200);
  await b.plane.sync();
  expect(a.plane.isToolDisabled("list_versions")).toBe(true);
  expect(b.plane.isToolDisabled("list_versions")).toBe(false);
  expect(backend.state).toBeNull();
});

test("maintenance and the log level can be set and cleared for the cluster", async () => {
  const backend = new FakeClusterBackend();
  const a = pod(backend, "pod-a");
  const b = pod(backend, "pod-b");

  expect((await send(a, "PUT", "/admin/maintenance?scope=cluster", {packaging: true, reason: "move", durationMs: 600_000})).json())
    .toMatchObject({generation: 1, maintenance: {packaging: true, reason: "move"}});
  expect((await send(a, "PUT", "/admin/log-level?scope=cluster", {level: "debug", durationMs: 600_000})).json().generation).toBe(2);
  await b.plane.sync();
  expect(b.plane.maintenance()).toMatchObject({packaging: true});
  expect(b.plane.state().logLevel?.level).toBe("debug");

  expect((await send(a, "DELETE", "/admin/log-level?scope=cluster")).json().generation).toBe(3);
  expect((await send(a, "PUT", "/admin/maintenance?scope=cluster", {packaging: false})).json().maintenance).toEqual({packaging: false, validation: false});
  await b.plane.sync();
  expect(b.plane.maintenance().packaging).toBe(false);
  expect(b.plane.state().logLevel).toBeUndefined();
});

test("the rules are the same in cluster scope: unknown names, environment locks and bad input are refused before anything is stored", async () => {
  const backend = new FakeClusterBackend();
  const flags = createFeatureFlags({PETRIFLOW_DISABLED_TOOLS: "get_schema"});
  const a = pod(backend, "pod-a", {deps: {flags}});
  expect((await send(a, "PUT", "/admin/flags?scope=cluster", {tools: {disable: ["no_such_tool"]}})).statusCode).toBe(400);
  expect((await send(a, "PUT", "/admin/flags?scope=cluster", {tools: {enable: ["get_schema"]}})).statusCode).toBe(409);
  expect((await send(a, "PUT", "/admin/maintenance?scope=cluster", {durationMs: 5_000})).statusCode).toBe(400);
  expect((await send(a, "PUT", "/admin/log-level?scope=cluster", {level: "silent", durationMs: 60_000})).statusCode).toBe(400);
  expect(backend.state).toBeNull();
});

test("with the store down a cluster change is a 503 cluster_unavailable that leaks nothing, and instance changes still work", async () => {
  const backend = new FakeClusterBackend();
  const a = pod(backend, "pod-a");
  backend.down = true;
  for (const [method, url, body] of [
    ["PUT", "/admin/flags?scope=cluster", {tools: {disable: ["list_versions"]}}],
    ["PUT", "/admin/maintenance?scope=cluster", {packaging: true}],
    ["PUT", "/admin/log-level?scope=cluster", {level: "debug", durationMs: 60_000}],
    ["DELETE", "/admin/log-level?scope=cluster", undefined],
    ["POST", "/admin/drain?scope=cluster", undefined],
    ["POST", "/admin/groovy/restart?scope=cluster", undefined],
  ] as const) {
    const response = await send(a, method, url, body);
    expect(response.statusCode, url).toBe(503);
    expect(response.json().error, url).toBe("cluster_unavailable");
    expect(response.body).not.toContain("10.0.0.5");
  }
  expect(a.plane.isToolDisabled("list_versions")).toBe(false);
  expect((await send(a, "PUT", "/admin/flags", {tools: {disable: ["list_versions"]}})).statusCode).toBe(200);
  expect(a.out.events("admin.action").filter(line => line.outcome === "error")).toHaveLength(6);
});

test("drain, resume and restart for the cluster are queued, and each instance carries them out at its next poll", async () => {
  const backend = new FakeClusterBackend();
  const a = pod(backend, "pod-a");
  const b = pod(backend, "pod-b");
  await a.plane.sync(); await b.plane.sync();

  const queued = await send(a, "POST", "/admin/drain?scope=cluster");
  expect(queued.statusCode).toBe(200);
  expect(queued.json()).toEqual({queued: true, target: "all", seq: 1});
  expect(a.readiness.adminDraining()).toBe(false); // not yet: it is carried out at the poll

  await a.plane.sync(); await b.plane.sync();
  expect(a.readiness.adminDraining()).toBe(true);
  expect(b.readiness.adminDraining()).toBe(true);

  await send(a, "POST", "/admin/resume?scope=cluster");
  await send(a, "POST", "/admin/groovy/restart?scope=cluster");
  await a.plane.sync(); await b.plane.sync();
  expect(a.readiness.adminDraining()).toBe(false);
  expect(b.groovy.restartDaemons).toHaveBeenCalledTimes(1);
});

test("a command can be addressed to one instance", async () => {
  const backend = new FakeClusterBackend();
  const a = pod(backend, "pod-a");
  const b = pod(backend, "pod-b");
  await a.plane.sync(); await b.plane.sync();

  const queued = await send(a, "POST", "/admin/drain?scope=cluster&instance=pod-b");
  expect(queued.json()).toMatchObject({queued: true, target: "pod-b"});
  await a.plane.sync(); await b.plane.sync();
  expect(a.readiness.adminDraining()).toBe(false);
  expect(b.readiness.adminDraining()).toBe(true);
});

test.each([
  ["an instance with a space", "/admin/drain?scope=cluster&instance=pod%20a"],
  ["a path in the instance", "/admin/drain?scope=cluster&instance=..%2Fx"],
  ["an empty instance", "/admin/drain?scope=cluster&instance="],
  ["a very long instance", `/admin/drain?scope=cluster&instance=${"x".repeat(129)}`],
  ["a repeated instance", "/admin/drain?scope=cluster&instance=a&instance=b"],
  ["the instance `all`, which would mean everyone", "/admin/drain?scope=cluster&instance=all"],
  ["an instance without cluster scope", "/admin/drain?instance=pod-b"],
  ["an instance with scope=instance", "/admin/drain?scope=instance&instance=pod-b"],
])("%s is a 400 and queues nothing", async (_name, url) => {
  const backend = new FakeClusterBackend();
  const a = pod(backend, "pod-a");
  expect((await send(a, "POST", url)).statusCode).toBe(400);
  expect(backend.commands).toEqual([]);
  expect(a.readiness.adminDraining()).toBe(false);
});

test("/admin/cluster lists every instance of the registry with the generation it applied and how many converged", async () => {
  const backend = new FakeClusterBackend();
  const a = pod(backend, "pod-a");
  const b = pod(backend, "pod-b");
  await a.plane.sync(); await b.plane.sync(); // both report generation 0
  await send(a, "PUT", "/admin/flags?scope=cluster", {tools: {disable: ["list_versions"]}});

  let body = (await send(a, "GET", "/admin/cluster")).json();
  expect(body).toMatchObject({scope: "cluster", clusterAvailable: true, desiredGeneration: 1, total: 2, converged: 1});
  expect(body.instances.map((instance: {id: string; appliedGeneration: number}) => [instance.id, instance.appliedGeneration]))
    .toEqual([["pod-a", 1], ["pod-b", 0]]);

  await b.plane.sync(); // pod-b takes over generation 1; its report is not due again yet, but itself it always shows fresh
  body = (await send(b, "GET", "/admin/cluster")).json();
  expect(body.instances.find((instance: {id: string}) => instance.id === "pod-b").appliedGeneration).toBe(1);
  expect(body.desiredGeneration).toBe(1);
});

test("/admin/cluster still answers when the store is down: this instance, marked degraded", async () => {
  const backend = new FakeClusterBackend();
  const a = pod(backend, "pod-a");
  backend.down = true;
  const response = await send(a, "GET", "/admin/cluster");
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({scope: "instance", clusterAvailable: true, degraded: true});
  expect(response.json().instances.map((instance: {id: string}) => instance.id)).toEqual(["pod-a"]);
});

test("/admin/info and /admin/status say the control plane is cluster capable and what was applied", async () => {
  const backend = new FakeClusterBackend();
  const a = pod(backend, "pod-a");
  expect((await send(a, "GET", "/admin/info")).json().capabilities).toEqual({auth: true, mutating: true, cluster: true});
  await send(a, "PUT", "/admin/flags?scope=cluster", {tools: {disable: ["list_versions"]}});
  expect((await send(a, "GET", "/admin/status")).json()).toMatchObject({desired: {generation: 1}, applied: {generation: 1}});
});

test("each cluster action is audited with scope cluster and nothing else", async () => {
  const backend = new FakeClusterBackend();
  const a = pod(backend, "pod-a");
  await send(a, "PUT", "/admin/flags?scope=cluster", {tools: {disable: ["list_versions"]}});
  await send(a, "POST", "/admin/drain?scope=cluster&instance=pod-b");
  const lines = a.out.events("admin.action");
  expect(lines.map(line => [line.action, line.scope, line.outcome])).toEqual([["flags", "cluster", "ok"], ["drain", "cluster", "ok"]]);
  expect(a.out.raw.join("\n")).not.toContain("pod-b");
  expect(a.out.raw.join("\n")).not.toContain("list_versions");
});
