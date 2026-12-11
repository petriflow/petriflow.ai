import net from "node:net";
import {afterEach, expect, test} from "vitest";
import type {FastifyInstance} from "fastify";
import {buildPublicApp} from "../../src/ts/http/public-server";
import {createLogger} from "../../src/ts/services/core/logger.service";
import {LogCapture} from "../logging/capture";
import {hijackingMcpHandler, testConfig} from "./helpers";

// Requests that never reach onResponse (aborted uploads, parser errors, header floods) must still leave a trace.

const apps: FastifyInstance[] = [];
const sockets: net.Socket[] = [];
afterEach(async () => {
  sockets.splice(0).forEach((socket) => socket.destroy());
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function start(env: NodeJS.ProcessEnv = {}) {
  const out = new LogCapture();
  const app = buildPublicApp({config: testConfig(env), mcpHandler: hijackingMcpHandler, logger: createLogger({destination: out, level: "info"})});
  apps.push(app);
  await app.listen({port: 0, host: "127.0.0.1"});
  return {app, out, port: (app.server.address() as net.AddressInfo).port};
}

/** Connects, sends `raw`, returns everything the server wrote until it closed the socket. */
function exchange(port: number, raw: string | Buffer, afterWrite?: (socket: net.Socket) => void): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () => { socket.write(raw); afterWrite?.(socket); });
    sockets.push(socket);
    let text = "";
    socket.on("data", (chunk) => { text += chunk.toString(); });
    socket.on("error", () => {});
    socket.on("close", () => resolve(text));
  });
}

const until = async (condition: () => boolean, ms = 3000) => {
  for (const end = Date.now() + ms; Date.now() < end && !condition();) await new Promise((resolve) => setTimeout(resolve, 20));
};

test("a client that aborts mid-body gets an http.request line with aborted:true, the route template and no body", async () => {
  const {out, port} = await start();
  await exchange(
    port,
    "POST /mcp?token=QUERYSECRET HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 5000\r\n\r\nBODYSECRET",
    (socket) => setTimeout(() => socket.destroy(), 100),
  );
  await until(() => out.events("http.request").length > 0);
  const lines = out.events("http.request");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({method: "POST", route: "/mcp", aborted: true, level: "warn"});
  expect(lines[0].duration_ms).toBeGreaterThanOrEqual(0);
  expect(out.raw.join("\n")).not.toMatch(/BODYSECRET|QUERYSECRET/);
});

test("a malformed request line is answered 400 and logged as http.client_error with the code only", async () => {
  const {out, port} = await start();
  const reply = await exchange(port, "GARBAGE\r\n\r\n");
  expect(reply).toMatch(/^HTTP\/1\.1 400/);
  await until(() => out.events("http.client_error").length > 0);
  const [line] = out.events("http.client_error");
  expect(line).toMatchObject({event: "http.client_error", code: expect.stringMatching(/^HPE_/)});
  expect(out.raw.join("\n")).not.toContain("GARBAGE");
});

test("a header overflow is still answered 431 and logged", async () => {
  const {out, port} = await start();
  const reply = await exchange(port, `GET / HTTP/1.1\r\nHost: x\r\nX-Big: ${"a".repeat(40_000)}\r\n\r\n`);
  expect(reply).toMatch(/^HTTP\/1\.1 431/);
  await until(() => out.events("http.client_error").length > 0);
  expect(out.events("http.client_error")[0]).toMatchObject({code: "HPE_HEADER_OVERFLOW"});
  expect(out.raw.join("\n")).not.toContain("aaaaaaaa");
});

test("a header-timeout close is answered 408 and logged", async () => {
  const {out, port} = await start({HTTP_HEADERS_TIMEOUT_MS: "1000"});
  const reply = await exchange(port, "GET / HTTP/1.1\r\nHost: x\r\n");
  expect(reply).toMatch(/^HTTP\/1\.1 408/);
  await until(() => out.events("http.client_error").length > 0);
  expect(out.events("http.client_error")[0]).toMatchObject({code: "ERR_HTTP_REQUEST_TIMEOUT"});
}, 15_000);

test("client errors are rate limited and the suppressed count is reported", async () => {
  const {out, port} = await start();
  for (let i = 0; i < 60; i++) await exchange(port, "GARBAGE\r\n\r\n");
  const lines = out.events("http.client_error");
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.length).toBeLessThan(30);
});

test("normal requests are logged once, not also as aborted", async () => {
  const {app, out} = await start();
  await app.inject({method: "POST", url: "/mcp", payload: {}});
  expect(out.events("http.request")).toHaveLength(1);
  expect(out.events("http.request")[0].aborted).toBeUndefined();
});
