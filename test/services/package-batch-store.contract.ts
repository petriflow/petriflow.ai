import {afterEach, describe, expect, test} from "vitest";
import {PackageError, parseManifestXml, parseProcessXml} from "../../src/ts/services/packaging/app-packaging.service";
import type {
  PackageBatchLimits,
  PackageBatchStore,
  PackageBatchContent,
} from "../../src/ts/services/packaging/package-batch.service";

/** What a store factory receives: limits to apply plus the clock and id source the tests control. */
export interface StoreFactoryContext {
  limits: PackageBatchLimits;
  now: () => number;
  createId: () => string;
}

export type StoreFactory = (context: StoreFactoryContext) => Promise<{
  store: PackageBatchStore;
  cleanup?: () => Promise<void>;
}>;

export interface ContractOptions {
  /** False for stores whose time comes from a server (Valkey): the clock-driven tests are skipped. */
  fakeClock?: boolean;
}

const DEFAULT_LIMITS: PackageBatchLimits = {
  maxProcesses: 10,
  maxPackageBytes: 10_000,
  maxBatches: 10,
  maxRetainedBytes: 1_000_000_000,
  idleTtlMs: 1_000,
  maxLifetimeMs: 1_000_000_000,
  maxBatchesPerClient: 0,
};

const META = {appId: "app", name: "App", version: "1"};

export function processFile(name: string, id: string) {
  const scoped = id.includes("/") ? id : `app/${id}`;
  return parseProcessXml(name, Buffer.from(`<document><id>${scoped}</id></document>`));
}

async function packageErrorOf(run: () => Promise<unknown>): Promise<PackageError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(PackageError);
    return error as PackageError;
  }
  throw new Error("Expected a PackageError");
}

async function readIds(store: PackageBatchStore, id: string): Promise<string[] | undefined> {
  const content = await store.read(id);
  return content?.processes.map(process => process.id);
}

async function bytesOf(source: PackageBatchContent["processes"][number]): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of source.chunks()) parts.push(Buffer.from(chunk));
  return Buffer.concat(parts);
}

