import {randomUUID} from "node:crypto";
import {spawn, spawnSync, type ChildProcess} from "node:child_process";
import {mkdtempSync, rmSync} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {afterAll, beforeAll, describe, expect, test} from "vitest";

/**
 * Several real servers sharing one Valkey: a change or a command made on one reaches the others, a server that starts later
 * applies what is already there and ignores old commands, and a server whose Valkey is unreachable keeps serving.
 * Needs `PETRIFLOW_TEST_SERVER_PATH=dist/ts/index.js`, Groovy and `VALKEY_ADDRESSES`.
 */
const serverPath = process.env.PETRIFLOW_TEST_SERVER_PATH;
const valkey = process.env.VALKEY_ADDRESSES;
const enabled = Boolean(serverPath && valkey) && spawnSync("groovy", ["--version"]).status === 0;

const TOKEN = "cluster-admin-token-0123456789abcdefgh";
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
  id: string;
  base: string;
  internal: string;
  stop(): Promise<void>;
}

let root: string;
const prefix = `admincluster-${randomUUID()}`;
const started: Server[] = [];

async function start(id: string, env: Record<string, string> = {}): Promise<Server> {
  const [port, internalPort] = [await freePort(), await freePort()];
  const dir = path.join(root, id);
  const child: ChildProcess = spawn(process.execPath, [path.resolve(serverPath!)], {
    env: {
      ...process.env, HOST: "127.0.0.1", PORT: String(port), INTERNAL_HOST: "127.0.0.1", INTERNAL_PORT: String(internalPort),
      PETRIFLOW_MODE: "LOCAL", GROOVY_POOL_SIZE: "1", SHUTDOWN_DELAY_MS: "0", LOG_LEVEL: "warn",
      PETRIFLOW_STORAGE_DIR: path.join(dir, "storage"), PETRIFLOW_CACHE_FILE: path.join(dir, "cache.json"),
      PACKAGE_BATCH_DIR: path.join(dir, "batches"), PACKAGE_BATCH_STORE: "filesystem",
      ADMIN_TOKEN: TOKEN, ADMIN_INSTANCE_ID: id, ADMIN_POLL_INTERVAL_MS: "500", ADMIN_HEARTBEAT_INTERVAL_MS: "1000",
      VALKEY_ADDRESSES: valkey!, VALKEY_KEY_PREFIX: prefix, VALKEY_REQUEST_TIMEOUT_MS: "500",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk) => { output += chunk.toString(); });
  child.stderr?.on("data", (chunk) => { output += chunk.toString(); });
  const internal = `http://127.0.0.1:${internalPort}`;
  for (let attempt = 0; ; attempt++) {
    if (child.exitCode !== null || attempt > 1200) throw new Error(`server ${id} not ready: ${output}`);
    try { if ((await fetch(`${internal}/ready`)).ok) break; } catch { /* starting */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const server: Server = {
    id, base: `http://127.0.0.1:${port}`, internal,
    stop: async () => {
      child.kill("SIGTERM");
      await Promise.race([new Promise<void>((resolve) => child.once("exit", () => resolve())), new Promise<void>((resolve) => setTimeout(resolve, 5000))]);
      child.kill("SIGKILL");
    },
  };
  started.push(server);
  return server;
}

const admin = (server: Server, url: string, init: RequestInit = {}) =>
  fetch(`${server.internal}${url}`, {...init, headers: {...(init.body ? json : bearer), ...init.headers}});

async function eventually<T>(what: string, check: () => Promise<T | false>, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check().catch(() => false as const);
    if (value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

async function callTool(server: Server, name: string, args: Record<string, unknown> = {}) {
  const headers = {accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-protocol-version": "2025-06-18"};
  const rpc = async (payload: Record<string, unknown>, session?: string) => {
    const response = await fetch(`${server.base}/mcp`, {method: "POST", headers: {...headers, ...(session ? {"mcp-session-id": session} : {})}, body: JSON.stringify(payload)});
    const body = await response.text();
    const data = response.headers.get("content-type")?.includes("text/event-stream")
      ? body.split("\n").find((line) => line.startsWith("data:"))?.slice(5).trim() : body;
    return {response, message: data ? JSON.parse(data) : undefined};
  };
  const init = await rpc({jsonrpc: "2.0", id: 1, method: "initialize", params: {protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {name: "cluster-it", version: "1"}}});
  const session = init.response.headers.get("mcp-session-id") ?? undefined;
  await rpc({jsonrpc: "2.0", method: "notifications/initialized"}, session);
  return (await rpc({jsonrpc: "2.0", id: 2, method: "tools/call", params: {name, arguments: args}}, session)).message.result as {isError?: boolean; content?: Array<{text?: string}>};
}

const blocked = async (server: Server) => (await callTool(server, "list_versions")).isError === true;
const ready = async (server: Server) => (await fetch(`${server.internal}/ready`)).status;

describe.skipIf(!enabled)("the admin control plane across several servers sharing Valkey", () => {
  let a: Server;
  let b: Server;

  beforeAll(async () => {
    root = mkdtempSync(path.join(os.tmpdir(), "petriflow-admin-cluster-"));
    [a, b] = await Promise.all([start("it-a"), start("it-b")]);
  }, 180_000);
  afterAll(async () => {
    await Promise.all(started.map((server) => server.stop()));
    if (root) rmSync(root, {recursive: true, force: true});
  });

  test("each server reports itself, and the cluster view lists both", async () => {
    const view = await eventually("both instances in the registry", async () => {
      const body = await (await admin(a, "/admin/cluster")).json();
      return body.total === 2 ? body : false;
    });
    expect(view).toMatchObject({scope: "cluster", clusterAvailable: true});
    expect(view.instances.map((instance: {id: string}) => instance.id)).toEqual(["it-a", "it-b"]);
    expect((await (await admin(a, "/admin/info")).json()).capabilities).toEqual({auth: true, mutating: true, cluster: true});
  });

  test("a kill switch set for the cluster on one server stops the tool on the other, and converges", async () => {
    expect(await blocked(b)).toBe(false);
    const response = await admin(a, "/admin/flags?scope=cluster", {method: "PUT", body: JSON.stringify({tools: {disable: ["list_versions"]}})});
    expect(response.status).toBe(200);
    const generation = (await response.json()).generation as number;

    expect(await blocked(a)).toBe(true); // applied at once where it was made
    await eventually("the other server applies it", async () => (await blocked(b)) || false);

    const view = await eventually("everyone reports the new generation", async () => {
      const body = await (await admin(b, "/admin/cluster")).json();
      return body.desiredGeneration === generation && body.converged === body.total ? body : false;
    });
    expect(view.total).toBe(2);
  });

  test("a server that starts later applies the state that is already there", async () => {
    const c = await start("it-c");
    await eventually("the late server applies the stored state", async () => (await blocked(c)) || false);
    expect((await (await admin(c, "/admin/status")).json()).applied.generation).toBeGreaterThan(0);
    await c.stop();
  }, 120_000);

  test("a command for everyone is carried out by every server; one that starts afterwards ignores it", async () => {
    const queued = await admin(a, "/admin/drain?scope=cluster", {method: "POST"});
    expect(queued.status).toBe(200);
    expect(await queued.json()).toMatchObject({queued: true, target: "all"});
    await eventually("both servers drained", async () => (await ready(a)) === 503 && (await ready(b)) === 503 || false);

    const late = await start("it-late");
    await new Promise((resolve) => setTimeout(resolve, 1_500)); // a few polls
    expect(await ready(late)).toBe(200); // the old drain command was not carried out by it

    await admin(a, "/admin/resume?scope=cluster", {method: "POST"});
    await eventually("both servers resumed", async () => (await ready(a)) === 200 && (await ready(b)) === 200 || false);
    await late.stop();
  }, 120_000);

  test("a command for one server is carried out by that server only", async () => {
    expect((await admin(a, "/admin/drain?scope=cluster&instance=it-b", {method: "POST"})).status).toBe(200);
    await eventually("it-b drained", async () => (await ready(b)) === 503 || false);
    expect(await ready(a)).toBe(200);
    await admin(a, "/admin/resume?scope=cluster&instance=it-b", {method: "POST"});
    await eventually("it-b resumed", async () => (await ready(b)) === 200 || false);
  });

  test("clearing the kill switch for the cluster lifts it everywhere", async () => {
    await admin(b, "/admin/flags?scope=cluster", {method: "PUT", body: JSON.stringify({tools: {enable: ["list_versions"]}})});
    await eventually("both servers allow the tool again", async () => (!(await blocked(a)) && !(await blocked(b))) || false);
  });

  test("a server whose Valkey cannot be reached keeps serving, refuses cluster changes and shows itself degraded", async () => {
    const lonely = await start("it-lonely", {VALKEY_ADDRESSES: "127.0.0.1:1"});
    expect(await ready(lonely)).toBe(200);
    expect((await callTool(lonely, "list_versions")).isError).toBeFalsy();

    const refused = await admin(lonely, "/admin/flags?scope=cluster", {method: "PUT", body: JSON.stringify({tools: {disable: ["list_versions"]}})});
    expect(refused.status).toBe(503);
    expect((await refused.json()).error).toBe("cluster_unavailable");

    const local = await admin(lonely, "/admin/flags", {method: "PUT", body: JSON.stringify({tools: {disable: ["list_versions"]}})});
    expect(local.status).toBe(200);
    expect(await blocked(lonely)).toBe(true);

    expect(await (await admin(lonely, "/admin/cluster")).json()).toMatchObject({scope: "instance", clusterAvailable: true, degraded: true});
    expect(await ready(lonely)).toBe(200);
    await lonely.stop();
  }, 120_000);
});
