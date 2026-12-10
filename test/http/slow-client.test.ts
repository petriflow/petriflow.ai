import net from "node:net";
import {afterEach, expect, test} from "vitest";
import type {FastifyInstance} from "fastify";
import {buildInternalApp} from "../../src/ts/http/internal-server";
import {Readiness} from "../../src/ts/http/readiness.service";
import {buildPublicApp} from "../../src/ts/http/public-server";
import {hijackingMcpHandler, testConfig} from "./helpers";

// Node only checks headersTimeout/requestTimeout every connectionsCheckingInterval (default 30 s), so without
// serverOptions lowering it a "10 s" timeout is enforced up to 30 s late. These tests use real sockets on purpose.

const apps: FastifyInstance[] = [];
const sockets: net.Socket[] = [];
afterEach(async () => {
  sockets.splice(0).forEach((socket) => socket.destroy());
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function listen(app: FastifyInstance): Promise<number> {
  apps.push(app);
  await app.listen({port: 0, host: "127.0.0.1"});
  return (app.server.address() as net.AddressInfo).port;
}

/** Sends `head` then `drip` every 100 ms; resolves with the response text and the seconds until the server closed. */
function dripUntilClosed(port: number, head: string, drip: string): Promise<{seconds: number; text: string}> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    sockets.push(socket);
    const started = Date.now();
    let text = "";
    const timer = setInterval(() => socket.write(drip), 100);
    socket.on("data", (chunk) => { text += chunk.toString(); });
    socket.on("error", () => {});
    socket.on("close", () => {
      clearInterval(timer);
      resolve({seconds: (Date.now() - started) / 1000, text});
    });
    socket.on("connect", () => socket.write(head));
    setTimeout(() => { clearInterval(timer); reject(new Error("server never closed the connection")); }, 15_000).unref();
  });
}

test("a header drip is cut within about the headers timeout, not 30 s later", async () => {
  const app = buildPublicApp({config: testConfig({HTTP_HEADERS_TIMEOUT_MS: "1000"}), mcpHandler: hijackingMcpHandler});
  const port = await listen(app);
  const {seconds, text} = await dripUntilClosed(port, "GET / HTTP/1.1\r\nHost: x\r\n", "X-Drip: 1\r\n");
  expect(seconds).toBeLessThan(4);
  expect(text).toMatch(/^HTTP\/1\.1 408/);
}, 20_000);

test("a body drip is cut within about the request timeout", async () => {
  const app = buildPublicApp({config: testConfig({HTTP_REQUEST_TIMEOUT_MS: "2000"}), mcpHandler: hijackingMcpHandler});
  const port = await listen(app);
  const head = "POST /mcp HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100000\r\n\r\n";
  const {seconds} = await dripUntilClosed(port, head, "a");
  expect(seconds).toBeLessThan(5);
}, 20_000);

test("the internal listener cuts a header drip as well", async () => {
  const readiness = new Readiness(() => ({ready: true}));
  const app = buildInternalApp({
    config: testConfig({HTTP_HEADERS_TIMEOUT_MS: "1000"}), readiness,
    syncService: {sync: async () => { throw new Error("unused"); }},
  });
  const port = await listen(app);
  const {seconds} = await dripUntilClosed(port, "GET /health HTTP/1.1\r\nHost: x\r\n", "X-Drip: 1\r\n");
  expect(seconds).toBeLessThan(4);
}, 20_000);
