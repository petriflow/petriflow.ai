import {monitorEventLoopDelay} from "node:perf_hooks";
import {metrics, type Attributes, type Counter, type Histogram} from "@opentelemetry/api";
import {getSingleton} from "../services/core/singleton-registry.service";

/**
 * The application's metrics, on the OpenTelemetry Metrics API: no-ops until telemetry.ts starts an SDK, so the call sites
 * cost nothing without one. Label values are bounded: tool names come from the registered tool list, outcomes and
 * reasons from closed sets, sources are `mcp|package`; never user input, ids or IPs.
 *
 * The API does not proxy instruments created before an SDK is registered, so instruments are created on first use
 * (after the `--require` preload) and shared between the main and the xmcp adapter module graphs through the registry.
 */

const DURATION_BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10_000, 30_000];
const MiB = 1024 * 1024;
const BYTES_BUCKETS = [1024, 16 * 1024, 256 * 1024, MiB, 5 * MiB, 20 * MiB, 50 * MiB];

interface Instruments {
  toolCalls: Counter;
  toolDuration: Histogram;
  validationDuration: Histogram;
  groovyTimeouts: Counter;
  groovyRestarts: Counter;
  packageRejected: Counter;
  packageBytes: Histogram;
  adminActions: Counter;
}

function createInstruments(): Instruments {
  const meter = metrics.getMeter("petriflow-mcp");
  const duration = (name: string, description: string) =>
    meter.createHistogram(name, {unit: "ms", description, advice: {explicitBucketBoundaries: DURATION_BUCKETS_MS}});
  return {
    toolCalls: meter.createCounter("mcp.tool.calls", {unit: "{call}", description: "MCP tool calls by tool and outcome"}),
    toolDuration: duration("mcp.tool.duration", "MCP tool call duration"),
    validationDuration: duration("validation.duration", "Process validation duration by caller source"),
    groovyTimeouts: meter.createCounter("groovy.job.timeouts", {unit: "{timeout}", description: "Groovy jobs that exceeded the job timeout"}),
    groovyRestarts: meter.createCounter("groovy.daemon.restarts", {unit: "{restart}", description: "Groovy daemons replaced after a fault"}),
    packageRejected: meter.createCounter("package.rejected", {unit: "{request}", description: "Packaging requests rejected, by reason"}),
    packageBytes: meter.createHistogram("package.bytes", {unit: "By", description: "Size of built application packages", advice: {explicitBucketBoundaries: BYTES_BUCKETS}}),
    adminActions: meter.createCounter("admin.actions", {unit: "{action}", description: "Admin API actions by action and outcome"}),
  };
}

const instruments = () => getSingleton("netgrif.petriflow.ai/metrics", createInstruments);

export const recordToolCall = (tool: string, outcome: string, durationMs: number): void => {
  const i = instruments();
  i.toolCalls.add(1, {tool, outcome});
  i.toolDuration.record(durationMs, {tool});
};
export const recordValidation = (source: string, durationMs: number): void =>
  instruments().validationDuration.record(durationMs, {source});
export const recordGroovyTimeout = (): void => instruments().groovyTimeouts.add(1);
export const recordGroovyRestart = (): void => instruments().groovyRestarts.add(1);
export const recordPackageRejected = (reason: string): void => instruments().packageRejected.add(1, {reason});
export const recordPackageBytes = (bytes: number): void => instruments().packageBytes.record(bytes);
export const recordAdminAction = (action: string, outcome: string): void => instruments().adminActions.add(1, {action, outcome});

/** Where the observable gauges read from; each owner registers its own part when it is created. */
export interface MetricSources {
  groovy?: () => {queueLength: number; inflight: number};
  uploadsActive?: () => number;
  batches?: () => Promise<{openBatches: number; retainedBytes: number} | undefined>;
}

const sources = () => getSingleton<MetricSources>("netgrif.petriflow.ai/metric-sources", () => ({}));

export function setMetricSources(partial: MetricSources): void {
  Object.assign(sources(), partial);
}

/** What the owners registered; the admin API reads the same sources the gauges do. */
export function getMetricSources(): MetricSources {
  return sources();
}

const LOOP_RESOLUTION_MS = 20;
/** The histogram is read and emptied at most this often, whoever collects: OTLP and Prometheus readers share one window. */
const LOOP_WINDOW_MS = 5000;

/**
 * Event loop lag, p99 of the latest window. `monitorEventLoopDelay` records the timer interval plus the lag, so an idle
 * process reads exactly the resolution; that floor is subtracted. The timer starts at the first collection, so a process
 * without a metrics reader never runs it.
 */
function loopDelayReader() {
  let histogram: ReturnType<typeof monitorEventLoopDelay> | undefined;
  let readAt = 0;
  let lastMs = 0;
  return (): number => {
    const now = Date.now();
    if (!histogram) {
      histogram = monitorEventLoopDelay({resolution: LOOP_RESOLUTION_MS});
      histogram.enable();
    }
    if (now - readAt >= LOOP_WINDOW_MS) {
      const p99 = histogram.percentile(99);
      lastMs = Number.isNaN(p99) ? 0 : Math.max(0, p99 / 1e6 - LOOP_RESOLUTION_MS);
      histogram.reset();
      readAt = now;
    }
    return lastMs;
  };
}

/**
 * Registers the observable gauges (queue, uploads, batches, process health, build info) once per process.
 * shortcut: the batch gauges ask the store on every collection (one Valkey round trip per export interval or scrape);
 * add a short cache if a store ever gets slow.
 */
export function registerObservableMetrics(version: string): void {
  getSingleton("netgrif.petriflow.ai/metrics-observables", () => {
    const meter = metrics.getMeter("petriflow-mcp");
    const gauge = (name: string, unit: string, description: string) => meter.createObservableGauge(name, {unit, description});

    const queue = gauge("groovy.queue.length", "{job}", "Groovy jobs waiting or running");
    const inflight = gauge("groovy.jobs.inflight", "{job}", "Groovy jobs currently running");
    const uploads = gauge("package.uploads.active", "{request}", "Packaging requests currently buffering an upload");
    const batchesOpen = gauge("batches.open", "{batch}", "Open packaging batches");
    const retained = gauge("batches.retained.bytes", "By", "Bytes retained by open packaging batches");
    const loopDelay = gauge("nodejs.eventloop.delay.p99", "ms", "Event loop delay above the 20 ms timer resolution, 99th percentile of the latest window of at least 5 s");
    const rss = gauge("process.memory.rss", "By", "Resident set size");
    const build = gauge("build.info", "1", "Constant 1, labelled with the running version");

    const loopDelay99 = loopDelayReader();

    meter.addBatchObservableCallback(async (result) => {
      const s = sources();
      const groovy = s.groovy?.();
      if (groovy) {
        result.observe(queue, groovy.queueLength);
        result.observe(inflight, groovy.inflight);
      }
      if (s.uploadsActive) result.observe(uploads, s.uploadsActive());
      try {
        const stats = await s.batches?.();
        if (stats) {
          result.observe(batchesOpen, stats.openBatches);
          result.observe(retained, stats.retainedBytes);
        }
      } catch {
        // A store that cannot answer is reported by its own logs and readiness; it must not break the other gauges.
      }
      result.observe(loopDelay, loopDelay99());
      result.observe(rss, process.memoryUsage.rss());
      result.observe(build, 1, {version} as Attributes);
    }, [queue, inflight, uploads, batchesOpen, retained, loopDelay, rss, build]);
    return true;
  });
}
