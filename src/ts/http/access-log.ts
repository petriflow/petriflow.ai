import type {Socket} from "node:net";
import {LogController, type FastifyInstance, type FastifyRequest} from "fastify";

/** Fastify's own "incoming request"/"request completed" lines are replaced by the single `http.request` line below. */
export const requestLogging = () => new LogController({disableRequestLogging: true});

/** Orchestrator and scraper traffic: one line per probe every few seconds would drown the real requests. */
const PROBE_ROUTES = new Set(["/health", "/ready", "/metrics"]);
const MAX_USER_AGENT = 200;

interface Timing {
  start: bigint;
  socketBytes: number;
}
const timings = new WeakMap<FastifyRequest, Timing>();
/** A request already logged as aborted must not be logged a second time if its handler still completes. */
const abortLogged = new WeakSet<FastifyRequest>();

/** A real socket counts what it wrote; the mock socket of `inject` has no counter. */
function socketBytes(request: FastifyRequest): number {
  const written = request.raw.socket?.bytesWritten;
  return typeof written === "number" ? written : -1;
}

/** Scanner noise (404 on a route nobody registered) is debug: one warn line per probe would drown the real warnings. */
function levelFor(status: number, route: string | undefined): "debug" | "info" | "warn" | "error" {
  if (status >= 500) return "error";
  if (status >= 400) return route ? "warn" : "debug";
  return "info";
}

function contentLength(value: unknown): number {
  const bytes = Number(Array.isArray(value) ? value[0] : value);
  return Number.isFinite(bytes) && bytes >= 0 ? bytes : 0;
}

/**
 * One `http.request` line per request, from `onResponse`, instead of Fastify's own two lines. It logs the route
 * template (`/applications/package/batches/:batchId`), never the URL or query, so ids and tokens in paths cannot leak and
 * label cardinality stays bounded. The status is read from the raw response because the MCP adapter hijacks its reply.
 * `bytes_out` is what the socket wrote for this response (headers included); without a socket (inject) it falls back to
 * the content-length header. shortcut: HTTP pipelining on one socket would misattribute bytes; browsers and proxies don't pipeline.
 */
export function registerAccessLog(app: FastifyInstance): void {
  app.addHook("onRequest", (request, _reply, done) => {
    timings.set(request, {start: process.hrtime.bigint(), socketBytes: socketBytes(request)});
    done();
  });

  // The client closed the connection before the response was complete (aborted upload, slow-loris cut by a timeout):
  // onResponse never runs for these, so without this hook exactly the abusive traffic would leave no trace.
  app.addHook("onRequestAbort", (request, done) => {
    const route = request.routeOptions?.url;
    if (!(route && PROBE_ROUTES.has(route))) {
      abortLogged.add(request);
      const timing = timings.get(request);
      request.log.warn({
        event: "http.request",
        method: request.method,
        route: route ?? "unmatched",
        aborted: true,
        duration_ms: timing ? Math.round(Number(process.hrtime.bigint() - timing.start) / 1e4) / 100 : undefined,
        bytes_in: contentLength(request.headers["content-length"]),
        ip: request.ip,
        user_agent: String(request.headers["user-agent"] ?? "").slice(0, MAX_USER_AGENT),
      }, "request aborted");
    }
    done();
  });

  app.addHook("onResponse", (request, reply, done) => {
    const route = request.routeOptions?.url;
    if ((route && PROBE_ROUTES.has(route)) || abortLogged.has(request)) return done();
    const timing = timings.get(request);
    const status = reply.raw.statusCode;
    const bytesOut = timing && timing.socketBytes >= 0
      ? socketBytes(request) - timing.socketBytes
      : contentLength(reply.raw.getHeader("content-length"));
    request.log[levelFor(status, route)]({
      event: "http.request",
      method: request.method,
      route: route ?? "unmatched",
      status,
      duration_ms: timing ? Math.round(Number(process.hrtime.bigint() - timing.start) / 1e4) / 100 : undefined,
      bytes_in: contentLength(request.headers["content-length"]),
      bytes_out: bytesOut,
      ip: request.ip,
      user_agent: String(request.headers["user-agent"] ?? "").slice(0, MAX_USER_AGENT),
    }, "request");
    done();
  });
}

const CLIENT_ERROR_WINDOW_MS = 60_000;
const CLIENT_ERROR_MAX_PER_WINDOW = 10;

/**
 * Requests Node rejects before Fastify sees them (malformed request line, 431 header overflow, header/request timeout)
 * never reach a route, so they get `http.client_error`: the error code only (never the raw bytes), at most
 * CLIENT_ERROR_MAX_PER_WINDOW per minute, with the number of dropped lines on the next one.
 * Fastify's own `clientError` listener still answers 400/408/431 and destroys the socket; this one only observes.
 * TODO(observability): count these in a metric here (`recordClientError`) once the metric exists.
 */
export function registerClientErrorLog(app: FastifyInstance): void {
  let windowStart = 0;
  let logged = 0;
  let suppressed = 0;
  app.server.on("clientError", (error: NodeJS.ErrnoException, socket) => {
    // A plain disconnect has nothing to report. The socket is already destroyed here (Fastify's listener ran first), so only the code tells.
    if (error.code === "ECONNRESET") return;
    const now = Date.now();
    if (now - windowStart >= CLIENT_ERROR_WINDOW_MS) { windowStart = now; logged = 0; }
    if (logged >= CLIENT_ERROR_MAX_PER_WINDOW) { suppressed++; return; }
    logged++;
    app.log.warn({
      event: "http.client_error",
      code: typeof error.code === "string" ? error.code.slice(0, 64) : "unknown",
      ip: (socket as Socket).remoteAddress,
      ...(suppressed > 0 ? {suppressed} : {}),
    }, "client error");
    suppressed = 0;
  });
}
