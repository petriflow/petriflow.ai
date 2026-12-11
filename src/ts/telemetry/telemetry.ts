/**
 * OpenTelemetry entry point, loaded in every process with `NODE_OPTIONS=--require dist/ts/telemetry/telemetry.js`
 * (and imported first by index.ts, which is a no-op when it already ran). It starts the SDK only when the standard
 * `OTEL_*` variables ask for an exporter; otherwise it loads nothing: no SDK package is even required, which is the
 * overhead guarantee of an unconfigured deployment. All SDK requires below are lazy for that reason.
 *
 * Instrumentation has to be registered before http, fastify, pino and undici are first required, hence the preload.
 */
import {readFileSync} from "node:fs";
import path from "node:path";
import {findAppRoot} from "../services/core/paths";
import {metricsExporters, telemetryRequested, tracesExporters} from "./telemetry-env";
import {telemetryHandle} from "./handle";

/** Probes are polled every few seconds; tracing them would bury the real traffic. */
const PROBE_PATHS = new Set(["/health", "/ready", "/metrics"]);
const pathOf = (url: string | undefined) => (url ?? "").split("?")[0];
/**
 * Anything the client chooses (path, query, Host, User-Agent, address) stays out of spans: a path is exported as the route
 * template only, `unmatched` when none matched. Batch ids are bearer capabilities and are path segments, so this covers them.
 * Emptied attributes are set to "" because an attribute cannot be removed from the start hook.
 */
const UNMATCHED = "unmatched";
const CLIENT_ATTRIBUTES = ["client.address", "network.peer.address", "network.peer.port", "user_agent.original", "server.address", "server.port", "url.query", "url.full", "http.url", "http.target"];
const blank = (keys: readonly string[]) => Object.fromEntries(keys.map((key) => [key, ""]));
/** A wildcard route (static files, 404 handler) says nothing about the request, so it reads as unmatched. */
const routeTemplate = (route: unknown) => (typeof route === "string" && route !== "/*" ? route : UNMATCHED);

function version(): string {
  try {
    return JSON.parse(readFileSync(path.join(findAppRoot(__dirname), "package.json"), "utf8")).version ?? "unknown";
  } catch {
    return "unknown";
  }
}

const number = (value: string | undefined, fallback: number) => (value && /^\d+$/.test(value) ? Number(value) : fallback);

