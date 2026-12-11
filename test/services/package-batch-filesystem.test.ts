import {chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, expect, test, vi} from "vitest";
import {createLogger, getLogger, setLogger} from "../../src/ts/services/core/logger.service";
import {LogCapture} from "../logging/capture";
import {PackageError} from "../../src/ts/services/packaging/app-packaging.service";
import {FilesystemBatchStore} from "../../src/ts/services/packaging/package-batch-filesystem.service";
import type {PackageBatchLimits} from "../../src/ts/services/packaging/package-batch.service";
import {describePackageBatchStoreContract, processFile} from "./package-batch-store.contract";

let root: string;
let sandbox: string;

beforeEach(async () => {
  sandbox = await mkdtemp(path.join(os.tmpdir(), "petriflow-fs-store-"));
  root = path.join(sandbox, "batches");
});

afterEach(async () => {
  await rm(sandbox, {recursive: true, force: true});
});

const LIMITS: PackageBatchLimits = {
  maxProcesses: 10,
  maxPackageBytes: 10_000,
  maxBatches: 10,
  maxRetainedBytes: 1_000_000,
  idleTtlMs: 1_000,
  maxLifetimeMs: 1_000_000,
  maxBatchesPerClient: 0,
};
const META = {appId: "app", name: "App", version: "1"};

