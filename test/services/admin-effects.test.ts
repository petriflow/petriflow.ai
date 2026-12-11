import {afterEach, beforeEach, expect, test, vi} from "vitest";
import {createLogger} from "../../src/ts/services/core/logger.service";
import {LocalControlPlane} from "../../src/ts/services/admin/admin-state.service";
import {installLogLevelEffect} from "../../src/ts/services/admin/admin-effects";
import {LogCapture} from "../logging/capture";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function setup(baseLevel = "info") {
  const out = new LogCapture();
  const log = createLogger({destination: out, level: baseLevel});
  const plane = new LocalControlPlane();
  const uninstall = installLogLevelEffect(plane, log, {baseLevel});
  return {out, log, plane, uninstall};
}

test("a temporary level makes the logger, and children made afterwards, more verbose", async () => {
  const {out, log, plane} = setup();
  log.child({}).debug({event: "before"}, "x");
  await plane.update({logLevel: {level: "debug", durationMs: 60_000}});

  expect(log.level).toBe("debug");
  log.child({}).debug({event: "after"}, "x");
  expect(out.events("before")).toHaveLength(0);
  expect(out.events("after")).toHaveLength(1);
});

test("the configured level comes back at the deadline, and the plane forgets the override", async () => {
  const {log, plane} = setup("warn");
  await plane.update({logLevel: {level: "trace", durationMs: 60_000}});
  expect(log.level).toBe("trace");

  await vi.advanceTimersByTimeAsync(59_999);
  expect(log.level).toBe("trace");
  await vi.advanceTimersByTimeAsync(1);
  expect(log.level).toBe("warn");
  expect(plane.state().logLevel).toBeUndefined();
});

test("clearing it by hand restores the level at once and cancels the timer", async () => {
  const {log, plane} = setup();
  await plane.update({logLevel: {level: "debug", durationMs: 60_000}});
  await plane.update({logLevel: null});
  expect(log.level).toBe("info");
  await vi.advanceTimersByTimeAsync(120_000);
  expect(log.level).toBe("info");
});

test("a second level replaces the first together with its deadline", async () => {
  const {log, plane} = setup();
  await plane.update({logLevel: {level: "debug", durationMs: 60_000}});
  await vi.advanceTimersByTimeAsync(30_000);
  await plane.update({logLevel: {level: "trace", durationMs: 120_000}});
  await vi.advanceTimersByTimeAsync(60_000); // the first deadline passes
  expect(log.level).toBe("trace");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(log.level).toBe("info");
});

test("an update that does not touch the level leaves it alone", async () => {
  const {log, plane} = setup();
  await plane.update({logLevel: {level: "debug", durationMs: 60_000}});
  await plane.update({disabledTools: {add: ["get_schema"]}});
  expect(log.level).toBe("debug");
});

test("uninstalling restores the configured level and stops listening", async () => {
  const {log, plane, uninstall} = setup();
  await plane.update({logLevel: {level: "debug", durationMs: 60_000}});
  uninstall();
  expect(log.level).toBe("info");
  await plane.update({logLevel: {level: "trace", durationMs: 60_000}});
  expect(log.level).toBe("info");
});

test("a state that already carries a level is applied when the effect is installed", async () => {
  const out = new LogCapture();
  const log = createLogger({destination: out, level: "info"});
  const plane = new LocalControlPlane();
  await plane.update({logLevel: {level: "debug", durationMs: 60_000}});
  installLogLevelEffect(plane, log, {baseLevel: "info"});
  expect(log.level).toBe("debug");
});

test("a level that is quieter than the configured one is ignored: it could hide what operators need", async () => {
  const {log, plane} = setup("info");
  await plane.update({logLevel: {level: "error", durationMs: 60_000}});
  expect(log.level).toBe("info");
  await plane.update({logLevel: {level: "fatal", durationMs: 60_000}});
  expect(log.level).toBe("info");
});

test("a deadline beyond what a timer can hold does not become a busy loop", async () => {
  const {log, plane} = setup();
  const spy = vi.spyOn(globalThis, "setTimeout");
  plane.replace({...plane.state(), generation: 1, logLevel: {level: "debug", until: Date.now() + 2 ** 40}});
  expect(log.level).toBe("debug");
  for (const call of spy.mock.calls) expect(Number(call[1] ?? 0)).toBeLessThanOrEqual(2 ** 31 - 1);
  spy.mockRestore();
});

test("when the winning level ends, the one still in force takes over and is timed in its turn", async () => {
  const {ClusterControlPlane} = await import("../../src/ts/services/admin/cluster-control-plane.service");
  const {FakeClusterBackend} = await import("./cluster-backend.fake");
  const out = new LogCapture();
  const log = createLogger({destination: out, level: "info"});
  const plane = new ClusterControlPlane({
    connect: async () => new FakeClusterBackend().connection(), instanceId: "a", pollIntervalMs: 60_000, heartbeatIntervalMs: 60_000,
    report: () => ({version: "1", mode: "LOCAL", ready: true, draining: false, uptimeSeconds: 1, groovy: {healthy: 1, daemons: 1, queue: 0}, configHash: "h", versions: []}),
    onCommand: () => undefined,
  });
  installLogLevelEffect(plane, log, {baseLevel: "info"});

  await plane.cluster!.updateCluster({logLevel: {level: "debug", durationMs: 3_600_000}}); // for the cluster, one hour
  await plane.update({logLevel: {level: "trace", durationMs: 300_000}});                      // on this instance, five minutes
  expect(log.level).toBe("trace");

  await vi.advanceTimersByTimeAsync(300_000);
  expect(log.level).toBe("debug"); // the cluster-wide level is still in force
  await vi.advanceTimersByTimeAsync(3_300_000);
  expect(log.level).toBe("info");
});
