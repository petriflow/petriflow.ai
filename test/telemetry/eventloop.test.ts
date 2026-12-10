import {afterEach, expect, test, vi} from "vitest";
import {installMetricsSdk, points} from "./metrics-harness";

const histogram = vi.hoisted(() => ({enable: vi.fn(), reset: vi.fn(), percentile: vi.fn(() => 25e6)}));
const monitor = vi.hoisted(() => vi.fn(() => histogram));
vi.mock("node:perf_hooks", async (importOriginal) => ({...(await importOriginal<typeof import("node:perf_hooks")>()), monitorEventLoopDelay: monitor}));

import * as m from "../../src/ts/telemetry/metrics";

const sdk = installMetricsSdk();
afterEach(() => vi.useRealTimers());

test("the event loop timer is only started by the first collection, not by registering", async () => {
  m.registerObservableMetrics("1.0.0");
  expect(monitor).not.toHaveBeenCalled();
  await sdk.collect();
  expect(monitor).toHaveBeenCalledTimes(1);
  expect(histogram.enable).toHaveBeenCalledTimes(1);
});

test("the gauge excludes the 20 ms timer resolution and is not reset by every reader", async () => {
  vi.useFakeTimers({toFake: ["Date"]});
  vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
  histogram.reset.mockClear();
  // 25 ms measured with a 20 ms timer interval is 5 ms of lag.
  vi.setSystemTime(new Date("2030-01-01T00:01:00Z"));
  expect(points(await sdk.collect(), "nodejs.eventloop.delay.p99")[0].value).toBe(5);
  const resets = histogram.reset.mock.calls.length;
  // Another reader a moment later sees the same window instead of an emptied histogram.
  histogram.percentile.mockReturnValue(0);
  vi.setSystemTime(new Date("2030-01-01T00:01:01Z"));
  expect(points(await sdk.collect(), "nodejs.eventloop.delay.p99")[0].value).toBe(5);
  expect(histogram.reset).toHaveBeenCalledTimes(resets);
  // Once the window is old enough the next collection starts a new one.
  vi.setSystemTime(new Date("2030-01-01T00:02:00Z"));
  expect(points(await sdk.collect(), "nodejs.eventloop.delay.p99")[0].value).toBe(0);
});
