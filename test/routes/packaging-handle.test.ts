import Fastify from "fastify";
import {expect, test} from "vitest";
import {registerApplicationPackageRoutes} from "../../src/ts/routes/application-package.route";
import {getPackagingHandle} from "../../src/ts/services/packaging/packaging-handle.service";
import {MemoryBatchStore} from "../../src/ts/services/packaging/package-batch.service";

const LIMITS = {
  maxProcesses: 100, maxPackageBytes: 50 * 1024 * 1024, maxBatches: 10, maxRetainedBytes: 200 * 1024 * 1024,
  idleTtlMs: 30 * 60_000, maxLifetimeMs: 2 * 60 * 60_000, maxBatchesPerClient: 0,
};

test("registering the packaging routes publishes a handle to the same batch store", async () => {
  const app = Fastify({logger: false});
  const store = new MemoryBatchStore(LIMITS);
  registerApplicationPackageRoutes(app, store, {sweepIntervalMs: 0, batchStore: "memory"});
  await app.ready();

  const handle = getPackagingHandle();
  expect(handle).toBeDefined();
  expect(await handle!.getStore()).toBe(store);
  await app.close();
});

test("peekStore returns the store only once it exists, and never creates one", async () => {
  const app = Fastify({logger: false});
  // No store is passed in, so it would have to be built from the configuration on first use.
  registerApplicationPackageRoutes(app, undefined, {sweepIntervalMs: 0, batchStore: "memory"});
  await app.ready();

  const handle = getPackagingHandle()!;
  expect(await handle.peekStore()).toBeUndefined();
  const created = await handle.getStore();
  expect(await handle.peekStore()).toBe(created);
  await app.close();
});
