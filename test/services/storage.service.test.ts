import fs, {mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {expect, test, vi} from "vitest";
import {StorageService} from "../../src/ts/services/petriflow/storage.service";

function withStorage(run: (storage: StorageService) => void): void {
  const directory = mkdtempSync(path.join(os.tmpdir(), "petriflow-storage-"));
  try {
    run(new StorageService(directory));
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
}

test("installs and reads release files by version", () => {
  withStorage((storage) => {
    const installed = storage.installVersion("1.2.3", {
      "petriflow.schema.xsd": "<schema />",
      "elements/place.xsd": "<element />",
    });

    expect(installed).toBe(true);
    expect(storage.readVersionFile("1.2.3", "petriflow.schema.xsd")).toBe("<schema />");
    expect(storage.readVersionFile("1.2.3", "elements/place.xsd")).toBe("<element />");
    expect(new StorageService(storage.storagePath).hasVersion("1.2.3")).toBe(true);
  });
});

test("shares the default storage service across module reloads", async () => {
  const first = (await import("../../src/ts/services/petriflow/storage.service")).default;
  vi.resetModules();
  const reloaded = (await import("../../src/ts/services/petriflow/storage.service")).default;

  expect(reloaded).toBe(first);
});

test("installs files from a directory without changing binary contents", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "petriflow-storage-paths-"));
  try {
    const sourcePath = path.join(directory, "snapshot");
    const binaryPath = path.join(sourcePath, "assets", "binary.dat");
    const binary = Buffer.from([0xff, 0x00, 0x81]);
    mkdirSync(path.dirname(binaryPath), {recursive: true});
    writeFileSync(binaryPath, binary);
    const storage = new StorageService(path.join(directory, "storage"));

    expect(storage.installVersionFromDirectory("1.2.3", sourcePath, ["assets/binary.dat"])).toBe(true);
    expect(readFileSync(path.join(storage.storagePath, "1.2.3", "assets", "binary.dat"))).toEqual(binary);
    expect(storage.hasVersion("1.2.3")).toBe(true);
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test("rejects unsafe paths when installing from a directory", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "petriflow-storage-paths-"));
  try {
    const sourcePath = path.join(directory, "snapshot");
    mkdirSync(sourcePath);
    const storage = new StorageService(path.join(directory, "storage"));

    expect(() => storage.installVersionFromDirectory("1.2.3", sourcePath, ["../outside.dat"]))
      .toThrow(/Invalid release file path/);
    expect(storage.hasVersion("1.2.3")).toBe(false);
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test("replaces an installed release from a directory only when asked to", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "petriflow-storage-replace-"));
  try {
    const sourcePath = path.join(directory, "snapshot");
    mkdirSync(sourcePath);
    writeFileSync(path.join(sourcePath, "overview.md"), "new");
    const storage = new StorageService(path.join(directory, "storage"));
    storage.installVersion("1.2.3", {"overview.md": "old", "stale.txt": "stale"});

    expect(storage.installVersionFromDirectory("1.2.3", sourcePath, ["overview.md"])).toBe(false);
    expect(storage.readVersionFile("1.2.3", "overview.md")).toBe("old");

    expect(storage.installVersionFromDirectory("1.2.3", sourcePath, ["overview.md"], {replace: true})).toBe(true);
    expect(storage.readVersionFile("1.2.3", "overview.md")).toBe("new");
    expect(storage.readVersionFile("1.2.3", "stale.txt")).toBeUndefined();
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test("readVersionDigest returns the content hash of a directory install, and nothing for other installs", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "petriflow-storage-digest-"));
  try {
    const storage = new StorageService(path.join(directory, "storage"));
    const sourcePath = path.join(directory, "source");
    mkdirSync(sourcePath);
    writeFileSync(path.join(sourcePath, "overview.md"), "first");

    expect(storage.readVersionDigest("1.2.3")).toBeUndefined(); // not installed
    storage.installVersionFromDirectory("1.2.3", sourcePath, ["overview.md"], {replace: true});
    const first = storage.readVersionDigest("1.2.3");
    expect(first).toMatch(/^[0-9a-f]{64}$/);

    writeFileSync(path.join(sourcePath, "overview.md"), "second");
    storage.installVersionFromDirectory("1.2.3", sourcePath, ["overview.md"], {replace: true});
    expect(storage.readVersionDigest("1.2.3")).toMatch(/^[0-9a-f]{64}$/);
    expect(storage.readVersionDigest("1.2.3")).not.toBe(first);

    storage.installVersion("2.0.0", {"overview.md": "x"});
    expect(storage.readVersionDigest("2.0.0")).toBeUndefined(); // a release download has no digest
    expect(storage.readVersionDigest("not a version")).toBeUndefined();
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test("does not overwrite an installed release", () => {
  withStorage((storage) => {
    storage.installVersion("1.2.3", {"overview.md": "original"});

    const installed = storage.installVersion("1.2.3", {"overview.md": "replacement"});

    expect(installed).toBe(false);
    expect(storage.readVersionFile("1.2.3", "overview.md")).toBe("original");
  });
});

test("does not report an incomplete pre-existing directory as installed", () => {
  withStorage((storage) => {
    mkdirSync(path.join(storage.storagePath, "1.2.3"));

    expect(() => storage.installVersion("1.2.3", {"overview.md": "overview"}))
      .toThrow(/incomplete release directory/i);
    expect(storage.hasVersion("1.2.3")).toBe(false);
  });
});

test("lists files in a version directory", () => {
  withStorage((storage) => {
    storage.installVersion("1.2.3", {
      "examples/second.xml": "second",
      "examples/first.xml": "first",
      "elements/place.xsd": "place",
    });
    mkdirSync(path.join(storage.storagePath, "1.2.3", "examples", "nested"));

    expect(storage.listVersionFiles("1.2.3", "examples")).toEqual([
      path.join(storage.storagePath, "1.2.3", "examples", "first.xml"),
      path.join(storage.storagePath, "1.2.3", "examples", "nested"),
      path.join(storage.storagePath, "1.2.3", "examples", "second.xml"),
    ]);
    expect(storage.listVersionFiles("1.2.3", "missing")).toEqual([]);
  });
});

test("rejects unsafe version and file paths", () => {
  withStorage((storage) => {
    expect(() => storage.installVersion("../outside", {"file.txt": "bad"})).toThrow(/Invalid release version/);
    expect(() => storage.installVersion("1.2.3", {"../outside.txt": "bad"})).toThrow(/Invalid release file path/);
    expect(() => storage.readVersionFile("1.2.3", "../../outside.txt")).toThrow(/Invalid release file path/);
  });
});

test("installing an identical snapshot again leaves the stored copy untouched, a changed one replaces it", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "petriflow-storage-same-"));
  try {
    const sourcePath = path.join(directory, "snapshot");
    mkdirSync(sourcePath);
    writeFileSync(path.join(sourcePath, "overview.md"), "one");
    const storage = new StorageService(path.join(directory, "storage"));
    const installed = path.join(storage.storagePath, "1.2.3", "overview.md");

    expect(storage.installVersionFromDirectory("1.2.3", sourcePath, ["overview.md"], {replace: true})).toBe(true);
    const inode = statSync(installed).ino;
    expect(storage.installVersionFromDirectory("1.2.3", sourcePath, ["overview.md"], {replace: true})).toBe(false);
    expect(statSync(installed).ino).toBe(inode);

    writeFileSync(path.join(sourcePath, "overview.md"), "two");
    expect(storage.installVersionFromDirectory("1.2.3", sourcePath, ["overview.md"], {replace: true})).toBe(true);
    expect(storage.readVersionFile("1.2.3", "overview.md")).toBe("two");
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test("losing the install race to another process with the same content is not an error", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "petriflow-storage-race-"));
  try {
    const sourcePath = path.join(directory, "snapshot");
    mkdirSync(sourcePath);
    writeFileSync(path.join(sourcePath, "overview.md"), "same");
    const storagePath = path.join(directory, "storage");
    const storage = new StorageService(storagePath);
    const rival = new StorageService(storagePath);

    // The rival finishes its install between our "is it identical?" check and our rename.
    const realRename = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
      rival.installVersionFromDirectory("1.2.3", sourcePath, ["overview.md"], {replace: true});
      return realRename(from, to);
    });

    expect(storage.installVersionFromDirectory("1.2.3", sourcePath, ["overview.md"], {replace: true})).toBe(false);
    spy.mockRestore();
    expect(storage.readVersionFile("1.2.3", "overview.md")).toBe("same");
    expect(readdirSync(storagePath).filter(name => name.startsWith(".tmp-"))).toEqual([]);
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});
