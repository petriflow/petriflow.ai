import type {FastifyError, FastifyInstance} from "fastify";

/**
 * Clients get `{status, error, requestId}`. 4xx keep their message (it describes the client's mistake); 5xx are
 * generic because messages can carry paths, SQL or library internals, and the details go to the log with the request id.
 * Handler errors the MCP adapter catches itself never reach this.
 */
export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError & {retryAfterSeconds?: unknown}, request, reply) => {
    const status = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
    if (status >= 500) {
      request.log.error({event: "http.error", err: error}, "Request failed");
      if (typeof error.retryAfterSeconds === "number") reply.header("retry-after", String(error.retryAfterSeconds));
      return reply.code(status).send({status: "error", error: "Internal error", requestId: request.id});
    }
    return reply.code(status).send({status: "error", error: error.message, requestId: request.id});
  });

  app.setNotFoundHandler((request, reply) =>
    reply.code(404).send({status: "error", error: "Not found", requestId: request.id}));
}
