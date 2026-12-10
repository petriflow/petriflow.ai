import type {InternalRoute} from "../http/internal-server";
import {telemetryHandle} from "./handle";

/**
 * `GET /metrics` for the internal listener, only when telemetry.ts created a Prometheus exporter
 * (`OTEL_METRICS_EXPORTER=prometheus`). The exporter writes to the raw response itself, so the reply is hijacked.
 */
export function prometheusRoute(): InternalRoute | undefined {
  const exporter = telemetryHandle().prometheus;
  if (!exporter) return undefined;
  return (app) => {
    app.get("/metrics", (request, reply) => {
      reply.hijack();
      exporter.getMetricsRequestHandler(request.raw, reply.raw);
    });
  };
}
