import {expect, test} from "vitest";
import {installMetricsSdk, points} from "./metrics-harness";
import * as m from "../../src/ts/telemetry/metrics";

// One SDK for the file: instruments are created on first use, so it must exist before anything is recorded.
const sdk = installMetricsSdk();

test("tool calls and durations are labelled by tool and outcome only", async () => {
  m.recordToolCall("list_versions", "ok", 12);
  m.recordToolCall("list_versions", "ok", 8);
  m.recordToolCall("validate_action", "busy", 30);
  const all = await sdk.collect();
  expect(points(all, "mcp.tool.calls")).toEqual(expect.arrayContaining([
    {attributes: {tool: "list_versions", outcome: "ok"}, value: 2},
    {attributes: {tool: "validate_action", outcome: "busy"}, value: 1},
  ]));
  const duration = all.find((metric) => metric.descriptor.name === "mcp.tool.duration")!;
  expect(duration.descriptor.unit).toBe("ms");
  expect(duration.dataPoints.map((point) => point.attributes)).toEqual(expect.arrayContaining([{tool: "list_versions"}, {tool: "validate_action"}]));
});

test("validation duration is labelled by source", async () => {
  m.recordValidation("package", 40);
  const all = await sdk.collect();
  expect(all.find((metric) => metric.descriptor.name === "validation.duration")!.dataPoints[0].attributes).toEqual({source: "package"});
});

test("counters for groovy timeouts, restarts and package rejections", async () => {
  m.recordGroovyTimeout();
  m.recordGroovyRestart();
  m.recordGroovyRestart();
  m.recordPackageRejected("quota");
  m.recordPackageBytes(1234);
  const all = await sdk.collect();
  expect(points(all, "groovy.job.timeouts")[0].value).toBe(1);
  expect(points(all, "groovy.daemon.restarts")[0].value).toBe(2);
  expect(points(all, "package.rejected")).toEqual([{attributes: {reason: "quota"}, value: 1}]);
  expect(all.find((metric) => metric.descriptor.name === "package.bytes")!.descriptor.unit).toBe("By");
});

test("admin actions are counted by action and outcome only", async () => {
  m.recordAdminAction("drain", "ok");
  m.recordAdminAction("drain", "ok");
  m.recordAdminAction("auth", "denied");
  const all = await sdk.collect();
  expect(points(all, "admin.actions")).toEqual(expect.arrayContaining([
    {attributes: {action: "drain", outcome: "ok"}, value: 2},
    {attributes: {action: "auth", outcome: "denied"}, value: 1},
  ]));
});

test("getMetricSources exposes what the owners registered", () => {
  m.setMetricSources({uploadsActive: () => 5});
  expect(m.getMetricSources().uploadsActive?.()).toBe(5);
});

test("observable gauges read their sources at collection time", async () => {
  m.setMetricSources({
    groovy: () => ({queueLength: 7, inflight: 2}),
    uploadsActive: () => 3,
    batches: async () => ({openBatches: 4, retainedBytes: 1024}),
  });
  m.registerObservableMetrics("9.9.9");
  const all = await sdk.collect();
  expect(points(all, "groovy.queue.length")[0].value).toBe(7);
  expect(points(all, "groovy.jobs.inflight")[0].value).toBe(2);
  expect(points(all, "package.uploads.active")[0].value).toBe(3);
  expect(points(all, "batches.open")[0].value).toBe(4);
  expect(points(all, "batches.retained.bytes")[0].value).toBe(1024);
  expect(points(all, "process.memory.rss")[0].value).toBeGreaterThan(0);
  expect(points(all, "nodejs.eventloop.delay.p99")[0].value).toBeGreaterThanOrEqual(0);
  expect(points(all, "build.info")[0]).toEqual({attributes: {version: "9.9.9"}, value: 1});
});

test("a failing batch store does not break collection", async () => {
  m.setMetricSources({batches: async () => { throw new Error("valkey down"); }});
  const all = await sdk.collect();
  expect(points(all, "groovy.queue.length")).toHaveLength(1);
  expect(points(all, "process.memory.rss")).toHaveLength(1);
});

test("registering twice does not duplicate gauges", async () => {
  m.registerObservableMetrics("9.9.9");
  const all = await sdk.collect();
  expect(points(all, "build.info")).toHaveLength(1);
});
