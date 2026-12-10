import {spawn, spawnSync, type ChildProcess} from "node:child_process";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import {mkdtempSync, rmSync} from "node:fs";
import os from "node:os";
import {afterAll, expect, test} from "vitest";

const serverPath = process.env.PETRIFLOW_TEST_SERVER_PATH;
// The readiness probe writes into PACKAGE_BATCH_DIR; the default (shared os.tmpdir()/petriflow-batches) belongs to whoever ran first.
let batchRootDir: string | undefined;
// Created on first use: a file whose tests are all skipped must not leave a directory behind (afterAll does not run for it).
const batchRoot = () => (batchRootDir ??= mkdtempSync(path.join(os.tmpdir(), "petriflow-shutdown-")));
afterAll(() => { if (batchRootDir) rmSync(batchRootDir, {recursive: true, force: true}); });
// /ready needs the warmed-up Groovy daemon, so these tests need Groovy like the other end-to-end tests.
const hasGroovy = spawnSync("groovy", ["--version"]).status === 0;

async function getFreePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const {port} = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Server {
  publicUrl: string;
  internalUrl: string;
  publicPort: number;
  child: ChildProcess;
  output: () => string;
  exited: Promise<{code: number | null; signal: NodeJS.Signals | null; at: number}>;
}

async function startServer(env: Record<string, string>): Promise<Server> {
  const publicPort = await getFreePort();
  const internalPort = await getFreePort();
  const child = spawn(process.execPath, [path.resolve(serverPath!)], {
    env: {
      ...process.env, HOST: "127.0.0.1", PORT: String(publicPort), INTERNAL_HOST: "127.0.0.1", INTERNAL_PORT: String(internalPort),
      PETRIFLOW_MODE: "LOCAL", LOG_LEVEL: "info", PACKAGE_BATCH_DIR: path.join(batchRoot(), "batches"), ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk) => { output += chunk.toString(); });
  child.stderr?.on("data", (chunk) => { output += chunk.toString(); });
  const exited = new Promise<Server["exited"] extends Promise<infer T> ? T : never>((resolve) =>
    child.once("exit", (code, signal) => resolve({code, signal, at: Date.now()})));
  const server: Server = {
    publicUrl: `http://127.0.0.1:${publicPort}`, internalUrl: `http://127.0.0.1:${internalPort}`,
    publicPort, child, output: () => output, exited,
  };
  for (let attempt = 0; attempt < 600; attempt++) {
    if (child.exitCode !== null) throw new Error(`server exited early: ${output}`);
    try {
      if ((await fetch(`${server.internalUrl}/ready`)).status === 200) return server;
    } catch {
      // still starting
    }
    await sleep(100);
  }
  child.kill("SIGKILL");
  throw new Error(`server did not become ready: ${output}`);
}

function descendants(pid: number): number[] {
  const children = spawnSync("pgrep", ["-P", String(pid)]).stdout.toString().split("\n").filter(Boolean).map(Number);
  return children.flatMap((child) => [child, ...descendants(child)]);
}

const isAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

const BOUNDARY = "----shutdown";
const processXml = `<document><id>app/ok</id><version>1.0.0</version><initials>O</initials><title>O</title></document>`;
const multipart = [
  ...Object.entries({appId: "app", name: "App", version: "1.0.0"}).map(([key, value]) =>
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`),
  `--${BOUNDARY}\r\nContent-Disposition: form-data; name="files"; filename="p.xml"\r\nContent-Type: application/xml\r\n\r\n${processXml}\r\n`,
  `--${BOUNDARY}--\r\n`,
].join("");

/** An upload that has sent the first half of its body and waits for `finish()`: a deliberately slow, in-flight request. */
function slowUpload(server: Server) {
  const half = Math.floor(multipart.length / 2);
  let finish = () => {};
  const result = new Promise<{status?: number; body: Buffer}>((resolve, reject) => {
    const request = http.request({
      host: "127.0.0.1", port: server.publicPort, path: "/applications/package", method: "POST", agent: false,
      headers: {"content-type": `multipart/form-data; boundary=${BOUNDARY}`, "content-length": Buffer.byteLength(multipart)},
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({status: response.statusCode, body: Buffer.concat(chunks)}));
    });
    request.on("error", reject);
    request.write(multipart.slice(0, half));
    finish = () => request.end(multipart.slice(half));
  });
  return {result, finish: () => finish()};
}

test.skipIf(!serverPath || !hasGroovy)(
  "each listener answers only its own endpoints, and hijacked /mcp responses are hardened",
  async () => {
    const server = await startServer({});
    try {
      for (const url of ["/health", "/ready", "/admin/petriflow/sync", "/metrics"]) {
        expect((await fetch(`${server.publicUrl}${url}`)).status, `public ${url}`).toBe(404);
      }
      expect((await fetch(`${server.internalUrl}/health`)).status).toBe(200);
      expect((await fetch(`${server.internalUrl}/admin/petriflow/sync`, {method: "POST"})).status).toBe(404);
      expect((await fetch(`${server.internalUrl}/mcp`, {method: "POST"})).status).toBe(404);

      const landing = await fetch(server.publicUrl);
      expect(landing.status).toBe(200);
      expect(landing.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");

      const mcp = await fetch(`${server.publicUrl}/mcp`, {
        method: "POST",
        headers: {accept: "application/json, text/event-stream", "content-type": "application/json", "x-request-id": "e2e-1"},
        body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "tools/list"}),
      });
      expect(mcp.status).toBe(200);
      expect(mcp.headers.get("x-content-type-options")).toBe("nosniff");
      // xmcp sets its own (equally non-caching) value on event-stream responses and wins over our baseline.
      expect(mcp.headers.get("cache-control")).toMatch(/^no-(store|cache)/);
      expect(mcp.headers.get("x-request-id")).toBe("e2e-1");
      expect(mcp.headers.get("access-control-allow-origin")).toBe("*");
      await mcp.arrayBuffer();
    } finally {
      server.child.kill("SIGTERM");
      await Promise.race([server.exited, sleep(15_000)]);
      server.child.kill("SIGKILL");
    }
  },
  60_000,
);

test.skipIf(!serverPath || !hasGroovy)(
  "SIGTERM: not ready at once, in-flight upload completes after the listeners close, exit 0, no orphan JVM",
  async () => {
    const delayMs = 1500;
    const server = await startServer({SHUTDOWN_DELAY_MS: String(delayMs), SHUTDOWN_GRACE_MS: "10000"});
    const helpers = descendants(server.child.pid!);
    expect(helpers.length).toBeGreaterThan(0); // the warmed-up Groovy daemon

    const upload = slowUpload(server);
    await sleep(200); // let the server see the request headers

    const signalledAt = Date.now();
    server.child.kill("SIGTERM");

    let readyStatus = 200;
    let failing: string[] = [];
    for (let attempt = 0; attempt < 20 && readyStatus === 200; attempt++) {
      const response = await fetch(`${server.internalUrl}/ready`, {headers: {connection: "close"}});
      readyStatus = response.status;
      failing = (await response.json() as {failing: string[]}).failing;
    }
    expect(readyStatus).toBe(503);
    expect(failing).toEqual(["accepting"]);
    expect(Date.now() - signalledAt).toBeLessThan(delayMs); // flipped during the delay, before draining began

    // Past the delay the listener is closed: new connections are refused while the upload is still in flight.
    await sleep(delayMs + 500);
    await expect(fetch(`${server.publicUrl}/`, {headers: {connection: "close"}})).rejects.toThrow();

    upload.finish();
    const response = await upload.result;
    expect(response.status).toBe(200);
    expect(response.body.subarray(0, 2).toString()).toBe("PK");

    const exit = await Promise.race([server.exited, sleep(10_000).then(() => undefined)]);
    expect(exit, server.output()).toBeDefined();
    expect(exit).toMatchObject({code: 0, signal: null});
    expect(exit!.at - signalledAt).toBeLessThan(delayMs + 10_000);
    expect(server.output()).toContain("shutdown.draining");
    expect(server.output()).toContain("shutdown.closing");
    await sleep(300);
    expect(helpers.filter(isAlive)).toEqual([]);
  },
  60_000,
);

test.skipIf(!serverPath || !hasGroovy)(
  "a request that outlives the grace period is cut off and the process exits 1 without orphans",
  async () => {
    const server = await startServer({SHUTDOWN_DELAY_MS: "0", SHUTDOWN_GRACE_MS: "800"});
    const helpers = descendants(server.child.pid!);
    const upload = slowUpload(server);
    upload.result.catch(() => undefined); // the connection is destroyed on purpose
    await sleep(200);

    const signalledAt = Date.now();
    server.child.kill("SIGTERM");
    const exit = await Promise.race([server.exited, sleep(10_000).then(() => undefined)]);
    expect(exit, server.output()).toBeDefined();
    expect(exit).toMatchObject({code: 1, signal: null});
    expect(exit!.at - signalledAt).toBeLessThan(5000);
    expect(server.output()).toContain("shutdown.forced");
    await sleep(300);
    expect(helpers.filter(isAlive)).toEqual([]);
  },
  60_000,
);