/** Behaviour every `PackageBatchStore` implementation must show; run it once per implementation. */
export function describePackageBatchStoreContract(
  name: string,
  factory: StoreFactory,
  options: ContractOptions = {},
): void {
  const fakeClock = options.fakeClock ?? true;
  const clockTest = fakeClock ? test : test.skip;

  const cleanups: Array<() => Promise<void>> = [];
  async function setup(overrides: Partial<PackageBatchLimits> = {}) {
    let now = 1_000;
    let sequence = 0;
    const {store, cleanup} = await factory({
      limits: {...DEFAULT_LIMITS, ...overrides},
      now: () => now,
      createId: () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`,
    });
    cleanups.push(async () => {
      await store.close();
      await cleanup?.();
    });
    return {
      store,
      advance: (ms: number) => {
        now += ms;
      },
      now: () => now,
    };
  }

  describe(`${name} batch store contract`, () => {
    afterEach(async () => {
      while (cleanups.length) await cleanups.pop()!();
    });

    test("creates a batch with metadata and no processes", async () => {
      const {store} = await setup();
      const batch = await store.create({metadata: META, validationEnabled: true});

      expect(batch.appId).toBe("app");
      expect(batch.validationEnabled).toBe(true);
      expect(batch.processCount).toBe(0);
      expect(await store.get(batch.id)).toMatchObject({id: batch.id, appId: "app", processCount: 0});
      expect(await readIds(store, batch.id)).toEqual([]);
    });

    test("list() is empty for an empty store and shows live batches with their size and client", async () => {
      const {store} = await setup();
      expect(await store.list()).toEqual([]);

      const first = await store.create({metadata: META});
      const second = await store.create({metadata: META, validationEnabled: true, clientKey: "1.2.3.4"});
      await store.addProcesses(second.id, [processFile("a.xml", "a"), processFile("b.xml", "b")]);

      const listed = await store.list();
      expect(listed.map(entry => entry.id).sort()).toEqual([first.id, second.id].sort());
      const byId = new Map(listed.map(entry => [entry.id, entry]));
      expect(byId.get(first.id)).toMatchObject({appId: "app", processCount: 0, validationEnabled: false});
      expect(byId.get(first.id)?.clientKey).toBeUndefined();
      expect(byId.get(second.id)).toMatchObject({
        appId: "app", processCount: 2, validationEnabled: true, clientKey: "1.2.3.4",
      });
      expect(byId.get(second.id)!.retainedBytes).toBeGreaterThan(0);
      expect(byId.get(second.id)!.expiresAt).toBeGreaterThan(byId.get(second.id)!.createdAt);
    });

    test("list() leaves out deleted batches", async () => {
      const {store} = await setup();
      const kept = await store.create({metadata: META});
      const gone = await store.create({metadata: META});
      await store.delete(gone.id);
      expect((await store.list()).map(entry => entry.id)).toEqual([kept.id]);
    });

    clockTest("list() leaves out expired batches and is ordered by creation time", async () => {
      const {store, advance} = await setup();
      const early = await store.create({metadata: META});
      advance(400);
      const late = await store.create({metadata: META});
      expect((await store.list()).map(entry => entry.id)).toEqual([early.id, late.id]);

      advance(700); // `early` is past its 1 s idle window, `late` is not
      expect((await store.list()).map(entry => entry.id)).toEqual([late.id]);
    });

    test("refuses a batch that has neither manifest nor metadata", async () => {
      const {store} = await setup();
      expect((await packageErrorOf(() => store.create({}))).statusCode).toBe(400);
    });

    test("adds processes and stores their bytes", async () => {
      const {store} = await setup();
      const {id} = await store.create({metadata: META});

      const updated = await store.addProcesses(id, [processFile("a.xml", "a"), processFile("b.xml", "b")]);
      expect(updated.processCount).toBe(2);

      const content = (await store.read(id))!;
      expect(content.metadata).toEqual(META);
      const byId = new Map(await Promise.all(
        content.processes.map(async process => [process.id, await bytesOf(process)] as const),
      ));
      expect([...byId.keys()].sort()).toEqual(["app/a", "app/b"]);
      expect(byId.get("app/a")!.toString()).toBe("<document><id>app/a</id></document>");
      expect(content.processes.every(process => process.size === byId.get(process.id)!.length)).toBe(true);
    });

    test("returns an uploaded manifest on read", async () => {
      const {store} = await setup();
      const xml = `<cases><case><dataField type="text"><id>app_id</id><value>app</value></dataField><dataField type="caseRef"><id>processes</id><allowedNets><value>app/a</value></allowedNets></dataField></case></cases>`;
      const manifest = parseManifestXml(Buffer.from(xml));
      const {id} = await store.create({manifest});

      const content = (await store.read(id))!;
      expect(content.manifest?.appId).toBe("app");
      expect(content.manifest?.content.toString()).toBe(xml);
      expect(content.manifest?.processIds).toEqual(["app/a"]);
    });

    clockTest("adding processes slides the expiry window", async () => {
      const {store, advance, now} = await setup();
      const {id} = await store.create({metadata: META});

      advance(500);
      const batch = await store.addProcesses(id, [processFile("a.xml", "a")]);
      expect(batch.expiresAt).toBe(now() + 1_000);
    });

    test("rejects duplicate ids, including within one upload, without a partial add", async () => {
      const {store} = await setup();
      const {id} = await store.create({metadata: META});

      await store.addProcesses(id, [processFile("a.xml", "a")]);
      expect((await packageErrorOf(() => store.addProcesses(id, [processFile("b.xml", "a")]))).statusCode).toBe(409);
      expect((await packageErrorOf(() => store.addProcesses(id, [
        processFile("c.xml", "same"), processFile("d.xml", "same"),
      ]))).statusCode).toBe(409);
      expect((await packageErrorOf(() => store.addProcesses(id, [
        processFile("e.xml", "fresh"), processFile("f.xml", "a"),
      ]))).statusCode).toBe(409);

      expect(await readIds(store, id)).toEqual(["app/a"]);
    });

    test("allows the same uploaded basename with different ids", async () => {
      const {store} = await setup();
      const {id} = await store.create({metadata: META});

      await store.addProcesses(id, [processFile("same.xml", "one"), processFile("same.xml", "two")]);
      expect((await readIds(store, id))!.sort()).toEqual(["app/one", "app/two"]);
    });

    test("rejects process ids that are plain, foreign or hostile", async () => {
      const {store} = await setup();
      const {id} = await store.create({metadata: META});
      const doc = (processId: string) => ({name: "x.xml", id: processId, content: Buffer.from("<document/>")});

      for (const hostile of [
        "a", "other/a", "app/../x", "app/..", "app/.hidden", "../app/a", "app/a/b", "app/a\0b", "app/", "/a",
        `app/${"a".repeat(300)}`,
      ]) {
        const error = await packageErrorOf(() => store.addProcesses(id, [doc(hostile)]));
        expect(error.statusCode).toBe(400);
      }
      expect(await readIds(store, id)).toEqual([]);
    });

    test("enforces the process limit without a partial add", async () => {
      const {store} = await setup({maxProcesses: 1});
      const {id} = await store.create({metadata: META});

      expect((await packageErrorOf(() => store.addProcesses(id, [
        processFile("a.xml", "a"), processFile("b.xml", "b"),
      ]))).statusCode).toBe(413);
      expect(await readIds(store, id)).toEqual([]);
    });

    test("enforces the byte limit without a partial add", async () => {
      const {store} = await setup({maxPackageBytes: 10});
      const {id} = await store.create({metadata: META});

      expect((await packageErrorOf(() => store.addProcesses(id, [processFile("a.xml", "a")]))).statusCode).toBe(413);
      expect(await readIds(store, id)).toEqual([]);
    });

    test("counts an uploaded manifest and the generated manifest in the package size", async () => {
      const uploaded = await setup({maxPackageBytes: 40});
      const withManifest = await uploaded.store.create({
        manifest: {xml: "<cases/>", content: Buffer.alloc(20), appId: "app", processIds: ["app/a"]},
      });
      expect((await packageErrorOf(() => uploaded.store.addProcesses(withManifest.id, [processFile("a.xml", "a")]))).statusCode)
        .toBe(413);

      const generated = await setup({maxPackageBytes: 50});
      const withMetadata = await generated.store.create({metadata: META});
      expect((await packageErrorOf(() => generated.store.addProcesses(withMetadata.id, [processFile("a.xml", "a")]))).statusCode)
        .toBe(413);
    });

    clockTest("expires batches on lookup and during sweeps", async () => {
      const {store, advance} = await setup({idleTtlMs: 100});
      const {id} = await store.create({metadata: META});

      advance(101);
      expect(await store.get(id)).toBeUndefined();

      const second = await store.create({metadata: META});
      advance(101);
      expect(await store.sweep()).toBe(1);
      expect(await store.get(second.id)).toBeUndefined();
    });

    clockTest("reports unknown and expired batches on append", async () => {
      const {store, advance} = await setup({idleTtlMs: 100});
      expect((await packageErrorOf(() => store.addProcesses("00000000-0000-4000-8000-0000000000ff", [processFile("a.xml", "a")]))).statusCode)
        .toBe(404);

      const {id} = await store.create({metadata: META});
      advance(101);
      expect((await packageErrorOf(() => store.addProcesses(id, [processFile("a.xml", "a")]))).statusCode).toBe(404);
    });

    test("deletes live batches and reports missing ones", async () => {
      const {store} = await setup();
      const {id} = await store.create({metadata: META});

      expect(await store.delete(id)).toBe(true);
      expect(await store.delete(id)).toBe(false);
      expect(await store.get(id)).toBeUndefined();
      expect(await store.read(id)).toBeUndefined();
    });

    clockTest("an expired batch cannot be deleted as live", async () => {
      const {store, advance} = await setup({idleTtlMs: 100});
      const {id} = await store.create({metadata: META});
      advance(101);
      expect(await store.delete(id)).toBe(false);
    });

    test("caps the number of open batches with 503", async () => {
      const {store} = await setup({maxBatches: 1});
      await store.create({metadata: META});
      const error = await packageErrorOf(() => store.create({metadata: META}));
      expect(error.statusCode).toBe(503);
      expect(error.retryAfterSeconds).toBeGreaterThan(0);
    });

    clockTest("sweeps expired batches before enforcing the open-batch limit", async () => {
      const {store, advance} = await setup({idleTtlMs: 100, maxBatches: 1});
      await store.create({metadata: META});

      advance(101);
      const batch = await store.create({metadata: META});
      expect(await store.get(batch.id)).toBeDefined();
    });

    clockTest("sweeps expired batches before enforcing retained bytes", async () => {
      const {store, advance} = await setup({idleTtlMs: 100, maxRetainedBytes: 100});
      await store.create({manifest: {xml: "<cases/>", content: Buffer.alloc(80), appId: "app", processIds: ["app/a"]}});

      advance(50);
      const second = await store.create({metadata: META});
      advance(60);

      const batch = await store.addProcesses(second.id, [processFile("a.xml", "a")]);
      expect(batch.processCount).toBe(1);
    });

    test("caps retained bytes across batches with 503", async () => {
      const {store} = await setup({maxRetainedBytes: 10});
      const {id} = await store.create({metadata: META});
      expect((await packageErrorOf(() => store.addProcesses(id, [processFile("a.xml", "a")]))).statusCode).toBe(503);
      expect(await readIds(store, id)).toEqual([]);

      expect((await packageErrorOf(() => store.create({
        manifest: {xml: "<cases/>", content: Buffer.alloc(11), appId: "app", processIds: ["app/a"]},
      }))).statusCode).toBe(503);
    });

    clockTest("touch slides the expiry window and ignores missing or expired batches", async () => {
      const {store, advance} = await setup({idleTtlMs: 100});
      const {id} = await store.create({metadata: META});

      advance(80);
      expect(await store.touch(id)).toBeDefined();
      advance(80);
      expect(await store.get(id)).toBeDefined();
      advance(21);
      expect(await store.get(id)).toBeUndefined();
      expect(await store.touch(id)).toBeUndefined();
    });

    clockTest("refresh keeps a batch that expired while an upload was being validated, until a sweep", async () => {
      const {store, advance} = await setup({idleTtlMs: 100});
      const {id} = await store.create({metadata: META});

      advance(101);
      expect(await store.refresh(id)).toBe(true);
      expect(await store.get(id)).toBeDefined();

      expect(await store.refresh("00000000-0000-4000-8000-0000000000ff")).toBe(false);
    });

    clockTest("the absolute lifetime ends a batch that is touched forever", async () => {
      const {store, advance} = await setup({idleTtlMs: 100, maxLifetimeMs: 250});
      const {id} = await store.create({metadata: META});

      advance(80);
      expect(await store.touch(id)).toBeDefined();
      advance(80);
      const batch = await store.touch(id);
      expect(batch).toBeDefined();
      expect(batch!.expiresAt).toBe(1_000 + 250);

      advance(80); // 240 -> still inside
      expect(await store.touch(id)).toBeDefined();
      advance(20); // 260 -> past createdAt + 250 although the idle window was just renewed
      expect(await store.refresh(id)).toBe(false);
      expect(await store.touch(id)).toBeUndefined();
      expect((await packageErrorOf(() => store.addProcesses(id, [processFile("a.xml", "a")]))).statusCode).toBe(404);
    });

    clockTest("the sweep removes batches past their absolute lifetime", async () => {
      const {store, advance} = await setup({idleTtlMs: 100, maxLifetimeMs: 150});
      const {id} = await store.create({metadata: META});
      advance(90);
      await store.touch(id);
      advance(70);
      expect(await store.sweep()).toBe(1);
      expect(await store.get(id)).toBeUndefined();
    });

    test("limits open batches per client and frees the quota on delete", async () => {
      const {store} = await setup({maxBatchesPerClient: 2});
      const first = await store.create({metadata: META, clientKey: "1.1.1.1"});
      await store.create({metadata: META, clientKey: "1.1.1.1"});

      const refused = await packageErrorOf(() => store.create({metadata: META, clientKey: "1.1.1.1"}));
      expect(refused.statusCode).toBe(429);
      expect(refused.retryAfterSeconds).toBeGreaterThan(0);

      // another client and an unidentified caller still succeed
      await store.create({metadata: META, clientKey: "2.2.2.2"});
      await store.create({metadata: META});

      await store.delete(first.id);
      await store.create({metadata: META, clientKey: "1.1.1.1"});
    });

    test("a per-client limit of 0 disables the quota", async () => {
      const {store} = await setup({maxBatchesPerClient: 0});
      for (let i = 0; i < 5; i++) await store.create({metadata: META, clientKey: "1.1.1.1"});
    });

    clockTest("expired batches stop counting against the client quota", async () => {
      const {store, advance} = await setup({maxBatchesPerClient: 1, idleTtlMs: 100});
      await store.create({metadata: META, clientKey: "1.1.1.1"});
      advance(101);
      await store.create({metadata: META, clientKey: "1.1.1.1"});
    });

    test("reports open batches and retained bytes", async () => {
      const {store} = await setup();
      expect(await store.stats()).toEqual({openBatches: 0, retainedBytes: 0});

      const {id} = await store.create({metadata: META});
      await store.addProcesses(id, [processFile("a.xml", "a")]);
      const stats = await store.stats();
      expect(stats.openBatches).toBe(1);
      expect(stats.retainedBytes).toBe("<document><id>app/a</id></document>".length);

      await store.delete(id);
      expect(await store.stats()).toEqual({openBatches: 0, retainedBytes: 0});
    });

    test("parallel adds of the same process id: exactly one wins, the rest see 409", async () => {
      const {store} = await setup();
      const {id} = await store.create({metadata: META});

      const results = await Promise.allSettled(
        Array.from({length: 8}, (_, i) => store.addProcesses(id, [processFile(`f${i}.xml`, "same")])),
      );

      expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
      for (const result of results) {
        if (result.status === "rejected") {
          expect((result.reason as PackageError).statusCode).toBe(409);
        }
      }
      expect(await readIds(store, id)).toEqual(["app/same"]);
    });

    test("parallel adds never exceed the process limit", async () => {
      const {store} = await setup({maxProcesses: 3});
      const {id} = await store.create({metadata: META});

      const results = await Promise.allSettled(
        Array.from({length: 10}, (_, i) => store.addProcesses(id, [processFile(`p${i}.xml`, `p${i}`)])),
      );

      const succeeded = results.filter(result => result.status === "fulfilled").length;
      expect(succeeded).toBeLessThanOrEqual(3);
      for (const result of results) {
        if (result.status === "rejected") expect((result.reason as PackageError).statusCode).toBe(413);
      }
      expect((await readIds(store, id))!).toHaveLength(succeeded);
    });

    test("parallel adds never exceed the package byte limit", async () => {
      const one = Buffer.byteLength("<document><id>app/p0</id></document>");
      const {store} = await setup({maxPackageBytes: one * 2 + 300});
      const {id} = await store.create({metadata: META});

      await Promise.allSettled(
        Array.from({length: 8}, (_, i) => store.addProcesses(id, [processFile(`p${i}.xml`, `p${i}`)])),
      );

      const content = (await store.read(id))!;
      const processBytes = content.processes.reduce((sum, process) => sum + process.size, 0);
      expect(processBytes).toBeLessThanOrEqual(one * 2 + 300);
      expect(content.processes.length).toBeLessThan(8);
    });

    test("parallel adds to N different batches never exceed maxRetainedBytes", async () => {
      const file = (i: number) => processFile(`p${i}.xml`, `p${i}`);
      const one = file(0).content.length;
      // room for exactly three of the eight single-file adds
      const {store} = await setup({maxRetainedBytes: one * 3 + 2, maxBatches: 20});
      const ids = await Promise.all(Array.from({length: 8}, () => store.create({metadata: META}).then(batch => batch.id)));

      const results = await Promise.allSettled(ids.map((id, i) => store.addProcesses(id, [file(i)])));

      expect(results.filter(result => result.status === "fulfilled")).toHaveLength(3);
      for (const result of results) {
        if (result.status === "rejected") expect((result.reason as PackageError).statusCode).toBe(503);
      }
      expect((await store.stats()).retainedBytes).toBeLessThanOrEqual(one * 3 + 2);
    });

    test("parallel creates with manifests never exceed maxRetainedBytes", async () => {
      const manifest = (n: number) => ({xml: "<cases/>", content: Buffer.alloc(10), appId: "app", processIds: [`app/p${n}`]});
      const {store} = await setup({maxRetainedBytes: 35, maxBatches: 20});

      const results = await Promise.allSettled(Array.from({length: 8}, (_, i) => store.create({manifest: manifest(i)})));

      expect(results.filter(result => result.status === "fulfilled")).toHaveLength(3);
      expect((await store.stats()).retainedBytes).toBeLessThanOrEqual(35);
    });

    test("parallel creates never exceed the open-batch limit or a client quota", async () => {
      const {store} = await setup({maxBatches: 3, maxBatchesPerClient: 2});
      const results = await Promise.allSettled(
        Array.from({length: 8}, () => store.create({metadata: META, clientKey: "9.9.9.9"})),
      );
      expect(results.filter(result => result.status === "fulfilled")).toHaveLength(2);
      expect((await store.stats()).openBatches).toBe(2);
    });

    test("hostile batch ids are not found and never raise anything but 404", async () => {
      const {store} = await setup();
      await store.create({metadata: META});
      const hostile = [
        "", " ", ".", "..", "../x", "../../etc/passwd", "..%2f", "..%2fx", "a/b", "a\\b", "\0", "abc\0def",
        "x".repeat(10_000), "%00", "/", "/etc", "00000000-0000-4000-8000-000000000001/../..",
        "00000000-0000-4000-8000-000000000001/processes", "00000000-0000-4000-8000-000000000001\0",
        "00000000-0000-4000-8000-00000000000G", "..\\..\\x", "~", "CON", "meta.json",
      ];

      for (const id of hostile) {
        expect(await store.get(id), JSON.stringify(id)).toBeUndefined();
        expect(await store.touch(id)).toBeUndefined();
        expect(await store.refresh(id)).toBe(false);
        expect(await store.read(id)).toBeUndefined();
        expect(await store.delete(id)).toBe(false);
        expect((await packageErrorOf(() => store.addProcesses(id, [processFile("a.xml", "a")]))).statusCode).toBe(404);
      }
      expect((await store.stats()).openBatches).toBe(1);
    });

    test("close is idempotent", async () => {
      const {store} = await setup();
      await store.close();
      await store.close();
    });
  });
}
