import {spawnSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import net from "node:net";
import path from "node:path";
import {afterAll, afterEach, describe, expect, test} from "vitest";
import {PackageError} from "../../src/ts/services/packaging/app-packaging.service";
import type {Config} from "../../src/ts/services/core/config.service";
import {generateAppManifest} from "../../src/ts/services/packaging/app-manifest.service";
import {batchKeys, createValkeyBatchStore, manifestOverhead, ValkeyBatchStore} from "../../src/ts/services/packaging/package-batch-valkey.service";
import {SCRIPTS} from "../../src/ts/services/packaging/package-batch-valkey-scripts";
import {createLogger, getLogger, setLogger} from "../../src/ts/services/core/logger.service";
import {LogCapture} from "../logging/capture";
import {projectedPackageBytes, type PackageBatchLimits, type PackageBatchStore} from "../../src/ts/services/packaging/package-batch.service";
import {describePackageBatchStoreContract, processFile} from "./package-batch-store.contract";

const addresses = process.env.VALKEY_ADDRESSES;
const hasValkey = Boolean(addresses);
const serverPath = process.env.PETRIFLOW_TEST_SERVER_PATH;

const usedPrefixes: string[] = [];

function valkeyConfig(overrides: Partial<Config["valkey"]> = {}): Config["valkey"] {
  const [host, port] = (addresses ?? "127.0.0.1:1").split(",")[0].split(":");
  const keyPrefix = `test-${randomUUID()}`;
  usedPrefixes.push(keyPrefix);
  return {
    addresses: [{host, port: Number(port)}],
    mode: "standalone",
    tls: false,
    keyPrefix,
    requestTimeoutMs: 500,
    ...overrides,
  } as Config["valkey"];
}

const LIMITS: PackageBatchLimits = {
  maxProcesses: 10,
  maxPackageBytes: 10_000,
  maxBatches: 10,
  maxRetainedBytes: 1_000_000_000,
  idleTtlMs: 5_000,
  maxLifetimeMs: 1_000_000_000,
  maxBatchesPerClient: 0,
};
const META = {appId: "app", name: "App", version: "1"};

const opened: PackageBatchStore[] = [];
async function open(overrides: Partial<PackageBatchLimits> = {}, config = valkeyConfig()) {
  const store = await createValkeyBatchStore(config, {...LIMITS, ...overrides});
  opened.push(store);
  return {store, config};
}
afterEach(async () => {
  while (opened.length) await opened.pop()!.close();
});

// Every test uses a prefix of its own; remove what they left behind (keys also carry a safety-net TTL).
afterAll(async () => {
  if (!hasValkey) return;
  const {GlideClient} = await import("@valkey/valkey-glide");
  const [host, port] = addresses!.split(",")[0].split(":");
  const client = await GlideClient.createClient({addresses: [{host, port: Number(port)}]});
  try {
    for (const prefix of usedPrefixes) {
      const keys = (await client.customCommand(["KEYS", `${prefix}:*`])) as string[];
      if (keys.length) await client.del(keys);
    }
  } finally {
    client.close();
  }
});

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function packageErrorOf(run: () => Promise<unknown>): Promise<PackageError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(PackageError);
    return error as PackageError;
  }
  throw new Error("Expected a PackageError");
}