function startSdk(env: NodeJS.ProcessEnv): void {
  // The SDK would otherwise default the logs signal to OTLP; logs stay on stdout in this release.
  env.OTEL_LOGS_EXPORTER ??= "none";
  // The server is anonymous and public: a caller's `traceparent` would force sampling (defeating the ratio) and choose trace
  // ids in the operator's backend. Opt in with OTEL_PROPAGATORS=tracecontext behind a trusted ingress.
  env.OTEL_PROPAGATORS ??= "none";
  // The default detectors export machine id, OS user and the full command line; keep the instance id and OTEL_RESOURCE_ATTRIBUTES.
  env.OTEL_NODE_RESOURCE_DETECTORS ??= "serviceinstance,env";

  const {NodeSDK} = require("@opentelemetry/sdk-node") as typeof import("@opentelemetry/sdk-node");
  const {resourceFromAttributes} = require("@opentelemetry/resources") as typeof import("@opentelemetry/resources");
  const {HttpInstrumentation} = require("@opentelemetry/instrumentation-http") as typeof import("@opentelemetry/instrumentation-http");
  const {FastifyOtelInstrumentation} = require("@fastify/otel") as typeof import("@fastify/otel");
  const {PinoInstrumentation} = require("@opentelemetry/instrumentation-pino") as typeof import("@opentelemetry/instrumentation-pino");
  const {UndiciInstrumentation} = require("@opentelemetry/instrumentation-undici") as typeof import("@opentelemetry/instrumentation-undici");

  const metricReaders = buildMetricReaders(env);
  const sdk = new NodeSDK({
    // Standard OTEL_SERVICE_NAME / OTEL_RESOURCE_ATTRIBUTES win over these defaults.
    serviceName: env.OTEL_SERVICE_NAME || /service\.name=/.test(env.OTEL_RESOURCE_ATTRIBUTES ?? "") ? undefined : "petriflow-mcp",
    resource: resourceFromAttributes({
      "service.version": version(),
      ...(env.DEPLOY_ENV ? {"deployment.environment": env.DEPLOY_ENV} : {}),
    }),
    metricReaders,
    // Without a traces exporter the SDK would default to OTLP on localhost; an empty list means no tracer provider.
    ...(tracesExporters(env).length === 0 ? {spanProcessors: []} : {}),
    instrumentations: [
      new HttpInstrumentation({
        ignoreIncomingRequestHook: (request) => PROBE_PATHS.has(pathOf(request.url)),
        // The route is only known once the response is written (applyCustomAttributesOnSpan below), so start with none.
        startIncomingSpanHook: () => ({...blank(CLIENT_ATTRIBUTES), "url.path": UNMATCHED}),
        applyCustomAttributesOnSpan: (span) => {
          span.setAttribute("url.path", routeTemplate((span as unknown as {attributes?: Record<string, unknown>}).attributes?.["http.route"]));
        },
      }),
      // Hook and handler spans (onRequest, preHandler, 'handler - name') are noise; the request span and the route are what matters.
      new FastifyOtelInstrumentation({
        registerOnInitialization: true,
        instrumentHooks: false,
        instrumentHandler: false,
        ignorePaths: ({url}) => PROBE_PATHS.has(pathOf(url)),
        requestHook: (span, request) => { span.setAttribute("url.path", routeTemplate(request.routeOptions?.url)); },
      }),
      // Adds trace_id / span_id / trace_flags to every pino record written inside a span.
      new PinoInstrumentation({disableLogSending: true}),
      new UndiciInstrumentation(),
    ],
  });
  sdk.start();
  // OTEL_LOG_LEVEL asks for the SDK's own console diagnostics; otherwise SDK and exporter failures go to the log, rate limited.
  if (!env.OTEL_LOG_LEVEL) (require("./diag") as typeof import("./diag")).installDiagLogger();
  telemetryHandle().shutdown = () => sdk.shutdown();
}

function buildMetricReaders(env: NodeJS.ProcessEnv) {
  const names = metricsExporters(env);
  if (names.length === 0) return [];
  const {PeriodicExportingMetricReader, ConsoleMetricExporter} = require("@opentelemetry/sdk-metrics") as typeof import("@opentelemetry/sdk-metrics");
  // The reader refuses a timeout longer than the interval, so a short interval shortens the timeout too.
  const interval = number(env.OTEL_METRIC_EXPORT_INTERVAL, 60_000);
  const periodic = (exporter: ConstructorParameters<typeof PeriodicExportingMetricReader>[0]["exporter"]) =>
    new PeriodicExportingMetricReader({
      exporter,
      exportIntervalMillis: interval,
      exportTimeoutMillis: Math.min(number(env.OTEL_METRIC_EXPORT_TIMEOUT, 30_000), interval),
    });

  const readers = [];
  for (const name of names) {
    if (name === "otlp") {
      // shortcut: metrics go out as OTLP/HTTP (OTEL_EXPORTER_OTLP_* endpoint, headers, timeout are honoured); an
      // OTEL_EXPORTER_OTLP_PROTOCOL of grpc applies to traces only. Add the grpc exporter package if a collector needs it.
      const {OTLPMetricExporter} = require("@opentelemetry/exporter-metrics-otlp-http") as typeof import("@opentelemetry/exporter-metrics-otlp-http");
      readers.push(periodic(new OTLPMetricExporter()));
    } else if (name === "console") {
      readers.push(periodic(new ConsoleMetricExporter()));
    } else if (name === "prometheus") {
      // No listener of its own: the internal app serves the scrape as /metrics (index.ts), next to /health and /ready.
      const {PrometheusExporter} = require("@opentelemetry/exporter-prometheus") as typeof import("@opentelemetry/exporter-prometheus");
      const exporter = new PrometheusExporter({preventServerStart: true});
      telemetryHandle().prometheus = exporter;
      readers.push(exporter);
    }
  }
  return readers;
}

if (telemetryRequested(process.env)) {
  try {
    startSdk(process.env);
  } catch (error) {
    // A broken telemetry setup must never keep the service from starting.
    process.stderr.write(`telemetry: failed to start OpenTelemetry, continuing without it: ${(error as Error).message}\n`);
  }
}
