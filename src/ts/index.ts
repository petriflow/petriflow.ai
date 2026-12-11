// First on purpose: OpenTelemetry instrumentation must be registered before http, fastify and pino are loaded. Already
// done when the process was started with NODE_OPTIONS=--require telemetry.js (module cache); a no-op without OTEL_* env.
import "./telemetry/telemetry";
// Second on purpose: validates the configuration and the storage directory before any service loads (see the file).
import "./startup-guard";
import {xmcpHandler} from "#xmcp/adapter";
import cache from "./services/petriflow/cache.service";
import storage from "./services/petriflow/storage.service";
import {installLogLevelEffect} from "./services/admin/admin-effects";
import {getControlPlane, setControlPlane} from "./services/admin/admin-state.service";
import {buildReport, executeCommand, type AdminDeps} from "./services/admin/admin-view.service";
import {connectAdminBackend} from "./services/admin/admin-valkey-backend";
import {ClusterControlPlane} from "./services/admin/cluster-control-plane.service";
import {getPackagingHandle} from "./services/packaging/packaging-handle.service";
import {getLogger, serviceVersion} from "./services/core/logger.service";
import {featureFlags, knownToolNames} from "./services/core/feature-flags.service";
import validationService from "./services/validation/validation.service";
import actionValidationService from "./services/validation/action-validation.service";
import {getEnabledRules, rules} from "./services/validation/rules";
import releaseSyncService from "./services/petriflow/release-sync.service";
import petriflowSnapshotService from "./services/petriflow/petriflow-snapshot.service";
import petriflowVersionService from "./services/petriflow/petriflow-version.service";
import {PetriflowRuntimeService} from "./services/petriflow/petriflow-runtime.service";
import {getConfig, summarizeConfig, type Config} from "./services/core/config.service";
import {configWarnings} from "./services/core/config-warnings";
import {listenQuietly} from "./http/listen";
import {buildPublicApp} from "./http/public-server";
import {buildInternalApp, type InternalRoute} from "./http/internal-server";
import {batchDirCheck, Readiness} from "./http/readiness.service";
import {prometheusRoute} from "./telemetry/prometheus-route";
import {getMetricSources, registerObservableMetrics, setMetricSources} from "./telemetry/metrics";
import {shutdownTelemetry} from "./telemetry/handle";
import {createShutdown, installProcessHandlers} from "./http/shutdown";

/**
 * Extension point for the internal listener (`/metrics` and other operational routes added by later tracks).
 * Entries are registered on the internal app before it starts listening.
 */
const internalRoutes: InternalRoute[] = [];