describe.skipIf(!hasValkey)("valkey store", () => {
  describePackageBatchStoreContract("valkey", async ({limits}) => {
    const config = valkeyConfig();
    return {store: await createValkeyBatchStore(config, limits)};
  }, {fakeClock: false});

  test("two stores (two clients) racing: one winner for the same process id", async () => {
    const config = valkeyConfig();
    const a = (await open({}, config)).store;
    const b = (await open({}, config)).store;
    const {id} = await a.create({metadata: META});

    const results = await Promise.allSettled(
      Array.from({length: 20}, (_, i) => (i % 2 ? a : b).addProcesses(id, [processFile(`f${i}.xml`, "same")])),
    );
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    for (const result of results) {
      if (result.status === "rejected") expect((result.reason as PackageError).statusCode).toBe(409);
    }
  });

  test("limits are never exceeded under 20 parallel adds from two stores", async () => {
    const config = valkeyConfig();
    const a = (await open({maxProcesses: 5}, config)).store;
    const b = (await open({maxProcesses: 5}, config)).store;
    const {id} = await a.create({metadata: META});

    const results = await Promise.allSettled(
      Array.from({length: 20}, (_, i) => (i % 2 ? a : b).addProcesses(id, [processFile(`p${i}.xml`, `p${i}`)])),
    );
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(5);
    expect((await b.get(id))!.processCount).toBe(5);
  });

  test("the per-client quota and the open-batch limit are global across instances", async () => {
    const config = valkeyConfig();
    const a = (await open({maxBatchesPerClient: 2, maxBatches: 3}, config)).store;
    const b = (await open({maxBatchesPerClient: 2, maxBatches: 3}, config)).store;

    await a.create({metadata: META, clientKey: "1.1.1.1"});
    await b.create({metadata: META, clientKey: "1.1.1.1"});
    expect((await packageErrorOf(() => a.create({metadata: META, clientKey: "1.1.1.1"}))).statusCode).toBe(429);
    await b.create({metadata: META, clientKey: "2.2.2.2"});
    expect((await packageErrorOf(() => a.create({metadata: META, clientKey: "3.3.3.3"}))).statusCode).toBe(503);
  });

  test("a batch created on one store is read and completed on another", async () => {
    const config = valkeyConfig();
    const a = (await open({}, config)).store;
    const b = (await open({}, config)).store;
    const {id} = await a.create({metadata: META, validationEnabled: true});
    await b.addProcesses(id, [processFile("x.xml", "x")]);

    const content = (await a.read(id))!;
    expect(content.metadata).toEqual(META);
    expect(content.processes.map(process => process.id)).toEqual(["app/x"]);
    expect(await b.delete(id)).toBe(true);
    expect(await a.get(id)).toBeUndefined();
  });

  test("all keys of a batch carry the hash tag and the prefix", async () => {
    const config = valkeyConfig();
    const keys = batchKeys(config.keyPrefix, "00000000-0000-4000-8000-000000000001");
    for (const key of Object.values(keys)) {
      expect(key.startsWith(`${config.keyPrefix}:{petriflow}:`), key).toBe(true);
    }
  });

  test("idle TTL expires a batch on the server clock, and the sweep removes it", async () => {
    const {store} = await open({idleTtlMs: 300});
    const {id} = await store.create({metadata: META});
    const other = await store.create({metadata: META});
    expect(await store.get(id)).toBeDefined();

    await sleep(450);
    expect(await store.get(id)).toBeUndefined();
    expect(await store.sweep()).toBe(1); // `other` was not looked up, so the sweep removes it
    expect(await store.get(other.id)).toBeUndefined();
    expect(await store.stats()).toEqual({openBatches: 0, retainedBytes: 0});
  });

  test("touch slides the idle window and refresh revives a batch the sweep did not remove yet", async () => {
    const {store} = await open({idleTtlMs: 400});
    const {id} = await store.create({metadata: META});

    await sleep(250);
    expect(await store.touch(id)).toBeDefined();
    await sleep(250);
    expect(await store.get(id)).toBeDefined(); // 500 ms after create, 250 after the touch

    await sleep(500);
    expect(await store.refresh(id)).toBe(true); // idle window elapsed, nothing swept it
    expect(await store.get(id)).toBeDefined();
  });

  test("the absolute lifetime ends a batch however often it is touched", async () => {
    const {store} = await open({idleTtlMs: 400, maxLifetimeMs: 700});
    const {id} = await store.create({metadata: META});
    for (let i = 0; i < 2; i++) {
      await sleep(250);
      expect(await store.touch(id)).toBeDefined();
    }
    const batch = (await store.get(id))!;
    expect(batch.expiresAt).toBe(batch.createdAt + 700);

    await sleep(300);
    expect(await store.refresh(id)).toBe(false);
    expect(await store.touch(id)).toBeUndefined();
  });

  test("round-trips a 5 MiB binary process and an uploaded manifest byte for byte", async () => {
    const {store} = await open({maxPackageBytes: 20 * 1024 * 1024, maxRetainedBytes: 50 * 1024 * 1024});
    const {id} = await store.create({metadata: META});
    const head = Buffer.from("<document><id>app/big</id><!--");
    const tail = Buffer.from("--></document>");
    const filler = Buffer.alloc(5 * 1024 * 1024 - head.length - tail.length);
    for (let i = 0; i < filler.length; i++) filler[i] = 0x80 + (i % 120); // not valid UTF-8 on purpose
    const content = Buffer.concat([head, filler, tail]);
    await store.addProcesses(id, [{name: "big.xml", id: "app/big", content}]);

    const [source] = (await store.read(id))!.processes;
    expect(source.size).toBe(content.length);
    const parts: Buffer[] = [];
    for await (const chunk of source.chunks()) parts.push(Buffer.from(chunk));
    expect(Buffer.concat(parts).equals(content)).toBe(true);
  });

  test("the generated-manifest size is linear in the ids, which the server-side size check relies on", () => {
    const {fixed, perId} = manifestOverhead(META);
    for (const ids of [[], ["app/a"], ["app/a", "app/bb", "app/c.d-e_f"]]) {
      const predicted = fixed + ids.reduce((sum, id) => sum + perId + id.length, 0);
      expect(predicted).toBe(Buffer.byteLength(generateAppManifest({...META, processes: ids})));
      expect(projectedPackageBytes({manifestBytes: 0, metadata: META}, ids, 0)).toBe(predicted);
    }
    const unusual = {appId: "app", name: "Ünï <&> \"q\"", version: "1", description: "d", author: "a", title: "t"};
    expect(manifestOverhead(unusual).fixed).toBe(Buffer.byteLength(generateAppManifest({...unusual, processes: []})));
  });

  test("a hundred files in one add go through one script call", async () => {
    const {store} = await open({maxProcesses: 100});
    const {id} = await store.create({metadata: META});
    const files = Array.from({length: 100}, (_, i) => processFile(`f${i}.xml`, `f${i}`));
    expect((await store.addProcesses(id, files)).processCount).toBe(100);
  });

  const big = (n: number) => ({name: `p${n}.xml`, id: `app/p${n}`, content: Buffer.alloc(5 * 1024 * 1024, "x")});

  test("a large add is not cut off by the small-command timeout and is answered, not 503", async () => {
    // 9 x 5 MiB over a 30 ms command budget: the old single-client store answered 503 while the script still ran.
    const {store} = await open(
      {maxProcesses: 20, maxPackageBytes: 100 * 1024 * 1024, maxRetainedBytes: 200 * 1024 * 1024},
      valkeyConfig({requestTimeoutMs: 30}),
    );
    const {id} = await store.create({metadata: META});
    const batch = await store.addProcesses(id, Array.from({length: 9}, (_, i) => big(i)));
    expect(batch.processCount).toBe(9);
    const content = (await store.read(id))!;
    expect(content.processes).toHaveLength(9);
  });

  /** A store whose payload client loses the reply of the first `add` (after or without applying it). */
  async function lossyStore(mode: "applied" | "not-applied") {
    const glide = await import("@valkey/valkey-glide");
    const config = valkeyConfig();
    const [host, port] = addresses!.split(",")[0].split(":");
    const connect = () => glide.GlideClient.createClient({addresses: [{host, port: Number(port)}]});
    const small = await connect();
    const real = await connect();
    const scripts = Object.fromEntries(
      Object.entries(SCRIPTS).map(([name, source]) => [name, new glide.Script(source)]),
    ) as ConstructorParameters<typeof ValkeyBatchStore>[2];
    let lost = false;
    const payload = new Proxy(real, {
      get(target, property, receiver) {
        if (property !== "invokeScript") return Reflect.get(target, property, receiver);
        return async (script: never, options: never) => {
          if (script !== scripts.add || lost) return target.invokeScript(script, options);
          lost = true;
          if (mode === "applied") await target.invokeScript(script, options);
          throw new glide.TimeoutError("Operation timed out");
        };
      },
    });
    const store = new ValkeyBatchStore(small, payload as never, scripts, glide.Decoder.Bytes, config.keyPrefix, LIMITS);
    opened.push(store);
    return store;
  }

  test("a timeout on add whose script did run is answered as success, not 'retry later'", async () => {
    const store = await lossyStore("applied");
    const {id} = await store.create({metadata: META});
    const batch = await store.addProcesses(id, [processFile("a.xml", "a"), processFile("b.xml", "b")]);
    expect(batch.processCount).toBe(2);
    // a retry of the same files is now a duplicate, which is what a client that saw success would never send
    expect((await packageErrorOf(() => store.addProcesses(id, [processFile("a.xml", "a")]))).statusCode).toBe(409);
  });

  test("a timeout on add whose script did not run is a retryable 503 and nothing was stored", async () => {
    const store = await lossyStore("not-applied");
    const {id} = await store.create({metadata: META});
    const error = await packageErrorOf(() => store.addProcesses(id, [processFile("a.xml", "a")]));
    expect(error.statusCode).toBe(503);
    expect(error.retryAfterSeconds).toBeGreaterThan(0);
    expect((await store.get(id))!.processCount).toBe(0);
  });

  test("Valkey failures are logged by class only, without batch ids or messages, and once per outage", async () => {
    const glide = await import("@valkey/valkey-glide");
    const config = valkeyConfig();
    const [host, port] = addresses!.split(",")[0].split(":");
    const real = await glide.GlideClient.createClient({addresses: [{host, port: Number(port)}]});
    let broken = false;
    const secretId = "00000000-0000-4000-8000-0000000000aa";
    const flaky = new Proxy(real, {
      get(target, property, receiver) {
        if (property !== "invokeScript") return Reflect.get(target, property, receiver);
        return (...args: unknown[]) => broken
          ? Promise.reject(new Error(`boom ${config.keyPrefix}:{petriflow}:batch:${secretId}`))
          : (target.invokeScript as Function).apply(target, args);
      },
    });
    const scripts = Object.fromEntries(
      Object.entries(SCRIPTS).map(([name, source]) => [name, new glide.Script(source)]),
    ) as ConstructorParameters<typeof ValkeyBatchStore>[2];
    const store = new ValkeyBatchStore(flaky as never, flaky as never, scripts, glide.Decoder.Bytes, config.keyPrefix, LIMITS);
    opened.push(store);

    const out = new LogCapture();
    const previous = getLogger();
    setLogger(createLogger({destination: out, level: "trace"}));
    try {
      broken = true;
      for (let i = 0; i < 4; i++) await packageErrorOf(() => store.get(secretId));
      broken = false;
      await store.get(secretId);
      await store.get(secretId);
    } finally {
      setLogger(previous);
    }
    expect(out.events("package_batch_store_error")).toHaveLength(1);
    expect(out.events("package_batch_store_error")[0]).toMatchObject({errorClass: "Error"});
    expect(out.events("package_batch_store_recovered")).toHaveLength(1);
    expect(out.raw.join("\n")).not.toContain(secretId);
    expect(out.raw.join("\n")).not.toContain("boom");
  });

  test("an unreachable server rejects with a 503 PackageError quickly", async () => {
    const closed = await freePort();
    const started = Date.now();
    const error = await packageErrorOf(() => createValkeyBatchStore(
      valkeyConfig({addresses: [{host: "127.0.0.1", port: closed}], requestTimeoutMs: 200}), LIMITS));
    expect(error.statusCode).toBe(503);
    expect(error.retryAfterSeconds).toBeGreaterThan(0);
    expect(Date.now() - started).toBeLessThan(1_500); // request timeout 200 ms plus client start-up
  });

  test("operations on a closed store answer 503 instead of rejecting with SDK errors", async () => {
    const {store} = await open();
    const {id} = await store.create({metadata: META});
    await store.close();
    await store.close(); // idempotent
    expect((await packageErrorOf(() => store.get(id))).statusCode).toBe(503);
    expect((await packageErrorOf(() => store.addProcesses(id, [processFile("a.xml", "a")]))).statusCode).toBe(503);
  });

  // Runs against the compiled output (dist), the way the server runs; skipped when no build is configured.
  test.skipIf(!serverPath)("a node process that opens and closes a store exits on its own", () => {
    const module = path.resolve(path.dirname(serverPath!), "services/packaging/package-batch-valkey.service.js");
    const script = `
      (async () => {
        const {createValkeyBatchStore} = require(${JSON.stringify(module)});
        const [host, port] = process.env.VALKEY_ADDRESSES.split(",")[0].split(":");
        const store = await createValkeyBatchStore({addresses: [{host, port: Number(port)}], mode: "standalone", tls: false,
          keyPrefix: "exit-" + process.pid, requestTimeoutMs: 500}, {maxProcesses: 1, maxPackageBytes: 1000, maxBatches: 1,
          maxRetainedBytes: 1000, idleTtlMs: 1000, maxLifetimeMs: 10000, maxBatchesPerClient: 0});
        await store.stats();
        await store.close();
      })().catch(error => { console.error(error); process.exit(2); });
    `;
    const run = spawnSync(process.execPath, ["-e", script], {timeout: 15_000, encoding: "utf8"});
    expect(run.error, run.stderr).toBeUndefined();
    expect(run.status, run.stderr).toBe(0);
  });
});

