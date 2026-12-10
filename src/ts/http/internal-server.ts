import Fastify, {type FastifyBaseLogger, type FastifyInstance} from "fastify";
import type {Config} from "../services/config.service";
import type {ReleaseSyncService} from "../services/release-sync.service";
import {registerPetriflowSyncRoute} from "../routes/petriflow-sync.route";
import {registerAccessLog, registerClientErrorLog, requestLogging} from "./access-log";
import {registerErrorHandling} from "./error-handler";
import type {Readiness} from "./readiness.service";
import {registerRequestId} from "./request-id";
import {registerSecurityHeaders} from "./security-headers";
import {applyHeadersTimeout, serverOptions} from "./server-options";

const INTERNAL_BODY_LIMIT = 4096;
const INTERNAL_REQUEST_TIMEOUT_MS = 30_000;

export type InternalRoute = (app: FastifyInstance) => void;

export interface InternalAppDeps {
  config: Config;
  readiness: Readiness;
  syncService: Pick<ReleaseSyncService, "sync">;
  /** Shared with the public app so both write to the same log stream; omit for no logging (tests). */
  logger?: FastifyBaseLogger;
  /**
   * Extension point for later tracks (`/metrics`, ...): each entry registers its routes on the internal app.
   * The internal listener is never exposed publicly, so operational endpoints belong here.
   */
  routes?: InternalRoute[];
}

/** The listener for the orchestrator and operators: liveness, readiness and admin. Not listening yet. */
export function buildInternalApp({config, readiness, syncService, logger, routes = []}: InternalAppDeps): FastifyInstance {
  const app = Fastify({
    ...(logger ? {loggerInstance: logger, logController: requestLogging()} : {logger: false}),
    ...serverOptions(config, {bodyLimit: INTERNAL_BODY_LIMIT, requestTimeoutMs: INTERNAL_REQUEST_TIMEOUT_MS}),
  });
  applyHeadersTimeout(app, config, INTERNAL_REQUEST_TIMEOUT_MS);
  registerRequestId(app);
  registerAccessLog(app);
  registerClientErrorLog(app);
  registerSecurityHeaders(app, {landingPage: false});
  registerErrorHandling(app);

  app.get("/health", async () => ({status: "ok"}));
  app.get("/ready", async (_request, reply) => {
    const report = await readiness.check();
    return reply.code(report.ready ? 200 : 503).send({status: report.ready ? "ready" : "not_ready", ...report});
  });
  // In LOCAL mode there is nothing to synchronize, so the route does not exist rather than answering "disabled".
  if (config.mode === "REMOTE") registerPetriflowSyncRoute(app, syncService);
  for (const register of routes) register(app);
  return app;
}
