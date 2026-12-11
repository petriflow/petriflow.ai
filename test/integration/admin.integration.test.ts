import {spawn, spawnSync, type ChildProcess} from "node:child_process";
import {mkdtempSync, rmSync} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {afterAll, beforeAll, describe, expect, test} from "vitest";

/**
 * The admin API on the built server: auth, the kill switch reaching the MCP middleware (which lives in the xmcp adapter
 * bundle, a second module graph), maintenance reaching the packaging routes, drain, Groovy restart, the temporary log level
 * and the batch listing. Needs `PETRIFLOW_TEST_SERVER_PATH=dist/ts/index.js` and Groovy.
 */
const serverPath = process.env.PETRIFLOW_TEST_SERVER_PATH;
const hasGroovy = spawnSync("groovy", ["--version"]).status === 0;
const enabled = Boolean(serverPath) && hasGroovy;

const TOKEN = "integration-admin-token-0123456789abcdef";
const bearer = {authorization: `Bearer ${TOKEN}`};
const json = {...bearer, "content-type": "application/json"};

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const {port} = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

interface Server {
  base: string;
  internal: string;
  stop(): Promise<void>;
}

async function start(root: string, name: string, env: Record<string, string>): Promise<Server> {
  const [port, internalPort] = [await freePort(), await freePort()];
  const dir = path.join(root, name);
  const child: ChildProcess = spawn(process.execPath, [path.resolve(serverPath!)], {
    env: {
      ...process.env, HOST: "127.0.0.1", PORT: String(port), INTERNAL_HOST: "127.0.0.1", INTERNAL_PORT: String(internalPort),
      PETRIFLOW_MODE: "LOCAL", GROOVY_POOL_SIZE: "1", SHUTDOWN_DELAY_MS: "0",
      PETRIFLOW_STORAGE_DIR: path.join(dir, "storage"), PETRIFLOW_CACHE_FILE: path.join(dir, "cache.json"),
      PACKAGE_BATCH_DIR: path.join(dir, "batches"), PACKAGE_BATCH_STORE: "filesystem",
      // This file tests an instance on its own: the Valkey of a CI run must not turn it into a cluster member.
      VALKEY_ADDRESSES: "",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk) => { output += chunk.toString(); });
  child.stderr?.on("data", (chunk) => { output += chunk.toString(); });
  const internal = `http://127.0.0.1:${internalPort}`;
  for (let attempt = 0; ; attempt++) {
    if (child.exitCode !== null || attempt > 1200) throw new Error(`server not ready: ${output}`);
    try { if ((await fetch(`${internal}/ready`)).ok) break; } catch { /* starting */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return {
    base: `http://127.0.0.1:${port}`,
    internal,
    stop: async () => {
      child.kill("SIGTERM");
      await Promise.race([new Promise<void>((resolve) => child.once("exit", () => resolve())), new Promise<void>((resolve) => setTimeout(resolve, 5000))]);
      child.kill("SIGKILL");
    },
  };
}

async function callTool(base: string, name: string, args: Record<string, unknown> = {}) {
  const headers = {accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-protocol-version": "2025-06-18"};
  const rpc = async (payload: Record<string, unknown>, session?: string) => {
    const response = await fetch(`${base}/mcp`, {method: "POST", headers: {...headers, ...(session ? {"mcp-session-id": session} : {})}, body: JSON.stringify(payload)});
    const body = await response.text();
    const data = response.headers.get("content-type")?.includes("text/event-stream")
      ? body.split("\n").find((line) => line.startsWith("data:"))?.slice(5).trim() : body;
    return {response, message: data ? JSON.parse(data) : undefined};
  };
  const init = await rpc({jsonrpc: "2.0", id: 1, method: "initialize", params: {protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {name: "admin-it", version: "1"}}});
  const session = init.response.headers.get("mcp-session-id") ?? undefined;
  await rpc({jsonrpc: "2.0", method: "notifications/initialized"}, session);
  const {message} = await rpc({jsonrpc: "2.0", id: 2, method: "tools/call", params: {name, arguments: args}}, session);
  return message.result as {isError?: boolean; content?: Array<{text?: string}>};
}

const text = (result: {content?: Array<{text?: string}>}) => (result.content ?? []).map((part) => part.text ?? "").join("");

function packagingForm(): FormData {
  const form = new FormData();
  form.set("appId", "app");
  form.set("name", "App");
  form.set("version", "1.0.0");
  return form;
}

let root: string | undefined;
let secured: Server;
let open: Server;

describe.skipIf(!enabled)("admin API on the built server", () => {
  beforeAll(async () => {
    root = mkdtempSync(path.join(os.tmpdir(), "petriflow-admin-it-"));
    [secured, open] = await Promise.all([
      start(root, "secured", {ADMIN_TOKEN: TOKEN, LOG_LEVEL: "warn"}),
      start(root, "open", {LOG_LEVEL: "warn"}),
    ]);
  }, 120_000);
  afterAll(async () => {
    await Promise.all([secured?.stop(), open?.stop()]);
    if (root) rmSync(root, {recursive: true, force: true});
  });

  test("the token is required, the public port has no admin routes", async () => {
    expect((await fetch(`${secured.internal}/admin/info`)).status).toBe(401);
    const info = await fetch(`${secured.internal}/admin/info`, {headers: bearer});
    expect(info.status).toBe(200);
    const body = await info.json();
    expect(body.capabilities).toEqual({auth: true, mutating: true, cluster: false});
    expect(JSON.stringify(body)).not.toContain(TOKEN);
    expect((await fetch(`${secured.base}/admin/info`)).status).toBe(404);
    expect((await fetch(`${secured.base}/admin/info`, {headers: bearer})).status).toBe(404);
  });

  test("the token cannot be bypassed by writing the path differently", async () => {
    // Percent-encoded letters and an absolute-form request target reach the same routes as /admin/...
    expect((await fetch(`${secured.internal}/%61dmin/info`)).status).toBe(401);
    expect((await fetch(`${secured.internal}/%61dmin/drain`, {method: "POST"})).status).toBe(401);
    expect((await fetch(`${secured.internal}/%61dmin/maintenance`, {method: "PUT", headers: {"content-type": "application/json"}, body: JSON.stringify({packaging: true})})).status).toBe(401);
    const port = Number(new URL(secured.internal).port);
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(port, "127.0.0.1", () => socket.write("POST http://x/admin/drain HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"));
      let data = "";
      socket.on("data", (chunk) => { data += chunk.toString(); });
      socket.on("end", () => resolve(data));
      socket.on("error", reject);
    });
    expect(reply.split("\r\n")[0]).toMatch(/ 401 /);
    expect((await fetch(`${secured.internal}/ready`)).status).toBe(200);
  });

  test("a server without a token is read-only", async () => {
    const info = await (await fetch(`${open.internal}/admin/info`)).json();
    expect(info.capabilities).toEqual({auth: false, mutating: false, cluster: false});
    expect((await fetch(`${open.internal}/admin/status`)).status).toBe(200);
    expect((await fetch(`${open.internal}/admin/drain`, {method: "POST"})).status).toBe(404);
    expect((await fetch(`${open.internal}/admin/flags`, {method: "PUT", headers: {"content-type": "application/json"}, body: "{}"})).status).toBe(404);
  });

  test("the kill switch stops a tool in the MCP middleware and enabling it restores it", async () => {
    expect((await callTool(secured.base, "list_versions")).isError).toBeFalsy();

    const off = await fetch(`${secured.internal}/admin/flags`, {method: "PUT", headers: json, body: JSON.stringify({tools: {disable: ["list_versions"]}})});
    expect(off.status).toBe(200);
    const blocked = await callTool(secured.base, "list_versions");
    expect(blocked.isError).toBe(true);
    expect(text(blocked)).toContain("temporarily disabled by the operator");
    expect((await callTool(secured.base, "list_examples", {version: "latest"})).isError).toBeFalsy();

    const on = await fetch(`${secured.internal}/admin/flags`, {method: "PUT", headers: json, body: JSON.stringify({tools: {enable: ["list_versions"]}})});
    expect(on.status).toBe(200);
    expect((await callTool(secured.base, "list_versions")).isError).toBeFalsy();
  });

  test("packaging maintenance refuses uploads on the public port while MCP keeps working", async () => {
    const on = await fetch(`${secured.internal}/admin/maintenance`, {method: "PUT", headers: json, body: JSON.stringify({packaging: true, reason: "it", durationMs: 120_000})});
    expect(on.status).toBe(200);

    const refused = await fetch(`${secured.base}/applications/package/batches`, {method: "POST", body: packagingForm()});
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("30");
    expect((await callTool(secured.base, "list_versions")).isError).toBeFalsy();
    expect((await fetch(`${secured.internal}/ready`)).status).toBe(200);

    await fetch(`${secured.internal}/admin/maintenance`, {method: "PUT", headers: json, body: JSON.stringify({packaging: false})});
    const created = await fetch(`${secured.base}/applications/package/batches`, {method: "POST", body: packagingForm()});
    expect(created.status).toBe(201);
    await created.arrayBuffer();
  });

  test("batches are listed by reference only and can be deleted by it", async () => {
    // One batch exists from the maintenance test; add a second so the listing has something to show.
    const created = await fetch(`${secured.base}/applications/package/batches`, {method: "POST", body: packagingForm()});
    const {batchId} = await created.json() as {batchId: string};

    const listing = await fetch(`${secured.internal}/admin/batches`, {headers: bearer});
    const raw = await listing.text();
    expect(raw).not.toContain(batchId);
    const body = JSON.parse(raw);
    expect(body.store).toBe("filesystem");
    expect(body.open).toBeGreaterThanOrEqual(2);

    const ref = body.batches[0].ref as string;
    const removed = await fetch(`${secured.internal}/admin/batches/${ref}`, {method: "DELETE", headers: bearer});
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({removed: 1});
    const after = await (await fetch(`${secured.internal}/admin/batches`, {headers: bearer})).json();
    expect(after.open).toBe(body.open - 1);
  });

  test("drain takes the instance out of readiness, resume puts it back, liveness is unaffected", async () => {
    expect((await fetch(`${secured.internal}/admin/drain`, {method: "POST", headers: bearer})).status).toBe(200);
    const notReady = await fetch(`${secured.internal}/ready`);
    expect(notReady.status).toBe(503);
    expect((await notReady.json()).failing).toEqual(["accepting"]);
    expect((await fetch(`${secured.internal}/health`)).status).toBe(200);
    expect((await (await fetch(`${secured.internal}/admin/status`, {headers: bearer})).json()).draining).toEqual({admin: true, shutdown: false});

    expect((await fetch(`${secured.internal}/admin/resume`, {method: "POST", headers: bearer})).status).toBe(200);
    expect((await fetch(`${secured.internal}/ready`)).status).toBe(200);
  });

  test("restarting the Groovy daemons keeps validation working", async () => {
    expect((await callTool(secured.base, "validate_action", {definition: "int a = 1"})).isError).toBeFalsy();
    const restart = await fetch(`${secured.internal}/admin/groovy/restart`, {method: "POST", headers: bearer});
    expect(restart.status).toBe(200);
    const counts = await restart.json();
    expect(counts.restarted + counts.deferred).toBeGreaterThanOrEqual(1);
    expect((await callTool(secured.base, "validate_action", {definition: "int b = 2"})).isError).toBeFalsy();
    expect((await fetch(`${secured.internal}/ready`)).status).toBe(200);
  });

  test("a temporary log level shows as the effective one and can be cleared", async () => {
    const flags = async () => (await (await fetch(`${secured.internal}/admin/flags`, {headers: bearer})).json()).logLevel;
    expect(await flags()).toMatchObject({configured: "warn", effective: "warn"});

    const quieter = await fetch(`${secured.internal}/admin/log-level`, {method: "PUT", headers: json, body: JSON.stringify({level: "error", durationMs: 60_000})});
    expect(quieter.status).toBe(400);

    const set = await fetch(`${secured.internal}/admin/log-level`, {method: "PUT", headers: json, body: JSON.stringify({level: "debug", durationMs: 60_000})});
    expect(set.status).toBe(200);
    expect(await flags()).toMatchObject({configured: "warn", effective: "debug"});

    expect((await fetch(`${secured.internal}/admin/log-level`, {method: "DELETE", headers: bearer})).status).toBe(200);
    expect(await flags()).toMatchObject({configured: "warn", effective: "warn"});
  });

  test("validation maintenance answers validators with the operator error and recovers", async () => {
    await fetch(`${secured.internal}/admin/maintenance`, {method: "PUT", headers: json, body: JSON.stringify({validation: true, durationMs: 120_000})});
    const blocked = await callTool(secured.base, "validate_action", {definition: "int c = 3"});
    expect(blocked.isError).toBe(true);
    expect((await callTool(secured.base, "list_versions")).isError).toBeFalsy();
    await fetch(`${secured.internal}/admin/maintenance`, {method: "PUT", headers: json, body: JSON.stringify({validation: false})});
    expect((await callTool(secured.base, "validate_action", {definition: "int c = 3"})).isError).toBeFalsy();
  });

  test("/admin/cluster and /admin/versions describe this instance", async () => {
    const cluster = await (await fetch(`${secured.internal}/admin/cluster`, {headers: bearer})).json();
    expect(cluster.instances).toHaveLength(1);
    expect(cluster.instances[0]).toMatchObject({mode: "LOCAL", ready: true, draining: false});
    const versions = await (await fetch(`${secured.internal}/admin/versions`, {headers: bearer})).json();
    expect(versions).toMatchObject({mode: "LOCAL", source: "snapshot"});
    expect(versions.versions[0]).toMatchObject({installed: true, latest: true});
    expect(versions.versions[0].contentHash).toMatch(/^[0-9a-f]{64}$/);
  });
});
