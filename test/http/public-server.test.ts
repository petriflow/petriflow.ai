import http from "node:http";
import {afterEach, expect, test} from "vitest";
import type {FastifyInstance} from "fastify";
import {buildPublicApp} from "../../src/ts/http/public-server";
import {hijackingMcpHandler, testConfig} from "./helpers";

const apps: FastifyInstance[] = [];
function build(env: NodeJS.ProcessEnv = {}) {
  const app = buildPublicApp({config: testConfig(env), mcpHandler: hijackingMcpHandler});
  apps.push(app);
  return app;
}
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

test("serves /mcp and keeps the CORS header the MCP adapter sets", async () => {
  const response = await build().inject({method: "POST", url: "/mcp", payload: {jsonrpc: "2.0"}});
  expect(response.statusCode).toBe(200);
  expect(response.headers["access-control-allow-origin"]).toBe("*");
});

test("hijacked /mcp responses still get the security headers and a request id", async () => {
  const response = await build().inject({method: "POST", url: "/mcp", payload: {}});
  expect(response.headers["x-content-type-options"]).toBe("nosniff");
  expect(response.headers["referrer-policy"]).toBe("no-referrer");
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.headers["x-request-id"]).toBeTruthy();
});

test.each(["/health", "/ready", "/admin/petriflow/sync", "/metrics"])("the public listener does not answer %s", async (url) => {
  for (const method of ["GET", "POST"] as const) {
    const response = await build().inject({method, url});
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({status: "error", error: expect.any(String), requestId: expect.any(String)});
  }
});

test("the landing page has a CSP that forbids framing", async () => {
  const response = await build().inject({url: "/"});
  expect(response.statusCode).toBe(200);
  expect(response.headers["content-type"]).toContain("text/html");
  const csp = String(response.headers["content-security-policy"]);
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("default-src 'none'");
  expect(response.headers["x-content-type-options"]).toBe("nosniff");
});

test("static assets are cached for a long time and carry no CSP", async () => {
  const response = await build().inject({url: "/assets/logo.png"});
  expect(response.statusCode).toBe(200);
  expect(response.headers["cache-control"]).toMatch(/public, max-age=\d{5,}/);
  expect(response.headers["content-security-policy"]).toBeUndefined();
});

test("a body over 1 MiB is rejected with 413 and a readable message", async () => {
  const response = await build().inject({
    method: "POST", url: "/mcp", headers: {"content-type": "application/json"},
    payload: JSON.stringify({pad: "x".repeat(1024 * 1024)}),
  });
  expect(response.statusCode).toBe(413);
  expect(response.json()).toMatchObject({status: "error", error: expect.stringMatching(/large|limit/i)});
});

test("a failing handler returns a generic 500 with the request id and no internals", async () => {
  const app = buildPublicApp({
    config: testConfig(),
    mcpHandler: async () => { throw new Error("secret connection string /srv/app/db.ts"); },
  });
  apps.push(app);
  const response = await app.inject({method: "POST", url: "/mcp", payload: {}, headers: {"x-request-id": "trace-9"}});
  expect(response.statusCode).toBe(500);
  expect(response.json()).toEqual({status: "error", error: "Internal error", requestId: "trace-9"});
  expect(response.body).not.toContain("secret");
});

test("an error carrying retryAfterSeconds sets Retry-After but stays generic", async () => {
  const app = buildPublicApp({
    config: testConfig(),
    mcpHandler: async () => { throw Object.assign(new Error("groovy missing"), {statusCode: 503, retryAfterSeconds: 7}); },
  });
  apps.push(app);
  const response = await app.inject({method: "POST", url: "/mcp", payload: {}});
  expect(response.statusCode).toBe(503);
  expect(response.headers["retry-after"]).toBe("7");
  expect(response.json().error).toBe("Internal error");
});

test("applies the configured timeouts and limits to the HTTP server", async () => {
  const app = build({
    HTTP_CONNECTION_TIMEOUT_MS: "7000", HTTP_HEADERS_TIMEOUT_MS: "3000", HTTP_REQUEST_TIMEOUT_MS: "20000",
    HTTP_KEEP_ALIVE_TIMEOUT_MS: "61000", MAX_REQUESTS_PER_SOCKET: "50",
  });
  expect(app.server.timeout).toBe(7000);
  expect(app.server.headersTimeout).toBe(3000);
  expect(app.server.requestTimeout).toBe(20000);
  expect(app.server.keepAliveTimeout).toBe(61000);
  expect(app.server.maxRequestsPerSocket).toBe(50);
});

test("the default request timeout allows the slowest packaging upload", () => {
  expect(build().server.requestTimeout).toBe(300_000);
  expect(build().server.headersTimeout).toBe(10_000);
});

test("headersTimeout never exceeds a smaller requestTimeout", () => {
  const app = build({HTTP_HEADERS_TIMEOUT_MS: "10000", HTTP_REQUEST_TIMEOUT_MS: "4000"});
  expect(app.server.headersTimeout).toBe(4000);
});

test("trusts X-Forwarded-For only as configured", async () => {
  const ipOf = async (env: NodeJS.ProcessEnv) => {
    const app = build(env);
    app.get("/ip", async (request) => ({ip: request.ip}));
    const response = await app.inject({url: "/ip", remoteAddress: "10.0.0.5", headers: {"x-forwarded-for": "203.0.113.9"}});
    return response.json().ip;
  };
  expect(await ipOf({})).toBe("10.0.0.5");
  expect(await ipOf({TRUST_PROXY: "1"})).toBe("203.0.113.9");
  expect(await ipOf({TRUST_PROXY: "192.0.2.0/24"})).toBe("10.0.0.5");
});

test("in-flight requests finish while the app closes (real socket)", async () => {
  const app = buildPublicApp({
    config: testConfig(),
    mcpHandler: async (_request, reply) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return reply.send({done: true});
    },
  });
  await app.listen({port: 0, host: "127.0.0.1"});
  const {port} = app.server.address() as {port: number};
  // agent: false => Connection: close, so the closing app is not kept waiting by an idle keep-alive connection.
  const pending = new Promise<{status?: number; body: string}>((resolve, reject) => {
    const request = http.request({port, host: "127.0.0.1", path: "/mcp", method: "POST", agent: false, headers: {"content-type": "application/json"}}, (response) => {
      let body = "";
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => resolve({status: response.statusCode, body}));
    });
    request.on("error", reject);
    request.end("{}");
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await app.close();
  expect(await pending).toEqual({status: 200, body: JSON.stringify({done: true})});
});
