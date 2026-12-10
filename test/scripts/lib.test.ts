import {spawnSync} from "node:child_process";
import {mkdtempSync, readdirSync, rmSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterAll, expect, test} from "vitest";

const tmp = mkdtempSync(path.join(os.tmpdir(), "petriflow-libtest-"));
afterAll(() => rmSync(tmp, {recursive: true, force: true}));
const lib = path.resolve("scripts/lib.mjs");
const loadDirs = () => readdirSync(os.tmpdir()).filter((name) => name.startsWith("petriflow-load-"));

test("startLocalServer removes its temp dir when the server exits early", () => {
  const fake = path.join(tmp, "dies.js");
  writeFileSync(fake, "process.exit(1)");
  const driver = path.join(tmp, "driver-early.mjs");
  writeFileSync(driver, `import {startLocalServer} from ${JSON.stringify(lib)};
try { await startLocalServer({serverPath: ${JSON.stringify(fake)}}); } catch (error) { console.log("rejected:" + error.message.slice(0, 20)); }`);
  const before = loadDirs();
  const outcome = spawnSync(process.execPath, [driver], {encoding: "utf8", timeout: 20_000});
  expect(outcome.stdout).toContain("rejected:server exited early");
  expect(loadDirs().filter((name) => !before.includes(name))).toEqual([]);
});

test("stop() leaves no pending timer: the process ends right after a clean stop", () => {
  const fake = path.join(tmp, "serves.js");
  // Answers /ready on INTERNAL_PORT and exits on SIGTERM.
  writeFileSync(fake, `require("node:http").createServer((_, res) => res.end("ok")).listen(Number(process.env.INTERNAL_PORT), "127.0.0.1");
process.on("SIGTERM", () => process.exit(0));`);
  const driver = path.join(tmp, "driver-stop.mjs");
  writeFileSync(driver, `import {startLocalServer} from ${JSON.stringify(lib)};
const server = await startLocalServer({serverPath: ${JSON.stringify(fake)}});
await server.stop();`);
  const started = Date.now();
  const outcome = spawnSync(process.execPath, [driver], {encoding: "utf8", timeout: 20_000});
  expect(outcome.status).toBe(0);
  expect(Date.now() - started).toBeLessThan(6000);
});
