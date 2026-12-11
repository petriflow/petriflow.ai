import {createHash, timingSafeEqual} from "node:crypto";
import type {FastifyInstance} from "fastify";
import {allowLog} from "../services/core/logger.service";
import {recordAdminAction} from "../telemetry/metrics";

const LOG_LIMIT = 10;
const LOG_WINDOW_MS = 60_000;
const BEARER = /^Bearer\s+(\S+)$/i;

const digest = (value: string): Buffer => createHash("sha256").update(value).digest();

const underAdmin = (path: string): boolean => path.toLowerCase().startsWith("/admin");

/**
 * Whether a request is for the admin API. The raw request line is not enough: the router matches the percent-decoded path
 * (`/%61dmin/info` is `/admin/info`) and, for an absolute-form target (`GET http://x/admin/info`), the path of that URL, and
 * a guard that only reads the raw string let both through with no token. So a request is admin when the route it matched is
 * under /admin, or when its raw path, or its decoded path, is. A path that cannot be decoded is treated as admin: refusing a
 * malformed request costs nothing.
 */
function isAdminRequest(request: {url: string; routeOptions?: {url?: string; config?: {adminUi?: boolean}}}): boolean {
  // A matched route decides: the console's own files (marked in admin-ui.ts) are open, every other route under /admin is
  // guarded. The mark is set by the code that registers those routes, not derived from the path.
  const route = request.routeOptions?.url;
  if (route !== undefined) return underAdmin(route) && request.routeOptions?.config?.adminUi !== true;
  // No route matched (a 404): nothing is open, so a path that is admin, as spelled or as decoded, is guarded.
  const path = request.url.split("?")[0];
  if (underAdmin(path)) return true;
  try {
    return underAdmin(decodeURIComponent(path));
  } catch {
    return true;
  }
}

/**
 * With ADMIN_TOKEN set, every /admin* request needs `Authorization: Bearer <token>`. Both sides are hashed first so the
 * comparison takes the same time whatever the length of the guess. The header value is never logged.
 *
 * shortcut: no lockout after repeated failures. The token has at least 32 characters, so guessing is not the risk, and a
 * lockout would let anyone who can reach the internal port keep the operator out. Failures are logged (limited) and counted.
 */
export function registerAdminAuth(app: FastifyInstance, token: string): void {
  const expected = digest(token);
  app.addHook("onRequest", async (request, reply) => {
    if (!isAdminRequest(request)) return;
    const header = request.headers.authorization;
    const supplied = typeof header === "string" ? BEARER.exec(header)?.[1] : undefined;
    if (supplied !== undefined && timingSafeEqual(digest(supplied), expected)) return;

    const reason = supplied === undefined && !header ? "missing" : "invalid";
    recordAdminAction("auth", "denied");
    const verdict = allowLog("admin.auth_failed", LOG_LIMIT, LOG_WINDOW_MS);
    if (verdict.allowed) {
      request.log.warn({event: "admin.auth_failed", reason, ...(verdict.suppressed ? {suppressed: verdict.suppressed} : {})},
        "Admin request refused: missing or wrong credentials");
    }
    return reply.code(401).header("www-authenticate", "Bearer").send({status: "error", error: "Unauthorized"});
  });
}
