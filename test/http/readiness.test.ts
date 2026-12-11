import {chmod, mkdir, mkdtemp, readdir, rm, writeFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {afterEach, expect, test, vi} from "vitest";
import {batchDirCheck, Readiness} from "../../src/ts/http/readiness.service";

function ready(groovy = {ready: true}) {
  const readiness = new Readiness(() => groovy);
  readiness.markStarted();
  readiness.markGroovyWarm();
  return readiness;
}

test("is ready only when started, warmed up, accepting and Groovy is healthy", async () => {
  expect(await ready().check()).toEqual({ready: true, failing: [], checks: {started: true, groovy: true, accepting: true}});
});

test("reports each failing check by name", async () => {
  expect((await new Readiness(() => ({ready: true})).check()).failing).toEqual(["started", "groovy"]);
  expect((await ready({ready: false}).check()).failing).toEqual(["groovy"]);
  const draining = ready();
  draining.startDraining();
  expect(await draining.check()).toMatchObject({ready: false, failing: ["accepting"]});
});

test("an operator drain takes the instance out of rotation and resume puts it back", async () => {
  const readiness = ready();
  readiness.setAdminDrain(true);
  expect(readiness.adminDraining()).toBe(true);
  expect(readiness.shuttingDown()).toBe(false);
  expect(await readiness.check()).toMatchObject({ready: false, failing: ["accepting"]});

  readiness.setAdminDrain(false);
  expect(readiness.adminDraining()).toBe(false);
  expect((await readiness.check()).ready).toBe(true);
});

test("resuming never cancels a shutdown drain", async () => {
  const readiness = ready();
  readiness.startDraining();
  readiness.setAdminDrain(true);
  readiness.setAdminDrain(false);
  expect(readiness.shuttingDown()).toBe(true);
  expect(await readiness.check()).toMatchObject({ready: false, failing: ["accepting"]});
});

test("a Groovy health that turns bad later flips readiness", async () => {
  const groovy = {ready: true};
  const readiness = ready(groovy);
  groovy.ready = false;
  expect((await readiness.check()).ready).toBe(false);
});

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(async dir => {
    await chmod(path.join(dir, "batches"), 0o700).catch(() => undefined);
    await rm(dir, {recursive: true, force: true});
  }));
  vi.restoreAllMocks();
});
async function sandbox() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "petriflow-ready-"));
  dirs.push(dir);
  return dir;
}

test("the batches check creates the directory, writes and removes a probe file, and leaves nothing behind", async () => {
  const dir = path.join(await sandbox(), "batches", "nested");
  const readiness = ready();
  readiness.addCheck("batches", batchDirCheck(dir, {log: {error: vi.fn(), info: vi.fn()}}));

  expect(await readiness.check()).toEqual({ready: true, failing: [], checks: {started: true, groovy: true, accepting: true, batches: true}});
  expect(await readdir(dir)).toEqual([]);
});

test.skipIf(process.getuid?.() === 0)("a read-only directory fails readiness with failing:[batches] and logs batch.dir_unwritable once per state change", async () => {
  const dir = await sandbox();
  const batches = path.join(dir, "batches");
  await mkdir(batches);
  await chmod(batches, 0o500);
  let now = 0;
  const log = {error: vi.fn(), info: vi.fn()};
  const readiness = ready();
  readiness.addCheck("batches", batchDirCheck(batches, {log, now: () => now}));

  expect(await readiness.check()).toMatchObject({ready: false, failing: ["batches"]});
  now = 11_000;
  expect((await readiness.check()).failing).toEqual(["batches"]);
  expect(log.error).toHaveBeenCalledTimes(1);
  expect(log.error.mock.calls[0][0]).toMatchObject({event: "batch.dir_unwritable", code: "EACCES"});

  await chmod(batches, 0o700);
  now = 22_000;
  expect((await readiness.check()).ready).toBe(true);
  expect(log.info).toHaveBeenCalledWith(expect.objectContaining({event: "batch.dir_writable"}), expect.any(String));
});

test("a directory that cannot be created (a file is in the way) fails the check", async () => {
  const dir = await sandbox();
  await writeFile(path.join(dir, "blocker"), "x");
  const log = {error: vi.fn(), info: vi.fn()};
  const readiness = ready();
  readiness.addCheck("batches", batchDirCheck(path.join(dir, "blocker", "batches"), {log}));
  expect((await readiness.check()).failing).toEqual(["batches"]);
  expect(log.error.mock.calls[0][0]).toMatchObject({event: "batch.dir_unwritable", code: expect.stringMatching(/ENOTDIR|EEXIST/)});
});

test("the probe result is cached for 10 seconds and concurrent checks share one probe", async () => {
  const dir = path.join(await sandbox(), "batches");
  let now = 0;
  const readiness = ready();
  readiness.addCheck("batches", batchDirCheck(dir, {log: {error: vi.fn(), info: vi.fn()}, now: () => now}));
  expect((await readiness.check()).ready).toBe(true);

  await rm(dir, {recursive: true});
  await writeFile(dir, "now a file");
  now = 9_999;
  expect((await readiness.check()).ready).toBe(true); // still cached
  now = 10_001;
  expect((await readiness.check()).failing).toEqual(["batches"]);

  now = 30_000;
  await rm(dir);
  await mkdir(dir);
  const results = await Promise.all([readiness.check(), readiness.check(), readiness.check()]);
  expect(results.every(result => result.ready)).toBe(true);
});
