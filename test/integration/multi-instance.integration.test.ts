import {spawn, spawnSync, type ChildProcess} from "node:child_process";
import {randomUUID} from "node:crypto";
import {mkdtempSync, rmSync} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {unzipSync} from "fflate";
import {afterAll, beforeAll, describe, expect, test} from "vitest";

/**
 * Several built server processes behind a round-robin helper. The batch flow needs Valkey (VALKEY_ADDRESSES) because it
 * is the only store two instances can share; the single-instance filesystem flow needs only the built server.
 */
const serverPath = process.env.PETRIFLOW_TEST_SERVER_PATH;
const valkeyAddresses = process.env.VALKEY_ADDRESSES;
// Readiness waits for the Groovy daemon, so /ready is asserted only where Groovy is installed.
const hasGroovy = spawnSync("groovy", ["--version"]).status === 0;

async function getFreePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const {port} = server.address() as net.AddressInfo;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

interface Server {
  url: string;
  internalUrl: string;
  child: ChildProcess;
  output: () => string;
  stop: () => Promise<void>;
}

async function startServer(env: Record<string, string | undefined>): Promise<Server> {
  const port = await getFreePort();
  const internalPort = await getFreePort();
  const base: NodeJS.ProcessEnv = {...process.env};
  delete base.VALKEY_ADDRESSES; // a server gets Valkey only when the test says so
  const child = spawn(process.execPath, [path.resolve(serverPath!)], {
    env: {
      ...base, HOST: "127.0.0.1", PORT: String(port), INTERNAL_HOST: "127.0.0.1", INTERNAL_PORT: String(internalPort),
      PETRIFLOW_MODE: "LOCAL", LOG_LEVEL: "silent", ...env,
    } as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", chunk => { output += chunk.toString(); });
  child.stderr?.on("data", chunk => { output += chunk.toString(); });
  const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
  const server: Server = {
    url: `http://127.0.0.1:${port}`,
    internalUrl: `http://127.0.0.1:${internalPort}`,
    child,
    output: () => output,
    stop: async () => {
      child.kill("SIGTERM");
      await Promise.race([exited, sleep(10_000)]);
      child.kill("SIGKILL");
    },
  };

  for (let attempt = 0; attempt < 300; attempt++) {
    if (child.exitCode !== null) throw new Error(`server exited early: ${output}`);
    try {
      // Where Groovy exists, wait for the warm-up too, so a later /ready assertion tests Valkey and not start-up timing.
      if ((await fetch(`${server.internalUrl}${hasGroovy ? "/ready" : "/health"}`)).status === 200) return server;
    } catch {
      // still starting
    }
    await sleep(100);
  }
  await server.stop();
  throw new Error(`server did not start: ${output}`);
}

/** Alternates over the servers, one request each. */
function roundRobin<T>(items: T[]): () => T {
  let next = 0;
  return () => items[next++ % items.length];
}

const MCP_HEADERS = {accept: "application/json, text/event-stream", "content-type": "application/json"};

async function rpc(server: Server, body: unknown, sessionId?: string) {
  return fetch(`${server.url}/mcp`, {
    method: "POST",
    headers: sessionId ? {...MCP_HEADERS, "mcp-session-id": sessionId} : MCP_HEADERS,
    body: JSON.stringify(body),
  });
}

/** The JSON-RPC message in a plain or event-stream MCP response. */
async function rpcResult(response: Response): Promise<{result?: {structuredContent?: any}; error?: {message: string}}> {
  const text = await response.text();
  const data = text.startsWith("{") ? text : text.split("\n").find(line => line.startsWith("data:"))?.slice(5) ?? "{}";
  return JSON.parse(data);
}

async function listVersions(server: Server, sessionId?: string) {
  const response = await rpc(server, {jsonrpc: "2.0", id: 2, method: "tools/call", params: {name: "list_versions", arguments: {}}}, sessionId);
  expect(response.status).toBe(200);
  const message = await rpcResult(response);
  expect(message.error).toBeUndefined();
  return message.result?.structuredContent?.versions as Array<{version: string}>;
}

async function initialize(server: Server): Promise<string | undefined> {
  const response = await rpc(server, {
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: {protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {name: "multi-instance-test", version: "1.0.0"}},
  });
  expect(response.status).toBe(200);
  await rpcResult(response);
  return response.headers.get("mcp-session-id") ?? undefined;
}

const processXml = (id: string) =>
  `<document><id>app/${id}</id><version>1.0.0</version><initials>P</initials><title>${id}</title></document>`;

function form(files: string[], fields: Record<string, string> = {}): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries({appId: "app", name: "App", version: "1.0.0", ...fields})) data.append(key, value);
  for (const id of files) data.append("files", new Blob([processXml(id)], {type: "application/xml"}), `${id}.xml`);
  return data;
}

