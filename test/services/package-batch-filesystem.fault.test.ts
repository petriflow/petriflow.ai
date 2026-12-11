import {mkdtemp, readdir, rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, expect, test, vi} from "vitest";
import {FilesystemBatchStore} from "../../src/ts/services/packaging/package-batch-filesystem.service";
import type {PackageBatchLimits} from "../../src/ts/services/packaging/package-batch.service";
import {processFile} from "./package-batch-store.contract";

// A disk that fills up in the middle of a write: part of the file lands, then the call fails.
const disk = vi.hoisted(() => ({full: false}));
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    writeFile: async (file: string, data: string | Uint8Array, options?: unknown) => {
      if (disk.full && String(file).endsWith(".tmp") && String(file).includes(`${path.sep}processes${path.sep}`)) {
        await actual.writeFile(file, Buffer.from(data).subarray(0, 3), options as never);
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), {code: "ENOSPC", syscall: "write"});
      }
      return actual.writeFile(file, data, options as never);
    },
  };
});

const LIMITS: PackageBatchLimits = {
  maxProcesses: 10, maxPackageBytes: 10_000, maxBatches: 10, maxRetainedBytes: 1_000_000,
  idleTtlMs: 60_000, maxLifetimeMs: 1_000_000, maxBatchesPerClient: 0,
};

let sandbox: string;
beforeEach(async () => {
  sandbox = await mkdtemp(path.join(os.tmpdir(), "petriflow-fs-fault-"));
});
afterEach(async () => {
  disk.full = false;
  await rm(sandbox, {recursive: true, force: true});
});

test("a write that fails half way (ENOSPC) leaves no temp file and the retry works", async () => {
  const root = path.join(sandbox, "batches");
  const store = new FilesystemBatchStore(root, LIMITS);
  const {id} = await store.create({metadata: {appId: "app", name: "App", version: "1"}});

  disk.full = true;
  for (let i = 0; i < 3; i++) {
    await expect(store.addProcesses(id, [processFile("a.xml", "a")])).rejects.toMatchObject({statusCode: 503});
  }
  expect(await readdir(path.join(root, id, "processes"))).toEqual([]);

  disk.full = false;
  await expect(store.addProcesses(id, [processFile("a.xml", "a")])).resolves.toMatchObject({processCount: 1});
  expect(await readdir(path.join(root, id, "processes"))).toEqual(["a.xml"]);
  await store.close();
});
