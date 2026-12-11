import {existsSync, mkdtempSync, readdirSync, rmSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {strToU8, zipSync} from "fflate";
import {expect, test, vi} from "vitest";
import {StorageService} from "../../src/ts/services/petriflow/storage.service";
import {ReleaseSyncService} from "../../src/ts/services/petriflow/release-sync.service";

const RELEASES_URL = "https://api.github.com/repos/petriflow/petriflow/releases";

class MemoryCache {
  values = new Map<string, unknown>();

  get(key: string): unknown {
    return this.values.get(key);
  }

  set(key: string, value: unknown): void {
    this.values.set(key, value);
  }
}

function makeZip(extra: Record<string, Uint8Array> = {}): Uint8Array {
  return zipSync({
    "petriflow.schema.xsd": strToU8("<schema />"),
    "overview.md": strToU8("Overview"),
    "actions-definitions.json": strToU8("{}"),
    "elements/place.xsd": strToU8("<element />"),
    "examples/simple.xml": strToU8("<process />"),
    ...extra,
  });
}

function release(tag: string, assetName = `petriflow-${tag}.zip`) {
  return {
    tag_name: tag,
    draft: false,
    prerelease: tag.includes("-"),
    published_at: "2026-01-01T00:00:00Z",
    assets: [{name: assetName, browser_download_url: `https://github.com/petriflow/petriflow/releases/download/${tag}/${assetName}`}],
  };
}

function withService(
  releases: unknown[],
  archives: Record<string, Uint8Array>,
  run: (service: ReleaseSyncService, storage: StorageService, calls: string[]) => Promise<void>,
): Promise<void> {
  const directory = mkdtempSync(path.join(os.tmpdir(), "petriflow-release-"));
  const storage = new StorageService(path.join(directory, "storage"));
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith(RELEASES_URL)) {
      return new Response(JSON.stringify(url.includes("page=1") ? releases : []), {status: 200});
    }
    const archive = archives[url];
    return archive
      ? new Response(archive.buffer.slice(archive.byteOffset, archive.byteOffset + archive.byteLength) as ArrayBuffer, {status: 200})
      : new Response("missing archive", {status: 404});
  };
  const service = new ReleaseSyncService({fetcher, storage, cache: new MemoryCache()});
  return run(service, storage, calls).finally(() => rmSync(directory, {recursive: true, force: true}));
}

test("lastRun is undefined before any run and describes a successful one afterwards", async () => {
  const assetUrl = "https://github.com/petriflow/petriflow/releases/download/v1.2.3/petriflow-v1.2.3.zip";
  await withService([release("v1.2.3")], {[assetUrl]: makeZip()}, async service => {
    expect(service.lastRun()).toBeUndefined();
    await service.sync();
    const last = service.lastRun()!;
    expect(last.status).toBe("synchronized");
    expect(last.report).toMatchObject({downloadedVersions: ["1.2.3"], failedVersions: []});
    expect(Number.isNaN(Date.parse(last.at))).toBe(false);
    expect(last.error).toBeUndefined();
  });
});

test("lastRun is partial when a version failed and failed when the run itself did", async () => {
  await withService([release("v1.2.3")], {}, async service => {
    await service.sync();
    expect(service.lastRun()).toMatchObject({status: "partial", report: {failedVersions: [{version: "1.2.3"}]}});
  });

  const failing = new ReleaseSyncService({
    fetcher: async () => new Response("nope", {status: 500, statusText: "Server Error"}),
    storage: new StorageService(mkdtempSync(path.join(os.tmpdir(), "petriflow-release-last-"))),
    cache: new MemoryCache(),
  });
  await expect(failing.sync()).rejects.toThrow("500");
  expect(failing.lastRun()).toMatchObject({status: "failed", error: expect.stringContaining("500")});
  expect(failing.lastRun()!.report).toBeUndefined();
});

