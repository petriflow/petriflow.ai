import {randomUUID} from "node:crypto";
import type {FastifyInstance} from "fastify";
import type {IncomingMessage} from "node:http";

/** Header- and log-safe request ids; shared with the MCP middleware. */
export const VALID_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

/** An incoming `X-Request-Id` is only trusted if it is short and header/log safe; anything else gets a fresh UUID. */
export function genReqId(request: IncomingMessage): string {
  const incoming = request.headers["x-request-id"];
  return typeof incoming === "string" && VALID_REQUEST_ID.test(incoming) ? incoming : randomUUID();
}

/**
 * Sets `X-Request-Id` on the raw response so hijacked replies (the MCP adapter writes to the socket itself) carry it too.
 * Use together with `genReqId` and `requestIdHeader: false` in the Fastify options.
 */
export function registerRequestId(app: FastifyInstance): void {
  app.addHook("onRequest", (request, reply, done) => {
    reply.raw.setHeader("x-request-id", request.id);
    done();
  });
}
