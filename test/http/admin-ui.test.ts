import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {afterAll, afterEach, beforeAll, expect, test} from "vitest";
import type {FastifyInstance} from "fastify";
import pino from "pino";
import {buildPublicApp} from "../../src/ts/http/public-server";
import {AUTH, buildAdminApp, TOKEN} from "../routes/admin-helpers";
import {hijackingMcpHandler, testConfig} from "./helpers";

/** The exact policy of the admin UI: scripts and styles only from its own files, no inline code, no framing, no other origins. */
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

let root: string;
let uiDir: string;
beforeAll(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "petriflow-admin-ui-"));
  uiDir = path.join(root, "ui");
  mkdirSync(path.join(uiDir, "lib"), {recursive: true});
  writeFileSync(path.join(uiDir, "index.html"), "<!doctype html><title>Admin</title><script type=\"module\" src=\"app.js\"></script>");
  writeFileSync(path.join(uiDir, "app.js"), "export const ok = true;\n");
  writeFileSync(path.join(uiDir, "app.css"), "body{margin:0}\n");
  writeFileSync(path.join(uiDir, "lib", "logic.js"), "export const x = 1;\n");
  writeFileSync(path.join(uiDir, ".hidden"), "dotfile secret");
  writeFileSync(path.join(uiDir, "tailwind.css"), "@import 'tailwindcss'; /* source */");
  writeFileSync(path.join(uiDir, "notes.md"), "notes next to the files");
  writeFileSync(path.join(root, "outside.txt"), "outside secret");
});
afterAll(() => rmSync(root, {recursive: true, force: true}));

