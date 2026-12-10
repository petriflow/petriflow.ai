import type {FastifyInstance} from "fastify";

// The landing page has one inline <style>, one inline <script> and a data: favicon/logo, and nothing else.
// shortcut: 'unsafe-inline' for script/style, move them into /assets files (or hash them) and drop it.
const LANDING_CSP = [
  "default-src 'none'",
  "img-src 'self' data:",
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const ASSET_CACHE_CONTROL = "public, max-age=86400";

function pathOf(url: string): string {
  const query = url.indexOf("?");
  return query === -1 ? url : url.slice(0, query);
}

function isStaticPath(path: string): boolean {
  return path === "/" || path === "/index.html" || path.startsWith("/assets/");
}

/**
 * Baseline headers for every response. They are set on the raw response in `onRequest` because the MCP adapter
 * hijacks its reply, which skips `onSend`; Fastify's own reply headers still override them. `onSend` only adds what
 * depends on the response (CSP on HTML, long cache for assets).
 */
export function registerSecurityHeaders(app: FastifyInstance, options: {landingPage: boolean}): void {
  app.addHook("onRequest", (request, reply, done) => {
    reply.raw.setHeader("x-content-type-options", "nosniff");
    reply.raw.setHeader("referrer-policy", "no-referrer");
    if (!options.landingPage || !isStaticPath(pathOf(request.url))) reply.raw.setHeader("cache-control", "no-store");
    done();
  });

  if (!options.landingPage) return;
  app.addHook("onSend", async (request, reply, payload) => {
    const path = pathOf(request.url);
    if (reply.statusCode === 200 && path.startsWith("/assets/")) reply.header("cache-control", ASSET_CACHE_CONTROL);
    if (String(reply.getHeader("content-type") ?? "").startsWith("text/html")) {
      reply.header("content-security-policy", LANDING_CSP);
    }
    return payload;
  });
}
