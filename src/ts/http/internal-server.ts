import Fastify, {type FastifyBaseLogger, type FastifyInstance} from "fastify";
import type {Config} from "../services/core/config.service";
import type {ReleaseSyncService} from "../services/petriflow/release-sync.service";
import {registerAdminRoutes} from "../routes/admin.route";
import {registerPetriflowSyncRoute} from "../routes/petriflow-sync.route";
import type {AdminDeps} from "../services/admin/admin-view.service";
import {registerAdminAuth} from "./admin-auth";
import {registerAdminUi} from "./admin-ui";
import {paths} from "../services/core/paths";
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
  /** `lastRun` is optional so tests and callers that only synchronize keep working; the status route needs it. */
  syncService: Pick<ReleaseSyncService, "sync"> & Partial<Pick<ReleaseSyncService, "lastRun">>;
  /** The admin API (`/admin/*`); omit for none. The auth hook is independent of it: ADMIN_TOKEN also protects the sync route. */
  admin?: AdminDeps;
  /** Folder of the admin UI files (default: `src/admin-ui`); served only together with `admin`. Tests pass a fixture. */
  adminUiDir?: string;
  /** Shared with the public app so both write to the same log stream; omit for no logging (tests). */
  logger?: FastifyBaseLogger;
  /**
   * Extension point for later tracks (`/metrics`, ...): each entry registers its routes on the internal app.
   * The internal listener is never exposed publicly, so operational endpoints belong here.
   */
  routes?: InternalRoute[];
}

/** The listener for the orchestrator and operators: liveness, readiness and admin. Not listening yet. */
export function buildInternalApp({config, readiness, syncService, admin, adminUiDir, logger, routes = []}: InternalAppDeps): FastifyInstance {
  const app = Fastify({
    ...(logger ? {loggerInstance: logger, logController: requestLogging()} : {logger: false}),
    ...serverOptions(config, {bodyLimit: INTERNAL_BODY_LIMIT, requestTimeoutMs: INTERNAL_REQUEST_TIMEOUT_MS}),
  });
  applyHeadersTimeout(app, config, INTERNAL_REQUEST_TIMEOUT_MS);
  registerRequestId(app);
  registerAccessLog(app);
  registerClientErrorLog(app);
  registerSecurityHeaders(app, {landingPage: false, adminUi: Boolean(admin)});
  registerErrorHandling(app);
  // Before every route, so nothing under /admin is registered without it.
  if (config.admin.token) registerAdminAuth(app, config.admin.token);

  app.get("/health", async () => ({status: "ok"}));
  app.get("/ready", async (_request, reply) => {
    const report = await readiness.check();
    return reply.code(report.ready ? 200 : 503).send({status: report.ready ? "ready" : "not_ready", ...report});
  });
  // In LOCAL mode there is nothing to synchronize, so the route does not exist rather than answering "disabled".
  if (config.mode === "REMOTE") registerPetriflowSyncRoute(app, syncService);
  if (admin) {
    registerAdminRoutes(app, admin);
    registerAdminUi(app, adminUiDir ?? paths.adminUiDir);
  }
  for (const register of routes) register(app);
  return app;
}
