/**
 * Which OpenTelemetry signals the standard `OTEL_*` environment asks for. Pure and dependency-free: telemetry.ts
 * runs in every process through `NODE_OPTIONS=--require` and must stay cheap when nothing is requested.
 */

type Env = Record<string, string | undefined>;

const list = (value: string | undefined): string[] =>
  (value ?? "").split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean);

const has = (env: Env, ...names: string[]): boolean => names.some((name) => Boolean(env[name]?.trim()));

function exporters(env: Env, variable: string, signalEndpoint: string): string[] {
  const explicit = list(env[variable]);
  if (explicit.length > 0) return explicit.filter((name) => name !== "none" && name !== "null");
  return has(env, "OTEL_EXPORTER_OTLP_ENDPOINT", signalEndpoint) ? ["otlp"] : [];
}

export const tracesExporters = (env: Env): string[] => exporters(env, "OTEL_TRACES_EXPORTER", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT");
export const metricsExporters = (env: Env): string[] => exporters(env, "OTEL_METRICS_EXPORTER", "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT");

/** True when at least one signal has an exporter and the SDK is not switched off. */
export function telemetryRequested(env: Env): boolean {
  if (env.OTEL_SDK_DISABLED?.trim().toLowerCase() === "true") return false;
  return tracesExporters(env).length > 0 || metricsExporters(env).length > 0;
}
