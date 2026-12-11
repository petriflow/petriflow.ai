import type {Server} from "node:http";
import type {FastifyHttpOptions, FastifyInstance} from "fastify";
import type {Config} from "../services/core/config.service";
import {genReqId} from "./request-id";

/**
 * Fastify 5 fails closed on a numeric trustProxy (it never trusts), so a hop count is turned into the equivalent
 * function: the socket peer and the next `hops - 1` addresses of X-Forwarded-For are trusted.
 * shortcut: trusts the peer unconditionally, so a client that reaches the port directly can spoof its IP; use a CIDR list when that is possible.
 * A hop count larger than the real number of proxies is worse: the client picks its own `request.ip` with the left-most
 * X-Forwarded-For entry and rotates past the per-client quotas. Count the proxies exactly (a hop count of 1 for one ingress).
 */
function trustHops(hops: number): (address: string, hop: number) => boolean {
  return (_address, hop) => hop < hops;
}

/** Options shared by both listeners. Body limit and request timeout differ per listener. */
export function serverOptions(config: Config, limits: {bodyLimit: number; requestTimeoutMs: number}): FastifyHttpOptions<Server> {
  const {http} = config;
  return {
    // Node evaluates headersTimeout/requestTimeout only this often (default 30 s), so without it a "10 s" limit is
    // enforced up to 30 s late and a slow-loris connection lives 2-4x longer than configured.
    http: {connectionsCheckingInterval: 1000},
    connectionTimeout: http.connectionTimeoutMs,
    keepAliveTimeout: http.keepAliveTimeoutMs,
    requestTimeout: limits.requestTimeoutMs,
    maxRequestsPerSocket: http.maxRequestsPerSocket,
    bodyLimit: limits.bodyLimit,
    trustProxy: typeof http.trustProxy === "number" ? trustHops(http.trustProxy) : http.trustProxy,
    // New requests on a keep-alive connection are answered 503 while closing instead of being served or hanging.
    return503OnClosing: true,
    genReqId,
    requestIdHeader: false,
  };
}

/** Fastify has no option for `headersTimeout`; Node rejects a value above a non-zero `requestTimeout`. */
export function applyHeadersTimeout(app: FastifyInstance, config: Config, requestTimeoutMs: number): void {
  const {headersTimeoutMs} = config.http;
  app.server.headersTimeout = requestTimeoutMs > 0 ? Math.min(headersTimeoutMs, requestTimeoutMs) : headersTimeoutMs;
}
