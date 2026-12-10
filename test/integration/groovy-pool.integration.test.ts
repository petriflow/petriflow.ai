import {spawn, spawnSync, type ChildProcess} from "node:child_process";
import {mkdtempSync, rmSync} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {afterAll, expect, test} from "vitest";

// The vitest default is GROOVY_POOL_SIZE=1 (one JVM per test server); production defaults to 2. This is the one
// end-to-end test with two real JVMs behind the real server.

const serverPath = process.env.PETRIFLOW_TEST_SERVER_PATH;
const hasGroovy = spawnSync("groovy", ["--version"]).status === 0;
let rootDir: string | undefined;
// Created on first use: a file whose tests are all skipped must not leave a directory behind (afterAll does not run for it).
const root = () => (rootDir ??= mkdtempSync(path.join(os.tmpdir(), "petriflow-pool-")));
afterAll(() => { if (rootDir) rmSync(rootDir, {recursive: true, force: true}); });

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const {port} = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const children = (pid: number) => spawnSync("pgrep", ["-P", String(pid)]).stdout.toString().split("\n").filter(Boolean).map(Number);
const descendants = (pid: number): number[] => children(pid).flatMap((child) => [child, ...descendants(child)]);

async function validate(url: string, definition: string) {
  const response = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: {accept: "application/json, text/event-stream", "content-type": "application/json"},
    body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "tools/call", params: {name: "validate_action", arguments: {definition}}}),
  });
  const text = await response.text();
  const data = text.startsWith("event:") || text.includes("\ndata:") ? text.split("\n").find((line) => line.startsWith("data:"))!.slice(5) : text;
  return {status: response.status, body: JSON.parse(data)};
}

test.skipIf(!serverPath || !hasGroovy)("two real Groovy daemons behind the server: ready, parallel calls answered, queue gauge back to 0", async () => {
  const [port, internalPort] = [await freePort(), await freePort()];
  const child: ChildProcess = spawn(process.execPath, [path.resolve(serverPath!)], {
    env: {
      ...process.env, HOST: "127.0.0.1", PORT: String(port), INTERNAL_HOST: "127.0.0.1", INTERNAL_PORT: String(internalPort),
      PETRIFLOW_MODE: "LOCAL", LOG_LEVEL: "silent", SHUTDOWN_DELAY_MS: "0",
      GROOVY_POOL_SIZE: "2", OTEL_METRICS_EXPORTER: "prometheus",
      PACKAGE_BATCH_DIR: path.join(root(), "batches"), PETRIFLOW_STORAGE_DIR: path.join(root(), "storage"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk) => { output += chunk; });
  child.stderr?.on("data", (chunk) => { output += chunk; });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  try {
    for (let attempt = 0; ; attempt++) {
      if (child.exitCode !== null || attempt > 600) throw new Error(`server not ready: ${output}`);
      try { if ((await fetch(`http://127.0.0.1:${internalPort}/ready`)).status === 200) break; } catch { /* starting */ }
      await sleep(100);
    }
    // Both daemons were started by the warm-up path (JVMs are children of the groovy launcher, so count java processes).
    const javas = descendants(child.pid!).filter((pid) => /java/.test(spawnSync("ps", ["-o", "comm=", "-p", String(pid)]).stdout.toString()));
    expect(javas.length).toBeGreaterThanOrEqual(2);

    const calls = await Promise.all(Array.from({length: 6}, (_, i) => validate(`http://127.0.0.1:${port}`, `def a${i} = ${i}`)));
    for (const call of calls) {
      expect(call.status).toBe(200);
      expect(call.body.result.structuredContent.valid).toBe(true);
    }

    const metrics = await (await fetch(`http://127.0.0.1:${internalPort}/metrics`)).text();
    expect(metrics).toMatch(/^groovy_queue_length\S* 0$/m);
    expect(metrics).toMatch(/^groovy_jobs_inflight\S* 0$/m);
    expect((await fetch(`http://127.0.0.1:${internalPort}/ready`)).status).toBe(200);
  } finally {
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
    await exited;
  }
}, 90_000);