test("every request carries a time limit, and a GitHub that never answers does not hang the synchronizer", async () => {
  const signals: Array<AbortSignal | undefined> = [];
  const hanging: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
    signals.push(init?.signal ?? undefined);
    init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
  });
  const directory = mkdtempSync(path.join(os.tmpdir(), "petriflow-release-hang-"));
  try {
    const service = new ReleaseSyncService({fetcher: hanging, storage: new StorageService(path.join(directory, "storage")), cache: new MemoryCache(), timeoutMs: 30});
    await expect(service.sync()).rejects.toBeDefined();
    expect(signals).toHaveLength(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(service.lastRun()).toMatchObject({status: "failed"});

    // The failed run is over: the next call starts a new one instead of waiting for the old one forever.
    await expect(service.sync()).rejects.toBeDefined();
    expect(signals).toHaveLength(2);
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test("an asset that is larger than the limit is refused, whether it says so or not", async () => {
  const assetUrl = "https://github.com/petriflow/petriflow/releases/download/v1.2.3/petriflow-v1.2.3.zip";
  const big = makeZip({"examples/big.xml": strToU8("<x>" + "a".repeat(5_000) + "</x>")});
  for (const declared of [true, false]) {
    const directory = mkdtempSync(path.join(os.tmpdir(), "petriflow-release-big-"));
    try {
      const fetcher: typeof fetch = async (input) => {
        const url = String(input);
        if (url.startsWith(RELEASES_URL)) return new Response(JSON.stringify(url.includes("page=1") ? [release("v1.2.3")] : []), {status: 200});
        expect(url).toBe(assetUrl);
        const body = big.buffer.slice(big.byteOffset, big.byteOffset + big.byteLength) as ArrayBuffer;
        // A stream has no content-length: the limit must hold while reading as well.
        return declared
          ? new Response(body, {status: 200, headers: {"content-length": String(big.byteLength)}})
          : new Response(new ReadableStream({start(controller) { controller.enqueue(new Uint8Array(body)); controller.close(); }}), {status: 200});
      };
      const storage = new StorageService(path.join(directory, "storage"));
      const service = new ReleaseSyncService({fetcher, storage, cache: new MemoryCache(), maxAssetBytes: big.byteLength - 1});
      const report = await service.sync();
      expect(report.downloadedVersions).toEqual([]);
      expect(report.failedVersions).toHaveLength(1);
      expect(report.failedVersions[0].message).toContain(`larger than ${big.byteLength - 1} bytes`);
      expect(storage.hasVersion("1.2.3")).toBe(false);
    } finally {
      rmSync(directory, {recursive: true, force: true});
    }
  }
});

test("downloads and installs only missing release ZIPs", async () => {
  const archive = makeZip();
  const assetUrl = "https://github.com/petriflow/petriflow/releases/download/v1.2.3/petriflow-v1.2.3.zip";
  await withService([release("v1.2.3")], {[assetUrl]: archive}, async (service, storage, calls) => {
    const first = await service.sync();
    const second = await service.sync();

    expect(first.downloadedVersions).toEqual(["1.2.3"]);
    expect(first.failedVersions).toEqual([]);
    expect(second.alreadyInstalledVersions).toEqual(["1.2.3"]);
    expect(calls.filter((url) => url === assetUrl).length).toBe(1);
    expect(storage.readVersionFile("1.2.3", "overview.md")).toBe("Overview");
  });
});

test("installs component definitions that a release archive publishes", async () => {
  const definitions = JSON.stringify({
    "button-style": {
      names: ["default"],
      fieldTypes: ["button"],
      description: "Button style",
      whenToUse: "Use for buttons",
    },
  });
  const assetUrl = "https://github.com/petriflow/petriflow/releases/download/v1.2.3/petriflow-v1.2.3.zip";
  const archive = makeZip({"components-definitions.json": strToU8(definitions)});
  await withService([release("v1.2.3")], {[assetUrl]: archive}, async (service, storage) => {
    const report = await service.sync();

    expect(report.failedVersions).toEqual([]);
    expect(storage.readVersionFile("1.2.3", "components-definitions.json")).toBe(definitions);
  });
});

test("keeps successful releases when another archive is invalid", async () => {
  const validUrl = "https://github.com/petriflow/petriflow/releases/download/v1.2.3/petriflow-v1.2.3.zip";
  const invalidUrl = "https://github.com/petriflow/petriflow/releases/download/v1.2.4/petriflow-v1.2.4.zip";
  await withService(
    [release("v1.2.3"), release("v1.2.4")],
    {[validUrl]: makeZip(), [invalidUrl]: strToU8("not a zip")},
    async (service, storage) => {
      const report = await service.sync();

      expect(report.downloadedVersions).toEqual(["1.2.3"]);
      expect(report.failedVersions).toHaveLength(1);
      expect(report.failedVersions[0].version).toBe("1.2.4");
      expect(storage.hasVersion("1.2.3")).toBe(true);
      expect(storage.hasVersion("1.2.4")).toBe(false);
    },
  );
});

test("caches release metadata and identifies the latest stable version", async () => {
  const archive = makeZip();
  const stableAsset = "https://github.com/petriflow/petriflow/releases/download/v1.2.3/petriflow-v1.2.3.zip";
  const prereleaseAsset = "https://github.com/petriflow/petriflow/releases/download/v2.0.0-rc.1/petriflow-v2.0.0-rc.1.zip";
  await withService(
    [release("v2.0.0-rc.1"), release("v1.2.3")],
    {[stableAsset]: archive, [prereleaseAsset]: archive},
    async (service) => {
      const report = await service.sync();

      expect(report.failedVersions).toEqual([]);
      expect(service.getLatestVersion()).toBe("1.2.3");
      expect(service.listVersions()).toEqual([
        {version: "2.0.0-rc.1", releaseDate: "2026-01-01T00:00:00Z", prerelease: true, latest: false},
        {version: "1.2.3", releaseDate: "2026-01-01T00:00:00Z", prerelease: false, latest: true},
      ]);
    },
  );
});

test("shares the default release synchronizer across module reloads", async () => {
  const first = (await import("../../src/ts/services/petriflow/release-sync.service")).default;
  vi.resetModules();
  const reloaded = (await import("../../src/ts/services/petriflow/release-sync.service")).default;

  expect(reloaded).toBe(first);
});

test.each(["../escape.txt", "/absolute.txt", "elements/../../escape.txt", "elements//double.xsd", "back\\slash.txt", "C:drive.txt"])(
  "rejects the release ZIP entry %s and installs nothing",
  async (entry) => {
    const assetUrl = "https://github.com/petriflow/petriflow/releases/download/v1.2.3/petriflow-v1.2.3.zip";
    await withService([release("v1.2.3")], {[assetUrl]: makeZip({[entry]: strToU8("evil")})}, async (service, storage) => {
      const report = await service.sync();

      expect(report.downloadedVersions).toEqual([]);
      expect(report.failedVersions).toHaveLength(1);
      expect(storage.hasVersion("1.2.3")).toBe(false);
      expect(existsSync(path.join(path.dirname(storage.storagePath), "escape.txt"))).toBe(false);
      expect(readdirSync(storage.storagePath).filter((name) => name.startsWith(".tmp-"))).toEqual([]);
    });
  },
);
