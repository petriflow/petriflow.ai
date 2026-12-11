import {mkdtemp, rm} from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {expect, test} from "vitest";
import {loadConfig} from "../../src/ts/services/core/config.service";
import {createBatchStore} from "../../src/ts/services/packaging/package-batch-factory";
import {FilesystemBatchStore} from "../../src/ts/services/packaging/package-batch-filesystem.service";
import {MemoryBatchStore} from "../../src/ts/services/packaging/package-batch.service";

test("auto without Valkey is the filesystem store, never memory", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "petriflow-factory-"));
  try {
    const store = await createBatchStore(loadConfig({PACKAGE_BATCH_DIR: dir}));
    expect(store).toBeInstanceOf(FilesystemBatchStore);
    await store.close();
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test("memory is chosen only explicitly", async () => {
  expect(await createBatchStore(loadConfig({PACKAGE_BATCH_STORE: "memory"}))).toBeInstanceOf(MemoryBatchStore);
});

test("valkey is chosen when addresses are configured; an unreachable server is a 503 PackageError, not a crash", async () => {
  // A port that was free a moment ago: nothing listens there.
  const probe = net.createServer();
  await new Promise<void>(resolve => probe.listen(0, "127.0.0.1", resolve));
  const {port} = probe.address() as net.AddressInfo;
  await new Promise(resolve => probe.close(resolve));

  const config = loadConfig({VALKEY_ADDRESSES: `127.0.0.1:${port}`, VALKEY_REQUEST_TIMEOUT_MS: "200"});
  expect(config.packaging.batchStore).toBe("valkey");
  await expect(createBatchStore(config)).rejects.toMatchObject({name: "PackageError", statusCode: 503});
});

test("the limits come from the packaging config", async () => {
  const store = await createBatchStore(loadConfig({
    PACKAGE_BATCH_STORE: "memory", PACKAGE_MAX_BATCHES: "1", PACKAGE_MAX_BATCHES_PER_CLIENT: "0",
  }));
  await store.create({metadata: {appId: "app", name: "A", version: "1"}});
  await expect(store.create({metadata: {appId: "app", name: "A", version: "1"}})).rejects.toMatchObject({statusCode: 503});
});