function open(overrides: Partial<PackageBatchLimits> = {}, now = () => 1_000) {
  let sequence = 0;
  return new FilesystemBatchStore(root, {...LIMITS, ...overrides}, {
    now,
    createId: () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`,
  });
}

// The contract runs in a directory of its own per test, because the store may keep state on disk.
describePackageBatchStoreContract("filesystem", async ({limits, now, createId}) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "petriflow-fs-contract-"));
  return {
    store: new FilesystemBatchStore(path.join(dir, "batches"), limits, {now, createId}),
    cleanup: () => rm(dir, {recursive: true, force: true}),
  };
});

test("lays a batch out as <dir>/<id>/meta.json and processes/<processId>.xml", async () => {
  const store = open();
  const {id} = await store.create({metadata: META, clientKey: "1.2.3.4"});
  await store.addProcesses(id, [processFile("a.xml", "a")]);

  expect((await readdir(path.join(root, id))).sort()).toEqual(["meta.json", "processes"]);
  expect(await readdir(path.join(root, id, "processes"))).toEqual(["a.xml"]);
  const meta = JSON.parse(await readFile(path.join(root, id, "meta.json"), "utf8"));
  expect(meta).toMatchObject({appId: "app", createdAt: 1_000, clientKey: "1.2.3.4", metadata: META});
  expect((await stat(root)).mode & 0o777).toBe(0o700);
  await store.close();
});

test("leaves no temp files behind after adds and failed adds", async () => {
  const store = open();
  const {id} = await store.create({metadata: META});
  await store.addProcesses(id, [processFile("a.xml", "a")]);
  await expect(store.addProcesses(id, [processFile("b.xml", "a")])).rejects.toMatchObject({statusCode: 409});
  await expect(store.addProcesses(id, [processFile("c.xml", "new"), processFile("d.xml", "a")]))
    .rejects.toMatchObject({statusCode: 409});

  expect(await readdir(path.join(root, id, "processes"))).toEqual(["a.xml"]);
  await store.close();
});

test("hostile batch ids never touch the filesystem outside the batch directory", async () => {
  const store = open();
  await store.create({metadata: META});
  const outside = path.join(sandbox, "x");
  await mkdir(outside);
  await writeFile(path.join(outside, "meta.json"), "{}");
  await writeFile(path.join(sandbox, "meta.json"), "{}");
  const before = (await readdir(sandbox, {recursive: true})).sort();

  for (const id of ["../x", "..%2fx", "../../x", "", "x".repeat(5_000), "\0", "../x\0"]) {
    await store.get(id);
    await store.touch(id);
    await store.refresh(id);
    await store.read(id);
    await store.delete(id);
    await store.addProcesses(id, [processFile("a.xml", "a")]).catch(() => undefined);
  }

  expect((await readdir(sandbox, {recursive: true})).sort()).toEqual(before);
  expect(await readFile(path.join(outside, "meta.json"), "utf8")).toBe("{}");
  await store.close();
});

test("a process cannot be written outside processes/ through a crafted id", async () => {
  const store = open();
  const {id} = await store.create({metadata: META});
  const doc = (processId: string) => ({name: "x.xml", id: processId, content: Buffer.from("<document/>")});

  for (const hostile of ["app/../../meta", "app/..", "app/.", "app/a/../b"]) {
    await expect(store.addProcesses(id, [doc(hostile)])).rejects.toBeInstanceOf(PackageError);
  }
  expect(await readdir(path.join(root, id))).toEqual(["meta.json", "processes"]);
  await store.close();
});

test("adopts valid batches after a restart and removes expired ones", async () => {
  let now = 1_000;
  const first = open({idleTtlMs: 100}, () => now);
  const keep = await first.create({metadata: META});
  await first.addProcesses(keep.id, [processFile("a.xml", "a")]);
  const stale = await first.create({metadata: META});
  now += 60;
  await first.touch(keep.id);
  now += 60; // stale: 120 idle, keep: 60 idle
  await first.close();

  const second = open({idleTtlMs: 100}, () => now);
  expect((await second.get(keep.id))?.processCount).toBe(1);
  expect(await second.get(stale.id)).toBeUndefined();
  await second.stats();
  expect(await readdir(root)).toEqual([keep.id]);
  await second.close();
});

test("the restart sweep and normal sweeps ignore foreign files and directories", async () => {
  await mkdir(root, {recursive: true});
  await writeFile(path.join(root, "README"), "keep me");
  await mkdir(path.join(root, "not-a-batch"));
  const store = open();
  await store.sweep();

  expect((await readdir(root)).sort()).toEqual(["README", "not-a-batch"]);
  await store.close();
});

test("removes batch directories whose creation never finished", async () => {
  await mkdir(path.join(root, "00000000-0000-4000-8000-0000000000aa"), {recursive: true});
  const old = new Date(Date.now() - 3_600_000);
  await utimes(path.join(root, "00000000-0000-4000-8000-0000000000aa"), old, old);
  await mkdir(path.join(root, "00000000-0000-4000-8000-0000000000bb"));

  const store = open();
  await store.sweep();

  // the old orphan goes; the fresh one may still be a create in flight on another instance
  expect(await readdir(root)).toEqual(["00000000-0000-4000-8000-0000000000bb"]);
  await store.close();
});

test("ignores a batch whose meta.json is damaged", async () => {
  const store = open();
  const {id} = await store.create({metadata: META});
  await writeFile(path.join(root, id, "meta.json"), "{not json");

  expect(await store.get(id)).toBeUndefined();
  expect((await store.stats()).openBatches).toBe(0);
  await store.close();
});

test("rolls back an upload that a concurrent writer pushed over the limit", async () => {
  const store = open({maxProcesses: 2});
  const {id} = await store.create({metadata: META});
  await store.addProcesses(id, [processFile("a.xml", "a")]);

  // Another instance adds a file between our check and our post-write verification.
  const dir = path.join(root, id, "processes");
  const interloper = vi.spyOn(store as unknown as {afterWrite: () => Promise<void>}, "afterWrite").mockImplementation(async () => {
    await writeFile(path.join(dir, "intruder.xml"), "<document/>");
  });

  await expect(store.addProcesses(id, [processFile("b.xml", "b")])).rejects.toMatchObject({statusCode: 413});
  interloper.mockRestore();
  expect((await readdir(dir)).sort()).toEqual(["a.xml", "intruder.xml"]);
  await store.close();
});

test("answers 503 with Retry-After instead of crashing when the disk fails", async () => {
  const blocker = path.join(sandbox, "blocker");
  await writeFile(blocker, "a file where the batch directory should be");
  const store = new FilesystemBatchStore(path.join(blocker, "batches"), LIMITS);

  const error = await store.create({metadata: META}).catch((e: unknown) => e) as PackageError;
  expect(error).toBeInstanceOf(PackageError);
  expect(error.statusCode).toBe(503);
  expect(error.retryAfterSeconds).toBeGreaterThan(0);
  expect(error.message).not.toContain(sandbox);

  await expect(store.get("00000000-0000-4000-8000-000000000001")).rejects.toMatchObject({statusCode: 503});
  await store.close();
});

test("a batch whose processes/ vanished between the scan steps does not fail create, stats or sweep", async () => {
  const store = open();
  const {id} = await store.create({metadata: META});
  // This is the state the scan sees when another request deletes the batch between readdir and the size count.
  await rm(path.join(root, id, "processes"), {recursive: true});

  await expect(store.create({metadata: META})).resolves.toMatchObject({appId: "app"});
  await expect(store.stats()).resolves.toMatchObject({openBatches: 2});
  await expect(store.sweep()).resolves.toBe(0);
  await store.close();
});

test("create and stats recreate a batch root that vanished while the process ran", async () => {
  const store = open();
  await store.create({metadata: META});
  await rm(root, {recursive: true});

  await expect(store.stats()).resolves.toEqual({openBatches: 0, retainedBytes: 0});
  await expect(store.create({metadata: META})).resolves.toMatchObject({appId: "app"});
  await store.close();
});

test("concurrent create/delete/add on several stores never answers 404 to a create", async () => {
  const stores = [0, 1, 2].map(() => new FilesystemBatchStore(root, {...LIMITS, maxBatches: 1000, maxBatchesPerClient: 0}));
  const failures: unknown[] = [];
  await Promise.all(Array.from({length: 8}, async (_, worker) => {
    const store = stores[worker % stores.length];
    for (let i = 0; i < 40; i++) {
      try {
        const {id} = await store.create({metadata: META, clientKey: `c${worker}`});
        await store.addProcesses(id, [processFile("a.xml", "a")]).catch(() => undefined);
        await stores[(worker + 1) % stores.length].delete(id);
      } catch (error) {
        failures.push(error);
      }
    }
  }));
  expect(failures).toEqual([]);
  await Promise.all(stores.map(store => store.close()));
});

test.skipIf(process.getuid?.() === 0)("an unwritable batch directory is a 503 with the errno logged, never a 404", async () => {
  await mkdir(root, {mode: 0o700});
  await chmod(root, 0o500);
  const store = open();
  const events: Array<Record<string, unknown>> = [];
  const error = vi.spyOn(getLogger(), "error").mockImplementation(((event: Record<string, unknown>) => { events.push(event); }) as never);
  try {
    await expect(store.create({metadata: META})).rejects.toMatchObject({statusCode: 503, retryAfterSeconds: expect.any(Number)});
    expect(events.some(event => event.event === "batch.store_error" && event.code === "EACCES")).toBe(true);
  } finally {
    error.mockRestore();
    await chmod(root, 0o700);
  }
  await store.close();
});

test("streams a large process from disk in chunks of at most 2 MiB", async () => {
  const store = open({maxPackageBytes: 20_000_000, maxRetainedBytes: 20_000_000});
  const {id} = await store.create({metadata: META});
  const body = Buffer.from(`<document><id>app/big</id>${"<a>x</a>".repeat(900_000)}</document>`);
  await store.addProcesses(id, [{name: "big.xml", id: "app/big", content: body}]);

  const sizes: number[] = [];
  const parts: Buffer[] = [];
  for await (const chunk of (await store.read(id))!.processes[0].chunks()) {
    sizes.push(chunk.length);
    parts.push(Buffer.from(chunk));
  }
  expect(Buffer.concat(parts).equals(body)).toBe(true);
  expect(Math.max(...sizes)).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(sizes.length).toBeGreaterThan(1);
  await store.close();
});

test("keeps the process id of an upload whose basename differs from the id", async () => {
  const store = open();
  const {id} = await store.create({metadata: META});
  await store.addProcesses(id, [processFile("whatever.xml", "app/real")]);

  expect(await readdir(path.join(root, id, "processes"))).toEqual(["real.xml"]);
  expect((await store.read(id))!.processes.map(process => process.id)).toEqual(["app/real"]);
  await store.close();
});

test("two stores on one directory see the same batches and duplicates are detected across them", async () => {
  const a = open();
  const b = open();
  const {id} = await a.create({metadata: META});

  const results = await Promise.allSettled([
    a.addProcesses(id, [processFile("a.xml", "same")]),
    b.addProcesses(id, [processFile("b.xml", "same")]),
  ]);
  expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
  expect((await b.get(id))?.processCount).toBe(1);
  await a.close();
  await b.close();
});

/** Runs `work` with every log level captured, restoring the process logger afterwards. */
async function captureLogs(work: () => Promise<void>): Promise<LogCapture> {
  const out = new LogCapture();
  const previous = getLogger();
  setLogger(createLogger({destination: out, level: "trace"}));
  try {
    await work();
  } finally {
    setLogger(previous);
  }
  return out;
}

test.skipIf(process.getuid?.() === 0)("a disk error on an existing batch never writes the batch id to any log line", async () => {
  const store = open();
  const {id} = await store.create({metadata: META});
  await store.addProcesses(id, [processFile("a.xml", "a")]);
  await chmod(path.join(root, id), 0o000);

  const out = await captureLogs(async () => {
    try {
      await expect(store.read(id)).rejects.toMatchObject({statusCode: 503});
      await expect(store.touch(id)).rejects.toMatchObject({statusCode: 503});
      await expect(store.delete(id)).rejects.toMatchObject({statusCode: 503});
      await expect(store.addProcesses(id, [processFile("b.xml", "b")])).rejects.toMatchObject({statusCode: 503});
    } finally {
      await chmod(path.join(root, id), 0o700);
    }
  });

  expect(out.events("batch.store_error").length).toBeGreaterThan(0);
  expect(out.events("batch.store_error")[0]).toMatchObject({code: "EACCES", syscall: expect.any(String)});
  expect(out.raw.join("\n")).not.toContain(id);
  expect(out.raw.join("\n")).not.toContain(root);
  await store.close();
});

test.skipIf(process.getuid?.() === 0)("a failure while streaming a process file does not log the batch id either", async () => {
  const store = open();
  const {id} = await store.create({metadata: META});
  await store.addProcesses(id, [processFile("a.xml", "a")]);
  const content = (await store.read(id))!;
  await chmod(path.join(root, id, "processes", "a.xml"), 0o000);

  const out = await captureLogs(async () => {
    try {
      await expect((async () => { for await (const chunk of content.processes[0].chunks()) void chunk; })())
        .rejects.toMatchObject({statusCode: 503});
    } finally {
      await chmod(path.join(root, id, "processes", "a.xml"), 0o600);
    }
  });

  expect(out.events("batch.store_error")[0]).toMatchObject({code: "EACCES"});
  expect(out.raw.join("\n")).not.toContain(id);
  await store.close();
});

test("a failing store logs when it starts failing and when it recovers, not on every call", async () => {
  const blocker = path.join(sandbox, "blocker");
  await writeFile(blocker, "a file where the batch directory should be");
  const store = new FilesystemBatchStore(path.join(blocker, "batches"), LIMITS);

  const out = await captureLogs(async () => {
    for (let i = 0; i < 5; i++) {
      await expect(store.stats()).rejects.toMatchObject({statusCode: 503});
    }
    await rm(blocker);
    await expect(store.stats()).resolves.toMatchObject({openBatches: 0});
    await expect(store.stats()).resolves.toMatchObject({openBatches: 0});
  });

  expect(out.events("batch.store_error")).toHaveLength(1);
  expect(out.events("batch.store_recovered")).toHaveLength(1);
  await store.close();
});