// Optional: a three-primary cluster (not part of CI), e.g. VALKEY_CLUSTER_ADDRESSES=127.0.0.1:7000,127.0.0.1:7001,127.0.0.1:7002
const clusterAddresses = process.env.VALKEY_CLUSTER_ADDRESSES;
// Registered only on request, so a normal run (CI included) shows no skipped cluster tests.
if (clusterAddresses) describe("valkey cluster store", () => {
  const clusterConfig = () => valkeyConfig({
    mode: "cluster",
    addresses: clusterAddresses!.split(",").map(entry => {
      const [host, port] = entry.split(":");
      return {host, port: Number(port)};
    }),
  });

  describePackageBatchStoreContract("valkey-cluster", async ({limits}) => ({
    store: await createValkeyBatchStore(clusterConfig(), limits),
  }), {fakeClock: false});

  test("two cluster clients race on one batch", async () => {
    const config = clusterConfig();
    const a = (await open({}, config)).store;
    const b = (await open({}, config)).store;
    const {id} = await a.create({metadata: META});
    const results = await Promise.allSettled(
      Array.from({length: 10}, (_, i) => (i % 2 ? a : b).addProcesses(id, [processFile(`f${i}.xml`, "same")])),
    );
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
  });
});

describe("valkey store key slots", () => {
  test("every key the store can build hashes to one cluster slot", () => {
    const prefix = "some-prefix";
    const slots = new Set<number>();
    for (const id of ["00000000-0000-4000-8000-000000000001", "ffffffff-ffff-4fff-bfff-ffffffffffff"]) {
      for (const key of Object.values(batchKeys(prefix, id))) slots.add(keySlot(key));
    }
    expect(slots.size).toBe(1);
  });

  test("the local CRC16 matches the known value for 123456789", () => {
    expect(crc16(Buffer.from("123456789"))).toBe(0x31c3);
  });
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const {port} = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/** CRC16-XMODEM, the function Redis/Valkey cluster uses for key slots. */
function crc16(buffer: Buffer): number {
  let crc = 0;
  for (const byte of buffer) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

function keySlot(key: string): number {
  const open = key.indexOf("{");
  const close = open === -1 ? -1 : key.indexOf("}", open + 1);
  const tag = open !== -1 && close > open + 1 ? key.slice(open + 1, close) : key;
  return crc16(Buffer.from(tag)) % 16384;
}