const post = (server: Server, route: string, body?: FormData) => fetch(`${server.url}${route}`, {method: "POST", body});

async function createBatch(server: Server, fields: Record<string, string> = {}) {
  const response = await post(server, "/applications/package/batches", form([], fields));
  return {response, batchId: response.status === 201 ? (await response.json() as {batchId: string}).batchId : ""};
}

async function expectZip(response: Response, processIds: string[]) {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("application/zip");
  const entries = Object.keys(unzipSync(new Uint8Array(await response.arrayBuffer()))).sort();
  expect(entries).toEqual(["manifest.xml", ...processIds.map(id => `processes/app/${id}.xml`)].sort());
}

const batchRoute = (batchId: string, suffix = "") => `/applications/package/batches/${batchId}${suffix}`;
const UNKNOWN_BATCH = "00000000-0000-4000-8000-0000000000ff";

describe.skipIf(!serverPath || !valkeyAddresses)("two server instances sharing Valkey", () => {
  const prefix = `mi-${randomUUID()}`;
  let a: Server;
  let b: Server;
  let unreachable: Server;
  let pick: () => Server;

  beforeAll(async () => {
    const shared = {PACKAGE_BATCH_STORE: "valkey", VALKEY_ADDRESSES: valkeyAddresses, VALKEY_KEY_PREFIX: prefix};
    const closedPort = await getFreePort();
    // Wait for every start to settle: a failed one must not leave the servers that did start running.
    const settled = await Promise.allSettled([
      startServer(shared),
      startServer(shared),
      startServer({PACKAGE_BATCH_STORE: "valkey", VALKEY_ADDRESSES: `127.0.0.1:${closedPort}`, VALKEY_KEY_PREFIX: prefix}),
    ]);
    const failed = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failed) {
      await Promise.all(settled.map(result => result.status === "fulfilled" ? result.value.stop() : undefined));
      throw failed.reason;
    }
    [a, b, unreachable] = settled.map(result => (result as PromiseFulfilledResult<Server>).value);
    pick = roundRobin([a, b]);
  }, 120_000);

  afterAll(async () => {
    await Promise.all([a, b, unreachable].map(server => server?.stop()));
    // The test prefix is unique and every batch is completed or deleted, so nothing is left behind.
  });

  test("MCP works on either instance without a session: initialize on one, tools/call on the other", async () => {
    const version = (await listVersions(a))[0].version;
    for (let i = 0; i < 6; i++) {
      const first = pick();
      const second = pick();
      const sessionId = await initialize(first);
      expect((await listVersions(second, sessionId))[0].version).toBe(version);
    }
  }, 60_000);

  test("one-shot packaging works on either instance", async () => {
    for (let i = 0; i < 4; i++) {
      await expectZip(await post(pick(), "/applications/package", form(["one"])), ["one"]);
    }
  });

  test("a batch is created on A, extended on B and completed on A", async () => {
    const {response, batchId} = await createBatch(a, {validate: "false"});
    expect(response.status).toBe(201);

    const added = await post(b, batchRoute(batchId, "/processes"), form(["x", "y"]));
    expect(added.status).toBe(200);
    expect(await added.json()).toMatchObject({batchId, processCount: 2});
    expect((await post(a, batchRoute(batchId, "/processes"), form(["z"]))).status).toBe(200);

    await expectZip(await post(a, batchRoute(batchId, "/complete")), ["x", "y", "z"]);
    // completing removed it for everyone
    expect((await post(b, batchRoute(batchId, "/complete"))).status).toBe(404);
    expect((await post(b, batchRoute(batchId, "/processes"), form(["late"]))).status).toBe(404);
  }, 60_000);

  test("parallel adds of the same process id from A and B: one 200 and one 409", async () => {
    const {batchId} = await createBatch(a);
    for (const id of ["r1", "r2", "r3", "r4", "r5"]) {
      const results = await Promise.all([a, b].map(server => post(server, batchRoute(batchId, "/processes"), form([id]))));
      expect(results.map(result => result.status).sort(), id).toEqual([200, 409]);
    }
    await expectZip(await post(b, batchRoute(batchId, "/complete")), ["r1", "r2", "r3", "r4", "r5"]);
  }, 60_000);

  test("the per-client batch quota counts batches on both instances", async () => {
    // Default quota: 3 open batches per client IP; both servers see the same client (127.0.0.1).
    const ids: string[] = [];
    for (const server of [a, b, a]) {
      const {response, batchId} = await createBatch(server);
      expect(response.status).toBe(201);
      ids.push(batchId);
    }
    for (const server of [a, b]) {
      const refused = await createBatch(server);
      expect(refused.response.status).toBe(429);
      expect(refused.response.headers.get("retry-after")).toBeTruthy();
    }
    for (const id of ids) expect((await fetch(`${b.url}${batchRoute(id)}`, {method: "DELETE"})).status).toBe(204);
    const again = await createBatch(a);
    expect(again.response.status).toBe(201);
    await fetch(`${a.url}${batchRoute(again.batchId)}`, {method: "DELETE"});
  }, 60_000);

  test("an unknown or malformed batch is a 404 on both instances", async () => {
    for (const server of [a, b]) {
      for (const id of [UNKNOWN_BATCH, "not-a-batch", "..%2f..%2fetc"]) {
        expect((await post(server, batchRoute(id, "/processes"), form(["x"]))).status, id).toBe(404);
        expect((await post(server, batchRoute(id, "/complete"))).status, id).toBe(404);
        expect((await fetch(`${server.url}${batchRoute(id)}`, {method: "DELETE"})).status, id).toBe(404);
      }
    }
  });

  test("with Valkey down only the batch endpoints fail: 503 with Retry-After, MCP, one-shot packaging and readiness stay up", async () => {
    const started = Date.now();
    const {response} = await createBatch(unreachable);
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBeTruthy();
    expect(Date.now() - started).toBeLessThan(5_000);
    expect((await post(unreachable, batchRoute(UNKNOWN_BATCH, "/processes"), form(["x"]))).status).toBe(503);

    expect((await listVersions(unreachable)).length).toBeGreaterThan(0);
    await expectZip(await post(unreachable, "/applications/package", form(["one"])), ["one"]);
    expect((await fetch(`${unreachable.internalUrl}/health`)).status).toBe(200);
    if (hasGroovy) {
      expect((await fetch(`${unreachable.internalUrl}/ready`)).status, unreachable.output()).toBe(200);
    }
  }, 60_000);
});

describe.skipIf(!serverPath)("one instance with the default filesystem store", () => {
  let dir: string;
  let server: Server;

  beforeAll(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "petriflow-batches-e2e-"));
    server = await startServer({PACKAGE_BATCH_DIR: path.join(dir, "batches")});
  }, 120_000);

  afterAll(async () => {
    await server?.stop();
    rmSync(dir, {recursive: true, force: true});
  });

  test("the batch flow works without Valkey: create, add, complete, duplicate and unknown ids", async () => {
    const {response, batchId} = await createBatch(server);
    expect(response.status).toBe(201);
    expect((await post(server, batchRoute(batchId, "/processes"), form(["x"]))).status).toBe(200);
    expect((await post(server, batchRoute(batchId, "/processes"), form(["x"]))).status).toBe(409);
    await expectZip(await post(server, batchRoute(batchId, "/complete")), ["x"]);
    expect((await post(server, batchRoute(batchId, "/complete"))).status).toBe(404);
    expect((await post(server, batchRoute(UNKNOWN_BATCH, "/processes"), form(["x"]))).status).toBe(404);
  }, 60_000);
});
