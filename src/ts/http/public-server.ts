import Fastify, {type FastifyBaseLogger, type FastifyInstance, type RouteHandlerMethod} from "fastify";
import {fastifyStatic} from "@fastify/static";
import {paths} from "../services/core/paths";
import {runInScope} from "../services/core/request-scope.service";
import {createLogger} from "../services/core/logger.service";
import type {Config} from "../services/core/config.service";
import {registerApplicationPackageRoutes} from "../routes/application-package.route";
import {registerAccessLog, registerClientErrorLog, requestLogging} from "./access-log";
import {registerErrorHandling} from "./error-handler";
import {registerRequestId} from "./request-id";
import {registerSecurityHeaders} from "./security-headers";
import {applyHeadersTimeout, serverOptions} from "./server-options";

const PUBLIC_BODY_LIMIT = 1024 * 1024;

export interface PublicAppDeps {
  config: Config;
  /** The xmcp handler; injected so tests do not need the generated adapter. */
  mcpHandler: RouteHandlerMethod;
  /** The process's pino instance (`getLogger()`); tests pass a capture stream, the default is a quiet-able fresh one. */
  logger?: FastifyBaseLogger;
}

/**
 * The internet-facing listener: `/mcp`, `/applications/*`, the landing page and its assets. Nothing operational lives
 * here (see internal-server.ts). Not listening yet; the caller starts it.
 * CORS: `/mcp` gets `Access-Control-Allow-Origin: *` from the MCP adapter itself; packaging CORS is the packaging
 * routes' job. Nothing in these hooks sets or removes Access-Control-* headers.
 */
export function buildPublicApp({config, mcpHandler, logger}: PublicAppDeps): FastifyInstance {
  const requestTimeoutMs = config.http.requestTimeoutMs;
  const app = Fastify({
    loggerInstance: logger ?? createLogger({level: config.log.level}),
    logController: requestLogging(),
    ...serverOptions(config, {bodyLimit: PUBLIC_BODY_LIMIT, requestTimeoutMs}),
  });
  applyHeadersTimeout(app, config, requestTimeoutMs);
  registerRequestId(app);
  registerAccessLog(app);
  registerClientErrorLog(app);
  registerSecurityHeaders(app, {landingPage: true});
  registerErrorHandling(app);

  // The MCP middleware lives in the adapter bundle and cannot see the Fastify request; this hands it the request id.
  const scoped: RouteHandlerMethod = function (request, reply) {
    return runInScope({reqId: request.id}, () => mcpHandler.call(this, request, reply));
  };
  app.post("/mcp", scoped);
  app.get("/mcp", scoped);
  registerApplicationPackageRoutes(app);
  app.register(fastifyStatic, {root: paths.publicDir});
  return app;
}
