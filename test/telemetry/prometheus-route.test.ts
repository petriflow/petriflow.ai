import {metrics} from "@opentelemetry/api";
import {PrometheusExporter} from "@opentelemetry/exporter-prometheus";
import {MeterProvider} from "@opentelemetry/sdk-metrics";
import {afterAll, expect, test} from "vitest";
import {buildInternalApp} from "../../src/ts/http/internal-server";
import {Readiness} from "../../src/ts/http/readiness.service";
import {createLogger} from "../../src/ts/services/core/logger.service";
import {telemetryHandle} from "../../src/ts/telemetry/handle";
import {prometheusRoute} from "../../src/ts/telemetry/prometheus-route";
import * as m from "../../src/ts/telemetry/metrics";
import {testConfig} from "../http/helpers";
import {LogCapture} from "../logging/capture";

const exporter = new PrometheusExporter({preventServerStart: true});
const provider = new MeterProvider({readers: [exporter]});
metrics.setGlobalMeterProvider(provider);
afterAll(() => provider.shutdown());

function internalApp(routes = [prometheusRoute()].filter((route) => route !== undefined)) {
  const out = new LogCapture();
  const readiness = new Readiness(() => ({ready: true}));
  const app = buildInternalApp({
    config: testConfig(), readiness, syncService: {sync: async () => ({} as never)}, routes,
    logger: createLogger({destination: out, level: "debug"}),
  });
  return {app, out};
}

test("without a Prometheus exporter there is no /metrics route", async () => {
  expect(prometheusRoute()).toBeUndefined();
  const {app} = internalApp([]);
  expect((await app.inject({url: "/metrics"})).statusCode).toBe(404);
  await app.close();
});

test("the exporter's scrape is served as /metrics on the internal app, and the scrape is not access-logged", async () => {
  telemetryHandle().prometheus = exporter;
  m.recordToolCall("list_versions", "ok", 5);
  m.registerObservableMetrics("1.2.3");
  const {app, out} = internalApp();
  const response = await app.inject({url: "/metrics"});
  expect(response.statusCode).toBe(200);
  expect(response.headers["content-type"]).toContain("text/plain");
  expect(response.body).toMatch(/mcp_tool_calls\S*\{[^}]*tool="list_versions"[^}]*outcome="ok"[^}]*\} 1/);
  expect(response.body).toMatch(/build_info\S*\{[^}]*version="1.2.3"/);
  expect(response.body).toContain("process_memory_rss");
  expect(out.events("http.request")).toEqual([]);
  await app.close();
  delete telemetryHandle().prometheus;
});
