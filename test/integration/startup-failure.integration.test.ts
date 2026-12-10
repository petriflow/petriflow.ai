import {spawn, spawnSync} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterAll, expect, test} from "vitest";

const serverPath = process.env.PETRIFLOW_TEST_SERVER_PATH;
let tmpDir: string | undefined;
// Created on first use: a file whose tests are all skipped must not leave a directory behind (afterAll does not run for it).
const tmp = () => (tmpDir ??= mkdtempSync(path.join(os.tmpdir(), "petriflow-startfail-")));
afterAll(() => { if (tmpDir) rmSync(tmpDir, {recursive: true, force: true}); });

function start(env: Record<string, string>) {
  const outcome = spawnSync(process.execPath, [path.resolve(serverPath!)], {
    env: {...process.env, HOST: "127.0.0.1", PORT: "0", INTERNAL_PORT: "0", PACKAGE_BATCH_DIR: path.join(tmp(), "batches"), ...env},
    encoding: "utf8", timeout: 20_000,
  });
  return {code: outcome.status, stdout: outcome.stdout, stderr: outcome.stderr};
}

test.skipIf(!serverPath)("an invalid configuration prints only the aggregated message and exits 1", () => {
  const outcome = start({PORT: "abc", GROOVY_POOL_SIZE: "abc"});
  expect(outcome.code).toBe(1);
  const lines = outcome.stderr.trim().split("\n");
  expect(lines[0]).toBe("Invalid configuration:");
  expect(outcome.stderr).toContain("PORT must be an integer");
  expect(outcome.stderr).toContain("GROOVY_POOL_SIZE must be an integer");
  expect(outcome.stderr).not.toMatch(/^\s+at /m);
  expect(lines.length).toBe(3);
});

test.skipIf(!serverPath)("an unusable storage directory logs a structured app.start_failed line, not a stack, and exits 1", () => {
  const file = path.join(tmp(), "not-a-directory");
  writeFileSync(file, "x");
  const outcome = start({PETRIFLOW_STORAGE_DIR: path.join(file, "storage")});
  expect(outcome.code).toBe(1);
  const line = (outcome.stdout + outcome.stderr).split("\n").find((entry) => entry.includes("app.start_failed"));
  expect(line, outcome.stdout + outcome.stderr).toBeDefined();
  expect(JSON.parse(line!)).toMatchObject({event: "app.start_failed", code: expect.stringMatching(/^E/)});
  expect(outcome.stdout + outcome.stderr).not.toMatch(/^\s+at /m);
});

test.skipIf(!serverPath)("a relative PETRIFLOW_STORAGE_DIR works (resolved against the working directory)", async () => {
  const child = spawn(process.execPath, [path.resolve(serverPath!)], {
    cwd: tmp(),
    env: {...process.env, HOST: "127.0.0.1", PORT: "0", INTERNAL_PORT: "0", PACKAGE_BATCH_DIR: path.join(tmp(), "batches"),
      PETRIFLOW_STORAGE_DIR: "rel-storage", PETRIFLOW_MODE: "LOCAL", SHUTDOWN_DELAY_MS: "0", GROOVY_POOL_SIZE: "1"},
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  try {
    const deadline = Date.now() + 20_000;
    while (!output.includes('"app.start"') && child.exitCode === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    expect(output).not.toContain("Invalid release file path");
    expect(output).toContain('"app.start"');
  } finally {
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
    await exited;
  }
}, 40_000);
