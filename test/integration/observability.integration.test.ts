import {spawn, spawnSync, type ChildProcess} from "node:child_process";
import {mkdtempSync, rmSync} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {expect, test} from "vitest";

/** End-to-end logging checks against the built server (`PETRIFLOW_TEST_SERVER_PATH=dist/ts/index.js`). */
const serverPath = process.env.PETRIFLOW_TEST_SERVER_PATH;
const hasGroovy = spawnSync("groovy", ["--version"]).status === 0;
const MARKER = "E2E-S3CR3T-9b1c";

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const {port} = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

interface Running {
  baseUrl: string;
  lines(): Array<Record<string, any>>;
  raw(): string;
}

/** `/health` is enough unless the test needs the JVM; readiness waits for the Groovy warm-up, slow on a loaded machine. */
async function withServer(env: Record<string, string>, run: (server: Running) => Promise<void>, probe = "/health"): Promise<void> {
  const [port, internalPort] = [await freePort(), await freePort()];
  const dir = mkdtempSync(path.join(os.tmpdir(), "petriflow-obs-"));
  const child: ChildProcess = spawn(process.execPath, [path.resolve(serverPath!)], {
    env: {
      ...process.env, HOST: "127.0.0.1", PORT: String(port), INTERNAL_HOST: "127.0.0.1", INTERNAL_PORT: String(internalPort),
      PETRIFLOW_MODE: "LOCAL", GROOVY_POOL_SIZE: "1", LOG_LEVEL: "trace", SHUTDOWN_DELAY_MS: "0",
      PETRIFLOW_STORAGE_DIR: path.join(dir, "storage"), PETRIFLOW_CACHE_FILE: path.join(dir, "cache.json"),
      PACKAGE_BATCH_DIR: path.join(dir, "batches"), ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk) => { output += chunk.toString(); });
  child.stderr?.on("data", (chunk) => { output += chunk.toString(); });
  try {
    for (let attempt = 0; ; attempt++) {
      if (child.exitCode !== null) throw new Error(`server exited: ${output}`);
      if (attempt > 300) throw new Error(`server not ready: ${output}`);
      try {
        if ((await fetch(`http://127.0.0.1:${internalPort}${probe}`)).ok) break;
      } catch { /* still starting */ }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await run({
      baseUrl: `http://127.0.0.1:${port}`,
      raw: () => output,
      lines: () => output.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line)),
    });
  } finally {
    child.kill("SIGTERM");
    await Promise.race([
      new Promise<void>((resolve) => child.once("exit", () => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, 3000)),
    ]);
    child.kill("SIGKILL");
    rmSync(dir, {recursive: true, force: true});
  }
}

function rpc(baseUrl: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}, signal?: AbortSignal) {
  return fetch(`${baseUrl}/mcp`, {
    method: "POST", signal,
    headers: {accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-protocol-version": "2025-06-18", ...headers},
    body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "tools/call", params: {name, arguments: args}}),
  }).then((response) => response.text());
}

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test.skipIf(!serverPath)("startup logs config.effective and app.start with the service identity", async () => {
  await withServer({LOG_LEVEL: "info", DEPLOY_ENV: "e2e", VALKEY_PASSWORD: MARKER}, async (server) => {
    const lines = server.lines();
    expect(lines.find((line) => line.event === "config.effective")).toBeTruthy();
    const start = lines.find((line) => line.event === "app.start");
    expect(start).toMatchObject({"service.name": "petriflow-mcp", "deployment.environment": "e2e", level: "info"});
    expect(lines.find((line) => line.event === "snapshot.installed" || line.event === "snapshot.replaced")).toBeTruthy();
    expect(server.raw()).not.toContain(MARKER);
  });
}, 60_000);

test.skipIf(!serverPath)("a tool call produces one http.request and one mcp.call with the same request id", async () => {
  await withServer({LOG_LEVEL: "info"}, async (server) => {
    await rpc(server.baseUrl, "list_versions", {}, {"x-request-id": "e2e-req-1"});
    await settle(100);
    const lines = server.lines().filter((line) => line.reqId === "e2e-req-1");
    expect(lines.map((line) => line.event).sort()).toEqual(["http.request", "mcp.call"]);
    expect(lines.find((line) => line.event === "mcp.call")).toMatchObject({"mcp.tool": "list_versions", outcome: "ok"});
    expect(lines.find((line) => line.event === "http.request")).toMatchObject({route: "/mcp", status: 200, method: "POST"});
  });
}, 60_000);

test.skipIf(!serverPath || !hasGroovy)("validator calls log validation counts and never the code, headers or query", async () => {
  await withServer({LOG_LEVEL: "trace"}, async (server) => {
    const bad = await fetch(`${server.baseUrl}/mcp?token=${MARKER}`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-protocol-version": "2025-06-18",
        authorization: `Bearer ${MARKER}`, cookie: `sid=${MARKER}`, "x-api-key": MARKER,
      },
      body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "tools/call", params: {name: "validate_action", arguments: {definition: `${MARKER}.nope(`}}}),
    });
    expect(await bad.text()).toContain("valid");
    const form = new FormData();
    form.set("appId", "app");
    form.set("name", MARKER);
    form.set("version", "1.0.0");
    form.set("files", new Blob([`<document><id>app/p</id><action>${MARKER}</action></document>`]), `${MARKER}.xml`);
    await fetch(`${server.baseUrl}/applications/package?x=${MARKER}`, {method: "POST", body: form, headers: {cookie: MARKER}});
    await settle(200);

    const call = server.lines().find((line) => line.event === "mcp.call" && line["mcp.tool"] === "validate_action");
    expect(call).toMatchObject({outcome: "ok", valid: false, errors: expect.any(Number)});
    expect(call!.errors).toBeGreaterThan(0);
    expect(server.raw()).not.toContain(MARKER);
  }, "/ready");
}, 90_000);

test.skipIf(!serverPath || !hasGroovy)("a client that disconnects drops its queued Groovy work", async () => {
  await withServer({LOG_LEVEL: "info", GROOVY_POOL_SIZE: "1"}, async (server) => {
    await rpc(server.baseUrl, "validate_action", {definition: "int warm = 1"});
    const controller = new AbortController();
    const calls = Array.from({length: 40}, (_, i) =>
      rpc(server.baseUrl, "validate_action", {definition: `int v${i} = ${i}`}, {}, controller.signal).catch(() => "aborted"));
    await settle(100);
    controller.abort();
    await Promise.all(calls);
    const started = Date.now();
    await rpc(server.baseUrl, "validate_action", {definition: "int fresh = 1"});
    const waited = Date.now() - started;
    await settle(300);
    const outcomes = server.lines().filter((line) => line.event === "mcp.call").map((line) => line.outcome);
    // Most of the 40 never reached the compiler; the fresh call did not queue behind them.
    expect(outcomes.filter((outcome) => outcome === "aborted").length).toBeGreaterThanOrEqual(10);
    expect(waited).toBeLessThan(5000);
  }, "/ready");
}, 90_000);
