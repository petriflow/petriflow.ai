import {afterAll, beforeEach, expect, test, vi} from "vitest";
import {createFakeDaemon, OK, spawnFakes} from "../helpers/fake-groovy";
import {installMetricsSdk, points} from "./metrics-harness";
import {parentOf, startSpanCollection} from "./span-harness";

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({...(await importOriginal<typeof import("node:child_process")>()), spawn: spawnMock}));

import {ActionValidationService} from "../../src/ts/services/validation/action-validation.service";
import {withSpan} from "../../src/ts/telemetry/tracing";

const metricsSdk = installMetricsSdk();
const trace = startSpanCollection();
afterAll(() => trace.stop());
beforeEach(() => { trace.clear(); spawnMock.mockReset(); });

const answering = () => createFakeDaemon((_request, fake) => queueMicrotask(() => fake.stdout.write(`${OK}\n`)));

test("a groovy.job span is a child of the caller's span and reports queue wait, duration, result and source", async () => {
  spawnFakes(spawnMock, answering);
  const service = new ActionValidationService({poolSize: 1});
  await withSpan("caller", {}, () => service.validate("a = 1", {source: "package"}));
  const [job] = trace.byName("groovy.job");
  expect(parentOf(job, trace.spans)).toBe(trace.byName("caller")[0]);
  expect(job.attributes).toMatchObject({source: "package", result: "ok", timeout: false});
  expect(job.attributes.queue_wait_ms).toBeGreaterThanOrEqual(0);
  expect(job.attributes.duration_ms).toBeGreaterThanOrEqual(0);
  service.close();
});

test("a timeout is result=timeout and counted; the daemon restart is counted", async () => {
  spawnFakes(spawnMock, () => createFakeDaemon());
  const service = new ActionValidationService({poolSize: 1, timeoutMs: 30});
  await service.validate("a = 1").catch(() => undefined);
  const [job] = trace.byName("groovy.job");
  expect(job.attributes).toMatchObject({result: "timeout", timeout: true});
  expect(job.status.code).toBe(2);
  const all = await metricsSdk.collect();
  expect(points(all, "groovy.job.timeouts")[0].value).toBe(1);
  expect(points(all, "groovy.daemon.restarts")[0].value).toBe(1);
  service.close();
});

test("an aborted queued job is result=aborted without a run", async () => {
  spawnFakes(spawnMock, () => createFakeDaemon());
  const service = new ActionValidationService({poolSize: 1, timeoutMs: 5000});
  const controller = new AbortController();
  const first = service.validate("a = 1").catch(() => undefined);
  const second = service.validate("b = 2", {signal: controller.signal}).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort();
  await second;
  const aborted = trace.byName("groovy.job").find((span) => span.attributes.result === "aborted")!;
  expect(aborted.attributes.duration_ms).toBe(0);
  service.close();
  await first;
});

test("inflight() counts running jobs separately from the queue length", async () => {
  spawnFakes(spawnMock, () => createFakeDaemon());
  const service = new ActionValidationService({poolSize: 1, timeoutMs: 5000});
  const jobs = [service.validate("a = 1"), service.validate("b = 2")].map((p) => p.catch(() => undefined));
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(service.health().queueLength).toBe(2);
  expect(service.inflight()).toBe(1);
  service.close();
  await Promise.all(jobs);
});