async function main(): Promise<void> {
  const config: Config = getConfig();

  // The one pino instance: both listeners, the services and the xmcp adapter graph (through the registry) log through it.
  const log = getLogger();
  log.info({event: "config.effective", config: summarizeConfig(config)}, "Effective configuration");
  for (const warning of configWarnings(config)) log.warn({event: warning.event}, warning.message);
  const publicApp = buildPublicApp({config, mcpHandler: xmcpHandler, logger: log});

  const unknownDisabledFeatures = [
    ...featureFlags.unknownRuleNames(rules.map(rule => rule.name)).map(name => `rule:${name}`),
    ...featureFlags.unknownToolNames(knownToolNames).map(name => `tool:${name}`)
  ];
  if (unknownDisabledFeatures.length > 0) {
    log.warn({event: "config.unknown_features", features: unknownDisabledFeatures}, "Ignoring unknown disabled feature names");
  }
  validationService.registerRules(getEnabledRules());

  const metricsRoute = prometheusRoute();
  if (metricsRoute) internalRoutes.push(metricsRoute);
  else if (process.env.OTEL_METRICS_EXPORTER?.includes("prometheus")) {
    log.warn({event: "telemetry.prometheus_unavailable"}, "OTEL_METRICS_EXPORTER=prometheus is set but the OpenTelemetry SDK did not start; /metrics is not served");
  }
  setMetricSources({groovy: () => ({queueLength: actionValidationService.health().queueLength, inflight: actionValidationService.inflight()})});
  registerObservableMetrics(serviceVersion());

  const readiness = new Readiness(() => actionValidationService.health());
  // Only the filesystem store depends on a local directory; Valkey and memory batches never touch it.
  if (config.packaging.batchStore === "filesystem") {
    readiness.addCheck("batches", batchDirCheck(config.packaging.batchDir, {log}));
  }
  // The admin API: read routes always, mutating routes only with ADMIN_TOKEN (see routes/admin.route.ts).
  // With Valkey configured the control plane is shared by every instance (cluster scope, commands, registry); without it the
  // state lives in this process. Either way the hot paths read memory only.
  let admin!: AdminDeps;
  const clusterPlane = config.valkey.addresses.length > 0
    ? new ClusterControlPlane({
      connect: () => connectAdminBackend(config.valkey),
      instanceId: config.admin.instanceId,
      pollIntervalMs: config.admin.pollIntervalMs,
      heartbeatIntervalMs: config.admin.heartbeatIntervalMs,
      report: () => buildReport(admin),
      onCommand: (command) => executeCommand(admin, command),
    })
    : undefined;
  if (clusterPlane) setControlPlane(clusterPlane);
  const controlPlane = getControlPlane();
  installLogLevelEffect(controlPlane, log, {baseLevel: config.log.level});
  log.info({event: "admin.mode", mutating: Boolean(config.admin.token), cluster: Boolean(clusterPlane)},
    `Admin API: ${config.admin.token ? "read and mutating routes enabled" : "read-only (set ADMIN_TOKEN to enable changes)"}`
    + (clusterPlane ? "; shared through Valkey" : ""));
  admin = {
    config, readiness, controlPlane,
    groovy: actionValidationService,
    getStore: async () => getPackagingHandle()?.getStore(),
    peekStore: async () => getPackagingHandle()?.peekStore(),
    sync: releaseSyncService,
    versions: petriflowVersionService,
    storage,
    flags: featureFlags,
    knownTools: knownToolNames,
    ruleNames: () => rules.map(rule => rule.name),
    log,
    version: serviceVersion(),
    instanceId: config.admin.instanceId,
    startedAt: Date.now(),
    uploadsActive: () => getMetricSources().uploadsActive?.() ?? 0,
  };
  const internalApp = buildInternalApp({
    config, readiness, syncService: releaseSyncService, admin, logger: log, routes: internalRoutes,
  });
  const shutdown = createShutdown({
    readiness,
    delayMs: config.shutdown.delayMs,
    graceMs: config.shutdown.graceMs,
    servers: [publicApp, internalApp].map((app) => ({
      close: () => app.close(),
      closeIdleConnections: () => app.server.closeIdleConnections(),
      destroyConnections: () => app.server.closeAllConnections(),
    })),
    closeServices: async () => {
      actionValidationService.close();
      await clusterPlane?.close();
      await shutdownTelemetry();
    },
    exit: (code) => process.exit(code),
    log,
  });
  installProcessHandlers(process, shutdown);

  const runtime = new PetriflowRuntimeService(
    petriflowSnapshotService, petriflowVersionService, releaseSyncService,
    (context, message) => log.warn({event: "runtime.sync_incomplete", ...context}, message),
  );

  try {
    await runtime.initialize(config.mode);
    // Do not wait for the JVM: listening is not delayed, readiness stays false until the warm-up compile is done.
    void actionValidationService.warmUp().finally(() => readiness.markGroovyWarm());
    // Public first: once the internal /health answers, the public port is already accepting connections.
    const address = await listenQuietly(publicApp, {port: config.http.port, host: config.http.host});
    await listenQuietly(internalApp, {port: config.http.internalPort, host: config.http.internalHost});
    readiness.markStarted();
    // After the listeners are up: a slow or absent Valkey never delays startup or readiness.
    clusterPlane?.start();
    log.info({
      event: "app.start",
      address,
      port: config.http.port, host: config.http.host,
      internalPort: config.http.internalPort, internalHost: config.http.internalHost,
      mode: config.mode,
      cache: cache.status(),
    }, "Server running");
  } catch (err) {
    log.error({event: "app.start_failed", err}, "Startup failed; server will not start");
    await Promise.allSettled([publicApp.close(), internalApp.close()]);
    actionValidationService.close();
    process.exit(1);
  }
}

// Importing this module (tests) must not start servers; `node dist/ts/index.js` does.
if (require.main === module) void main();
