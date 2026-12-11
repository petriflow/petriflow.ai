import {afterEach, expect, test} from "vitest";
import type {FastifyInstance} from "fastify";
import {buildPublicApp} from "../../src/ts/http/public-server";
import {buildInternalApp} from "../../src/ts/http/internal-server";
import {Readiness} from "../../src/ts/http/readiness.service";
import {createLogger} from "../../src/ts/services/core/logger.service";
import {hijackingMcpHandler, testConfig} from "../http/helpers";
import {LogCapture} from "./capture";

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function publicApp(env: NodeJS.ProcessEnv = {}) {
  const out = new LogCapture();
  const logger = createLogger({destination: out, level: "debug"});
  const app = buildPublicApp({config: testConfig(env), mcpHandler: hijackingMcpHandler, logger});
  apps.push(app);
  return {app, out};
}

function internalApp() {
  const out = new LogCapture();
  const logger = createLogger({destination: out, level: "debug"});
  const readiness = new Readiness(() => ({ready: true}));
  readiness.markStarted();
  readiness.markGroovyWarm();
  const app = buildInternalApp({
    config: testConfig(), readiness, syncService: {sync: async () => ({} as never)}, logger,
    routes: [(a) => { a.get("/metrics", async () => "m"); }],
  });
  apps.push(app);
  return {app, out};
}

test("one access line per request, with the route template and no URL or query", async () => {
  const {app, out} = publicApp();
  await app.inject({method: "POST", url: "/mcp?token=QUERYSECRET", payload: {a: 1}, headers: {"user-agent": "test-agent/1"}});
  const lines = out.events("http.request");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({
    level: "info", method: "POST", route: "/mcp", status: 200, user_agent: "test-agent/1",
    bytes_in: expect.any(Number), bytes_out: expect.any(Number), ip: expect.any(String), reqId: expect.any(String),
  });
  expect(lines[0].duration_ms).toBeGreaterThanOrEqual(0);
  expect(out.raw.join("\n")).not.toContain("QUERYSECRET");
});

test("Fastify's own two-line request logging is off", async () => {
  const {app, out} = publicApp();
  await app.inject({url: "/"});
  expect(out.lines.filter((line) => /incoming request|request completed/.test(line.msg))).toEqual([]);
  expect(out.lines).toHaveLength(1);
});

test("a 404 logs the route as 'unmatched' at debug (scanner noise) and never the raw path", async () => {
  const {app, out} = publicApp();
  await app.inject({url: "/nope/SECRETPATH"});
  const [line] = out.events("http.request");
  expect(line).toMatchObject({level: "debug", status: 404, route: "unmatched"});
  expect(out.raw.join("\n")).not.toContain("SECRETPATH");
});

test("a 5xx logs at error", async () => {
  const {app, out} = publicApp();
  app.get("/boom", async () => { throw new Error("kaboom"); });
  await app.inject({url: "/boom"});
  const [line] = out.events("http.request");
  expect(line).toMatchObject({level: "error", status: 500, route: "/boom"});
});

test("the user agent is truncated to 200 characters", async () => {
  const {app, out} = publicApp();
  await app.inject({method: "POST", url: "/mcp", payload: {}, headers: {"user-agent": "u".repeat(500)}});
  expect(out.events("http.request")[0].user_agent).toHaveLength(200);
});

test("bytes_in comes from content-length", async () => {
  const {app, out} = publicApp();
  const body = JSON.stringify({pad: "x".repeat(100)});
  await app.inject({method: "POST", url: "/mcp", payload: body, headers: {"content-type": "application/json"}});
  expect(out.events("http.request")[0].bytes_in).toBe(Buffer.byteLength(body));
});

test("hijacked replies are logged with the status written to the raw response", async () => {
  const {app, out} = publicApp();
  await app.inject({method: "POST", url: "/mcp", payload: {}});
  expect(out.events("http.request")[0].status).toBe(200);
});

test("probe routes are not access-logged, other internal routes are", async () => {
  const {app, out} = internalApp();
  for (const url of ["/health", "/ready", "/metrics"]) await app.inject({url});
  expect(out.events("http.request")).toEqual([]);
  await app.inject({url: "/nowhere"});
  expect(out.events("http.request")).toHaveLength(1);
});

test("request ids are unique per request and the incoming one is propagated into the log and the header", async () => {
  const {app, out} = publicApp();
  const a = await app.inject({url: "/"});
  const b = await app.inject({url: "/"});
  const c = await app.inject({url: "/", headers: {"x-request-id": "edge-abc-1"}});
  const ids = out.events("http.request").map((line) => line.reqId);
  expect(new Set(ids).size).toBe(3);
  expect(ids[2]).toBe("edge-abc-1");
  expect(c.headers["x-request-id"]).toBe("edge-abc-1");
  expect(a.headers["x-request-id"]).not.toBe(b.headers["x-request-id"]);
});

test("the MCP handler runs in a request scope that carries the request id", async () => {
  const {currentScope} = await import("../../src/ts/services/core/request-scope.service");
  let seen: string | undefined;
  const out = new LogCapture();
  const app = buildPublicApp({
    config: testConfig(), logger: createLogger({destination: out, level: "debug"}),
    mcpHandler: async (request, reply) => { seen = currentScope()?.reqId; return hijackingMcpHandler(request, reply); },
  });
  apps.push(app);
  const response = await app.inject({method: "POST", url: "/mcp", payload: {}, headers: {"x-request-id": "scope-1"}});
  expect(seen).toBe("scope-1");
  expect(response.headers["x-request-id"]).toBe("scope-1");
});
