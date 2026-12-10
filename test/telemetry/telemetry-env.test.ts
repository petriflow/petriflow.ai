import {expect, test} from "vitest";
import {metricsExporters, telemetryRequested, tracesExporters} from "../../src/ts/telemetry/telemetry-env";

test.each([
  [{}, false],
  [{OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318"}, true],
  [{OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://collector:4318/v1/traces"}, true],
  [{OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "http://collector:4318/v1/metrics"}, true],
  [{OTEL_TRACES_EXPORTER: "console"}, true],
  [{OTEL_METRICS_EXPORTER: "prometheus"}, true],
  [{OTEL_TRACES_EXPORTER: "none", OTEL_METRICS_EXPORTER: "none"}, false],
  [{OTEL_TRACES_EXPORTER: "none", OTEL_METRICS_EXPORTER: "none", OTEL_EXPORTER_OTLP_ENDPOINT: "http://x"}, false],
  [{OTEL_SDK_DISABLED: "true", OTEL_TRACES_EXPORTER: "console"}, false],
  [{OTEL_SDK_DISABLED: "TRUE", OTEL_EXPORTER_OTLP_ENDPOINT: "http://x"}, false],
  [{OTEL_SDK_DISABLED: "false", OTEL_TRACES_EXPORTER: "console"}, true],
  [{OTEL_TRACES_EXPORTER: " "}, false],
])("telemetryRequested(%j) = %s", (env, expected) => {
  expect(telemetryRequested(env)).toBe(expected);
});

test("an exporter list defaults to otlp only when an OTLP endpoint is set, and none switches a signal off", () => {
  expect(tracesExporters({OTEL_EXPORTER_OTLP_ENDPOINT: "http://x"})).toEqual(["otlp"]);
  expect(metricsExporters({OTEL_EXPORTER_OTLP_ENDPOINT: "http://x"})).toEqual(["otlp"]);
  expect(tracesExporters({OTEL_METRICS_EXPORTER: "prometheus"})).toEqual([]);
  expect(metricsExporters({OTEL_TRACES_EXPORTER: "console"})).toEqual([]);
  expect(metricsExporters({OTEL_METRICS_EXPORTER: "prometheus,console"})).toEqual(["prometheus", "console"]);
  expect(tracesExporters({OTEL_TRACES_EXPORTER: "none", OTEL_EXPORTER_OTLP_ENDPOINT: "http://x"})).toEqual([]);
  expect(metricsExporters({OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://x"})).toEqual([]);
});
