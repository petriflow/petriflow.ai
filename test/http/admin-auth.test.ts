import {afterEach, beforeEach, expect, test, vi} from "vitest";
import type {FastifyInstance} from "fastify";
import {createLogger} from "../../src/ts/services/core/logger.service";
import {LogCapture} from "../logging/capture";
import {AUTH, buildAdminApp, TOKEN} from "../routes/admin-helpers";

const apps: FastifyInstance[] = [];

// The failure-log limiter is process-wide (10 per minute): every test starts in a minute of its own.
const base = Date.now();
let minute = 0;
beforeEach(() => {
  vi.useFakeTimers({toFake: ["Date"]});
  vi.setSystemTime(base + ++minute * 61_000);
});
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function build(env: NodeJS.ProcessEnv = {ADMIN_TOKEN: TOKEN}) {
  const out = new LogCapture();
  const harness = buildAdminApp({env, logger: createLogger({destination: out, level: "debug"})});
  apps.push(harness.app);
  return {...harness, out};
}

test("without ADMIN_TOKEN the read routes are open and nothing asks for credentials", async () => {
  const {app} = build({});
  const response = await app.inject({url: "/admin/info"});
  expect(response.statusCode).toBe(200);
  expect(response.headers["www-authenticate"]).toBeUndefined();
});

test("with ADMIN_TOKEN the right bearer token gets through", async () => {
  const {app} = build();
  expect((await app.inject({url: "/admin/info", headers: AUTH})).statusCode).toBe(200);
});

test.each([
  ["no Authorization header", {}],
  ["a Basic scheme", {authorization: `Basic ${TOKEN}`}],
  ["a Bearer scheme without a value", {authorization: "Bearer"}],
  ["a Bearer scheme with only a space", {authorization: "Bearer "}],
  ["an empty header", {authorization: ""}],
  ["a wrong token of the same length", {authorization: `Bearer ${"x".repeat(TOKEN.length)}`}],
  ["a much shorter token", {authorization: "Bearer a"}],
  ["a much longer token", {authorization: `Bearer ${TOKEN}${TOKEN}`}],
  ["the token with a trailing space and more text", {authorization: `Bearer ${TOKEN} extra`}],
  ["the bare token without a scheme", {authorization: TOKEN}],
])("is refused with 401 and a challenge: %s", async (_name, headers) => {
  const {app} = build();
  const response = await app.inject({url: "/admin/info", headers});
  expect(response.statusCode).toBe(401);
  expect(response.headers["www-authenticate"]).toBe("Bearer");
  expect(response.json()).toEqual({status: "error", error: "Unauthorized"});
});

test("the scheme name is case-insensitive", async () => {
  const {app} = build();
  expect((await app.inject({url: "/admin/info", headers: {authorization: `bearer ${TOKEN}`}})).statusCode).toBe(200);
});

test("every /admin path is covered, even one that does not exist, and also with other methods", async () => {
  const {app} = build();
  for (const [method, url] of [["GET", "/admin/nope"], ["POST", "/admin/drain"], ["DELETE", "/admin/batches/abcdef12"], ["POST", "/admin"], ["GET", "/ADMIN/info"], ["GET", "/admin/lib/../info"], ["GET", "/admin/info?x=1"]] as const) {
    const response = await app.inject({method, url});
    expect(response.statusCode, `${method} ${url}`).toBe(401);
  }
});

// The admin console lives at /admin/ (admin-ui.ts): its own files, and /admin, which only redirects to the page, are open so that
// the page can load and ask for the token. Nothing else is.
test("the console's own files and the /admin redirect are open; the API next to them is not", async () => {
  const {app} = build();
  const redirect = await app.inject({url: "/admin"});
  expect(redirect.statusCode).toBe(302);
  expect(redirect.headers.location).toBe("/admin/");
  expect((await app.inject({url: "/admin/"})).statusCode).toBe(200);
  expect((await app.inject({url: "/admin/app.js"})).statusCode).toBe(200);
  expect((await app.inject({url: "/admin/status"})).statusCode).toBe(401);
});

// The router matches the decoded path (and, for an absolute-form request target, the path of the URL), so deciding from the
// raw request line alone let these through with no token at all.
test.each([
  ["a percent-encoded letter", "GET", "/%61dmin/info"],
  ["a percent-encoded letter in a mutating route", "POST", "/%61dmin/drain"],
  ["an encoded letter in a nested route", "GET", "/ad%6din/batches"],
  ["an upper-case encoded letter", "GET", "/%41dmin/info"],
  ["an encoded letter with a query", "GET", "/%61dmin/status?x=1"],
] as const)("%s cannot get around the token", async (_name, method, url) => {
  const {app, readiness} = build();
  const response = await app.inject({method, url});
  expect(response.statusCode, `${method} ${url}`).toBe(401);
  expect(readiness.adminDraining()).toBe(false);
});

test.each([
  ["GET http://x/admin/info HTTP/1.1"],
  ["POST http://x/admin/drain HTTP/1.1"],
  ["GET http://x/%61dmin/info HTTP/1.1"],
  ["PUT HTTP://X/admin/flags HTTP/1.1"],
])("an absolute-form request target (%s) cannot get around the token", async (requestLine) => {
  const {app, readiness} = build();
  await app.listen({port: 0, host: "127.0.0.1"});
  const {port} = app.server.address() as import("node:net").AddressInfo;
  const net = await import("node:net");
  const reply = await new Promise<string>((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write(`${requestLine}\r\nHost: x\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`));
    let data = "";
    socket.on("data", (chunk) => { data += chunk.toString(); });
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
  });
  expect(reply.split("\r\n")[0]).toMatch(/ (401|400|404) /);
  expect(reply).not.toContain("tokenConfigured");
  expect(readiness.adminDraining()).toBe(false);
});

test("the probes and metrics routes are not behind the token", async () => {
  const {app} = build();
  expect((await app.inject({url: "/health"})).statusCode).toBe(200);
  expect((await app.inject({url: "/ready"})).statusCode).toBe(200);
});

test("a failed attempt is logged without any credential material and counted", async () => {
  const {app, out} = build();
  await app.inject({url: "/admin/info", headers: {authorization: "Bearer SUPERSECRETGUESS-0123456789abcdef"}});
  await app.inject({url: "/admin/info"});
  const failures = out.events("admin.auth_failed");
  expect(failures.map((line) => line.reason)).toEqual(["invalid", "missing"]);
  expect(failures[0]).toMatchObject({level: "warn"});
  expect(out.raw.join("\n")).not.toContain("SUPERSECRETGUESS");
  expect(out.raw.join("\n")).not.toContain(TOKEN);
});

test("a flood of failed attempts writes at most ten lines per minute", async () => {
  const {app, out} = build();
  for (let i = 0; i < 25; i++) await app.inject({url: "/admin/info"});
  expect(out.events("admin.auth_failed").length).toBeLessThanOrEqual(10);
});