const apps: FastifyInstance[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

function build(env: NodeJS.ProcessEnv = {}) {
  const harness = buildAdminApp({env, adminUiDir: uiDir});
  apps.push(harness.app);
  return harness;
}

test("the index and the assets are served by the internal listener with the right types", async () => {
  const {app} = build();
  const index = await app.inject({url: "/admin/"});
  expect(index.statusCode).toBe(200);
  expect(index.headers["content-type"]).toContain("text/html");
  expect(index.body).toContain("Admin");
  expect((await app.inject({url: "/admin/app.js"})).headers["content-type"]).toMatch(/javascript/);
  expect((await app.inject({url: "/admin/app.css"})).headers["content-type"]).toContain("text/css");
  expect((await app.inject({url: "/admin/lib/logic.js"})).statusCode).toBe(200);
});

test("/admin without the slash goes to the slash", async () => {
  const {app} = build();
  const response = await app.inject({url: "/admin"});
  expect([301, 302, 307, 308]).toContain(response.statusCode);
  expect(response.headers.location).toBe("/admin/");
});

test("the page carries the strict policy and the usual hardening; nothing is cached without revalidation", async () => {
  const {app} = build();
  const index = await app.inject({url: "/admin/"});
  expect(index.headers["content-security-policy"]).toBe(CSP);
  expect(index.headers["x-content-type-options"]).toBe("nosniff");
  expect(index.headers["referrer-policy"]).toBe("no-referrer");
  expect(index.headers["cache-control"]).toBe("no-cache");
  expect((await app.inject({url: "/admin/app.js"})).headers["cache-control"]).toBe("no-cache");
  expect((await app.inject({url: "/admin/app.css"})).headers["cache-control"]).toBe("no-cache");
});

test("API responses keep their no-store and get no UI policy", async () => {
  const {app} = build();
  const info = await app.inject({url: "/admin/info"});
  expect(info.headers["cache-control"]).toBe("no-store");
  expect(info.headers["content-security-policy"]).toBeUndefined();
});

test("the page loads without a token even when one is configured, and the API still needs it", async () => {
  const {app} = build({ADMIN_TOKEN: TOKEN});
  expect((await app.inject({url: "/admin/"})).statusCode).toBe(200);
  expect((await app.inject({url: "/admin/app.js"})).statusCode).toBe(200);
  expect((await app.inject({url: "/admin/info"})).statusCode).toBe(401);
  expect((await app.inject({url: "/admin/info", headers: AUTH})).statusCode).toBe(200);
});

test.each([
  ["a path out of the folder", "/admin/../outside.txt"],
  ["an encoded path out of the folder", "/admin/%2e%2e/outside.txt"],
  ["an encoded slash", "/admin/..%2foutside.txt"],
  ["a backslash", "/admin/..%5coutside.txt"],
  ["a dotfile", "/admin/.hidden"],
  ["a NUL byte", "/admin/app.js%00.txt"],
  ["a folder without an index", "/admin/lib/"],
  ["a file that does not exist", "/admin/nope.js"],
  ["the stylesheet source", "/admin/tailwind.css"],
  ["a note", "/admin/notes.md"],
])("%s is not served", async (_name, url) => {
  const {app} = build();
  const response = await app.inject({url});
  expect(response.statusCode, url).toBeGreaterThanOrEqual(400);
  expect(response.body).not.toContain("outside secret");
  expect(response.body).not.toContain("dotfile secret");
});

test.each([
  ["a path that walks into the API", "/admin/../admin/info"],
  ["an encoded walk into the API", "/admin/%2e%2e/admin/status"],
  ["an encoded slash walk into the API", "/admin/..%2fadmin%2fstatus"],
  ["the UI prefix spelled with an encoded letter", "/%61dmin/../admin/info"],
])("%s does not get around the token", async (_name, url) => {
  const {app} = build({ADMIN_TOKEN: TOKEN});
  const response = await app.inject({url});
  expect(response.statusCode, url).not.toBe(200);
  expect(response.body).not.toContain("tokenConfigured");
});

test("everything else under /admin stays behind the token, also what does not exist, so the token hides which routes there are", async () => {
  const {app} = build({ADMIN_TOKEN: TOKEN});
  for (const url of ["/admin/nope", "/admin/nope.js", "/admin/lib/", "/admin/tailwind.css", "/admin/notes.md", "/admin/info/", "/admin/petriflow/sync/status", "/admin//info"]) {
    expect((await app.inject({url})).statusCode, url).toBe(401);
  }
  for (const method of ["POST", "PUT", "DELETE"] as const) {
    for (const url of ["/admin/app.js", "/admin/", "/admin/drain", "/admin/nope"]) {
      expect((await app.inject({method, url})).statusCode, `${method} ${url}`).toBe(401);
    }
  }
  // the same requests with the token: the API answers, the files are files, the rest is a plain 404
  expect((await app.inject({url: "/admin/nope", headers: AUTH})).statusCode).toBe(404);
  expect((await app.inject({url: "/admin/status", headers: AUTH})).statusCode).toBe(200);
});

test("the files and the API sit side by side: each gets its own headers and its own guard", async () => {
  const {app} = build({ADMIN_TOKEN: TOKEN});
  const page = await app.inject({url: "/admin/"});
  const api = await app.inject({url: "/admin/info", headers: AUTH});
  expect(page.statusCode).toBe(200);
  expect(page.headers["content-security-policy"]).toBe(CSP);
  expect(api.statusCode).toBe(200);
  expect(api.headers["content-security-policy"]).toBeUndefined();
  expect(api.headers["cache-control"]).toBe("no-store");
  // a refused API call is not dressed as a console file
  const refused = await app.inject({url: "/admin/info"});
  expect(refused.statusCode).toBe(401);
  expect(refused.headers["cache-control"]).toBe("no-store");
  expect(refused.headers["content-security-policy"]).toBeUndefined();
  // HEAD follows the same rules
  expect((await app.inject({method: "HEAD", url: "/admin/app.js"})).statusCode).toBe(200);
  expect((await app.inject({method: "HEAD", url: "/admin/info"})).statusCode).toBe(401);
});

test("the real console folder: its files are served, its sources and notes are not", async () => {
  const {app} = buildAdminApp({env: {ADMIN_TOKEN: TOKEN}});
  apps.push(app);
  for (const url of ["/admin/", "/admin/app.js", "/admin/lib/console.js", "/admin/vendor/alpine.csp.min.js", "/admin/assets/logo.png", "/admin/assets/favicon.ico"]) {
    expect((await app.inject({url})).statusCode, url).toBe(200);
  }
  for (const url of ["/admin/tailwind.css", "/admin/vendor/ALPINE.md", "/admin/assets/SOURCE.md"]) {
    expect((await app.inject({url})).statusCode, url).toBe(401);
    expect((await app.inject({url, headers: AUTH})).statusCode, url).toBe(404);
  }
});

test("only GET and HEAD reach the files; nothing else does anything", async () => {
  const {app, readiness} = build({ADMIN_TOKEN: TOKEN});
  expect((await app.inject({method: "HEAD", url: "/admin/app.js"})).statusCode).toBe(200);
  for (const method of ["POST", "PUT", "DELETE"] as const) {
    expect((await app.inject({method, url: "/admin/app.js", headers: AUTH})).statusCode, method).toBeGreaterThanOrEqual(400);
  }
  expect((await app.inject({method: "POST", url: "/admin/../admin/drain"})).statusCode).not.toBe(200);
  expect((await app.inject({method: "POST", url: "/admin/drain"})).statusCode).toBe(401);
  expect(readiness.adminDraining()).toBe(false);
});

test("an absolute-form request target for the UI does not open the API", async () => {
  const {app} = build({ADMIN_TOKEN: TOKEN});
  await app.listen({port: 0, host: "127.0.0.1"});
  const {port} = app.server.address() as net.AddressInfo;
  for (const line of ["GET http://x/admin/info HTTP/1.1", "GET http://x/admin/../admin/info HTTP/1.1"]) {
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(port, "127.0.0.1", () => socket.write(`${line}\r\nHost: x\r\nConnection: close\r\n\r\n`));
      let data = "";
      socket.on("data", (chunk) => { data += chunk.toString(); });
      socket.on("end", () => resolve(data));
      socket.on("error", reject);
    });
    expect(reply, line).not.toContain("tokenConfigured");
  }
});

