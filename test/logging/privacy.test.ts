import {afterEach, expect, test} from "vitest";
import type {FastifyInstance} from "fastify";
import {buildPublicApp} from "../../src/ts/http/public-server";
import {createLogger} from "../../src/ts/services/core/logger.service";
import {hijackingMcpHandler, testConfig} from "../http/helpers";
import {multipartBody} from "../routes/multipart.helper";
import {LogCapture} from "./capture";

const MARKER = "S3CR3T-MARKER-7f3a";
const apps: FastifyInstance[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

function setup() {
  const out = new LogCapture();
  const app = buildPublicApp({
    config: testConfig(), mcpHandler: hijackingMcpHandler, logger: createLogger({destination: out, level: "trace"}),
  });
  apps.push(app);
  return {app, out};
}

const hostileHeaders = {
  authorization: `Bearer ${MARKER}`, cookie: `sid=${MARKER}`, "x-api-key": MARKER, "user-agent": "agent",
  "x-forwarded-for": "203.0.113.9",
};

test("no log line contains request content, whatever the endpoint", async () => {
  const {app, out} = setup();
  app.get("/boom", async () => { throw new Error("internal failure"); });

  await app.inject({
    method: "POST", url: `/mcp?token=${MARKER}`, headers: {...hostileHeaders, "content-type": "application/json"},
    payload: JSON.stringify({jsonrpc: "2.0", method: "tools/call", params: {name: "validate_action", arguments: {definition: `${MARKER}()`}}}),
  });
  await app.inject({method: "POST", url: "/mcp", headers: {...hostileHeaders, "content-type": "application/json"}, payload: `{"broken": ${MARKER}`});
  await app.inject({url: `/no/such/${MARKER}?q=${MARKER}`, headers: hostileHeaders});
  await app.inject({url: `/boom?x=${MARKER}`, headers: hostileHeaders});

  const upload = multipartBody([
    {name: "appId", value: `app-${MARKER}`}, {name: "name", value: MARKER}, {name: "version", value: MARKER},
    {name: "description", value: MARKER}, {name: "validate", value: MARKER},
    {name: "files", filename: `${MARKER}.xml`, content: `<document><id>app/${MARKER}</id><action>${MARKER}()</action></document>`},
  ]);
  await app.inject({
    method: "POST", url: `/applications/package?x=${MARKER}`, payload: upload.payload,
    headers: {...hostileHeaders, "content-type": upload.contentType},
  });
  const valid = multipartBody([
    {name: "appId", value: "app"}, {name: "name", value: MARKER}, {name: "version", value: "1.0.0"},
    {name: "files", filename: "p.xml", content: `<document><id>app/p</id><action>${MARKER}()</action></document>`},
  ]);
  const ok = await app.inject({
    method: "POST", url: "/applications/package", payload: valid.payload, headers: {...hostileHeaders, "content-type": valid.contentType},
  });
  expect(ok.statusCode).toBe(200);
  await app.inject({
    method: "POST", url: `/applications/package/batches/${MARKER}/processes`, payload: valid.payload,
    headers: {...hostileHeaders, "content-type": valid.contentType},
  });

  expect(out.lines.length).toBeGreaterThan(4);
  expect(out.raw.filter((line) => line.includes(MARKER)).map((line) => line.slice(0, 300))).toEqual([]);
  // Without TRUST_PROXY a spoofed X-Forwarded-For must not become the logged client address.
  expect(out.events("http.request").every((line) => line.ip === "127.0.0.1")).toBe(true);
});

test("stack traces are logged for 5xx only", async () => {
  const {app, out} = setup();
  app.get("/boom", async () => { throw new Error("internal failure"); });
  await app.inject({url: "/boom"});
  await app.inject({url: "/nope"});
  await app.inject({method: "POST", url: "/mcp", headers: {"content-type": "application/json"}, payload: "{"});
  const withStack = out.lines.filter((line) => line.err?.stack);
  expect(withStack).toHaveLength(1);
  expect(withStack[0].status ?? withStack[0].err.message).toBeTruthy();
  expect(out.lines.filter((line) => line.status === 404 || line.status === 400).every((line) => !line.err)).toBe(true);
});