test("the public listener has no admin UI", async () => {
  const app = buildPublicApp({config: testConfig(), mcpHandler: hijackingMcpHandler});
  apps.push(app);
  for (const url of ["/admin/", "/admin/app.js", "/admin", "/admin/index.html"]) {
    expect((await app.inject({url})).statusCode, url).toBe(404);
  }
});

test("without admin dependencies the internal app has no UI either", async () => {
  const {app} = buildAdminApp({withoutAdmin: true, adminUiDir: uiDir});
  apps.push(app);
  expect((await app.inject({url: "/admin/"})).statusCode).toBe(404);
});

test("a revalidation answer (304) also says no-cache", async () => {
  const {app} = build();
  const first = await app.inject({url: "/admin/app.js"});
  const etag = first.headers.etag as string;
  expect(etag).toBeTruthy();
  const again = await app.inject({url: "/admin/app.js", headers: {"if-none-match": etag}});
  expect(again.statusCode).toBe(304);
  expect(again.headers["cache-control"]).toBe("no-cache");
});

test("a console folder without the generated stylesheet is reported once at startup", async () => {
  const lines: string[] = [];
  const logger = pino({level: "warn"}, {write: (line: string) => { lines.push(line); }});
  const bare = path.join(root, "bare");
  mkdirSync(bare, {recursive: true});
  writeFileSync(path.join(bare, "index.html"), "<!doctype html>");
  const {app} = buildAdminApp({adminUiDir: bare, logger});
  apps.push(app);
  await app.ready();
  expect(lines.filter((l) => l.includes("admin_ui.stylesheet_missing"))).toHaveLength(1);
  // the fixture folder of the other tests has one
  const quiet: string[] = [];
  const {app: ok} = buildAdminApp({adminUiDir: uiDir, logger: pino({level: "warn"}, {write: (l: string) => { quiet.push(l); }})});
  apps.push(ok);
  await ok.ready();
  expect(quiet.filter((l) => l.includes("stylesheet_missing"))).toEqual([]);
});
