import {randomUUID} from "node:crypto";
import {createReadStream} from "node:fs";
import {link, mkdir, readdir, readFile, rename, rm, stat, unlink, utimes, writeFile} from "node:fs/promises";
import path from "node:path";
import type {AppManifestMetadata} from "./app-manifest.service";
import {PackageError, parseManifestXml, type ProcessSource, type ProcessXmlFile} from "./app-packaging.service";
import {getLogger} from "../core/logger.service";
import {
  assertUploadIds,
  BATCH_NOT_FOUND,
  FailureLog,
  isValidBatchId,
  projectedPackageBytes,
  retryHints,
  type PackageBatchContent,
  type PackageBatchCreateInput,
  type PackageBatchInfo,
  type PackageBatchLimits,
  type PackageBatchListEntry,
  type PackageBatchStats,
  type PackageBatchStore,
} from "./package-batch.service";

const READ_CHUNK_BYTES = 2 * 1024 * 1024;
/** A batch directory without a readable meta.json is a create in flight on some instance, or garbage, until this old. */
const ORPHAN_GRACE_MS = 60_000;
const META_FILE = "meta.json";
const MANIFEST_FILE = "manifest.xml";
const PROCESSES_DIR = "processes";
/** Lock key for every step that checks a store-wide limit (batch count, quotas, retained bytes) and then writes. */
const CAPACITY_LOCK = "capacity";

interface Meta {
  version: 1;
  appId: string;
  validationEnabled: boolean;
  createdAt: number;
  clientKey?: string;
  metadata?: AppManifestMetadata;
  manifestBytes: number;
}

interface Entry {
  id: string;
  dir: string;
  meta: Meta;
  /** meta.json mtime: the time of the last touch, which is what the idle window counts from. */
  touchedAt: number;
}

interface StoredProcess {
  local: string;
  size: number;
}

export interface FilesystemBatchStoreOptions {
  now?: () => number;
  createId?: () => string;
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** Never the error itself: its message and stack contain the path, and the path contains the batch id. */
function logStoreFailure(failures: FailureLog, error: unknown, message: string): void {
  const code = errorCode(error);
  const syscall = (error as NodeJS.ErrnoException | undefined)?.syscall;
  failures.failed(`${code}/${syscall}`, {code, syscall}, message);
}

function parseMeta(text: string): Meta | undefined {
  try {
    const value = JSON.parse(text) as Partial<Meta>;
    if (value.version === 1 && typeof value.appId === "string" && typeof value.createdAt === "number"
      && typeof value.validationEnabled === "boolean" && typeof value.manifestBytes === "number") {
      return value as Meta;
    }
  } catch {
    // damaged file: handled like a missing one
  }
  return undefined;
}

/** Joins segments under `base` and refuses any result that leaves it. */
function resolveInside(base: string, ...segments: string[]): string {
  const full = path.resolve(base, ...segments);
  if (full !== base && !full.startsWith(base + path.sep)) {
    throw new Error("Path escapes its base directory");
  }
  return full;
}

/**
 * Batches as directories: `<root>/<batchId>/meta.json`, `manifest.xml` (uploaded manifest only) and
 * `processes/<processId>.xml`. The disk is the only state, so batches survive a restart and instances sharing
 * a volume see each other's batches.
 *
 * shortcut: within one process every batch has its own lock and every global check (batch count, per-client quota,
 * retained bytes) runs under one store-wide lock together with its write, so those limits are exact; between instances
 * on a shared volume the global limits and per-client quotas are soft (concurrent requests on different instances can
 * each pass the check, so a race can exceed them by one request per instance), and the per-batch count/size checks are
 * verified after the write and rolled back. Use the Valkey store when that matters.
 * shortcut: global checks scan every batch directory; fine for the default of 10 batches, slow for thousands.
 */
export class FilesystemBatchStore implements PackageBatchStore {
  private readonly now: () => number;
  private readonly createId: () => string;
  private readonly tails = new Map<string, Promise<unknown>>();
  private ready?: Promise<void>;
  private readonly failures = new FailureLog("batch.store_error", "batch.store_recovered");

  constructor(
    private readonly root: string,
    private readonly limits: PackageBatchLimits,
    options: FilesystemBatchStoreOptions = {},
  ) {
    this.root = path.resolve(root);
    this.now = options.now ?? Date.now;
    this.createId = options.createId ?? randomUUID;
  }

  create(input: PackageBatchCreateInput): Promise<PackageBatchInfo> {
    const appId = input.manifest?.appId ?? input.metadata?.appId;
    if (!appId) {
      return Promise.reject(new PackageError("Packaging batch has no application id", 400));
    }

    return this.guarded(async () => {
      await this.sweepExpired();
      return this.serialize(CAPACITY_LOCK, async () => {
        const entries = await this.scan();
        if (entries.length >= this.limits.maxBatches) {
          throw new PackageError("Too many open packaging batches; retry later", 503, retryHints.full);
        }
        if (input.clientKey !== undefined && this.limits.maxBatchesPerClient > 0) {
          const held = entries.filter(entry => entry.meta.clientKey === input.clientKey).length;
          if (held >= this.limits.maxBatchesPerClient) {
            throw new PackageError("Too many open packaging batches for this client; retry later", 429, retryHints.quota);
          }
        }
        const manifestBytes = input.manifest?.content.length ?? 0;
        if (await this.retainedBytes(entries) + manifestBytes > this.limits.maxRetainedBytes) {
          throw new PackageError("Packaging storage is full; retry later", 503, retryHints.full);
        }

        const id = this.createId();
        const dir = this.dirOf(id);
        if (!dir) {
          throw new Error("Generated batch id is not a valid id");
        }
        const meta: Meta = {
          version: 1,
          appId,
          validationEnabled: input.validationEnabled ?? false,
          createdAt: this.now(),
          clientKey: input.clientKey,
          metadata: input.metadata,
          manifestBytes,
        };
        try {
          // Not recursive on purpose: on a read-only file system a recursive mkdir fails with ENOENT instead of EROFS,
          // which hides the real cause in the log. The root is made (again) just before.
          await mkdir(this.root, {recursive: true, mode: 0o700});
          await mkdir(dir, {mode: 0o700});
          await mkdir(path.join(dir, PROCESSES_DIR), {mode: 0o700});
          if (input.manifest) {
            await writeFile(resolveInside(dir, MANIFEST_FILE), input.manifest.content, {mode: 0o600});
          }
          // meta.json appears last and atomically: a directory without it is not a batch yet.
          const tmp = resolveInside(dir, `${META_FILE}.${randomUUID()}.tmp`);
          await writeFile(tmp, JSON.stringify(meta), {mode: 0o600});
          await rename(tmp, resolveInside(dir, META_FILE));
          await this.setTouched(dir, meta.createdAt);
        } catch (error) {
          await rm(dir, {recursive: true, force: true}).catch(() => undefined);
          throw error;
        }
        return this.info({id, dir, meta, touchedAt: meta.createdAt});
      });
    });
  }

  get(id: string): Promise<PackageBatchInfo | undefined> {
    return this.guarded(async () => {
      const entry = await this.live(id);
      return entry && this.info(entry);
    }, true);
  }

  touch(id: string): Promise<PackageBatchInfo | undefined> {
    return this.guarded(async () => {
      const entry = await this.live(id);
      if (!entry) {
        return undefined;
      }
      const touchedAt = this.now();
      await this.setTouched(entry.dir, touchedAt);
      return this.info({...entry, touchedAt});
    }, true);
  }

  refresh(id: string): Promise<boolean> {
    return this.guarded(async () => {
      const entry = await this.entry(id);
      if (!entry || this.pastLifetime(entry)) {
        return false;
      }
      await this.setTouched(entry.dir, this.now());
      return true;
    }, true);
  }

  addProcesses(id: string, files: ProcessXmlFile[]): Promise<PackageBatchInfo> {
    return this.guarded(async () => {
      await this.sweepExpired();
      return this.serialize(id, async () => {
        const entry = await this.live(id, true);
        if (!entry) {
          throw new PackageError(BATCH_NOT_FOUND, 404);
        }
        const {meta} = entry;
        assertUploadIds(files, meta.appId);

        const existing = await this.listProcesses(entry.dir);
        const existingIds = new Set(existing.map(process => `${meta.appId}/${process.local}`));
        for (const file of files) {
          if (existingIds.has(file.id)) {
            throw new PackageError(`Duplicate process id: ${file.id}`, 409);
          }
        }

        const addedBytes = files.reduce((sum, file) => sum + file.content.length, 0);
        this.assertWithinPackageLimits(meta, [...existingIds, ...files.map(file => file.id)],
          existing.length + files.length, existing.reduce((sum, process) => sum + process.size, 0) + addedBytes);
        // Store-wide lock: the retained-bytes check and the write are one step, so parallel adds to different
        // batches (and creates) cannot each pass the check and together exceed the cap.
        await this.serialize(CAPACITY_LOCK, async () => {
          if (await this.retainedBytes(await this.scan()) + addedBytes > this.limits.maxRetainedBytes) {
            throw new PackageError("Packaging storage is full; retry later", 503, retryHints.full);
          }

          const written: string[] = [];
          try {
            for (const file of files) {
              written.push(await this.writeProcess(entry.dir, meta.appId, file));
            }
            await this.afterWrite();
            // Another instance may have added files meanwhile: verify what is on disk now and undo ours when over.
            const after = await this.listProcesses(entry.dir);
            this.assertWithinPackageLimits(meta, after.map(process => `${meta.appId}/${process.local}`),
              after.length, after.reduce((sum, process) => sum + process.size, 0));
          } catch (error) {
            await Promise.all(written.map(file => unlink(file).catch(() => undefined)));
            throw error;
          }
        });

        const touchedAt = this.now();
        await this.setTouched(entry.dir, touchedAt);
        return this.info({...entry, touchedAt});
      });
    }, true);
  }

  read(id: string): Promise<PackageBatchContent | undefined> {
    return this.guarded(async () => {
      const entry = await this.live(id);
      if (!entry) {
        return undefined;
      }
      const {meta} = entry;
      const manifest = meta.manifestBytes > 0
        ? parseManifestXml(await readFile(resolveInside(entry.dir, MANIFEST_FILE)))
        : undefined;
      const processes = (await this.listProcesses(entry.dir)).map((process): ProcessSource => {
        const file = resolveInside(entry.dir, PROCESSES_DIR, `${process.local}.xml`);
        return {
          id: `${meta.appId}/${process.local}`,
          size: process.size,
          chunks: () => this.readChunks(file),
        };
      });
      return {manifest, metadata: meta.metadata, processes};
    }, true);
  }

  delete(id: string): Promise<boolean> {
    return this.guarded(() => {
      const dir = this.dirOf(id);
      if (!dir) {
        return Promise.resolve(false);
      }
      return this.serialize(id, async () => {
        const entry = await this.entry(id);
        if (!entry) {
          return false;
        }
        await rm(entry.dir, {recursive: true, force: true});
        return !this.expired(entry);
      });
    }, true);
  }

  sweep(): Promise<number> {
    return this.guarded(() => this.sweepExpired());
  }

  stats(): Promise<PackageBatchStats> {
    return this.guarded(async () => {
      const entries = await this.scan();
      return {openBatches: entries.length, retainedBytes: await this.retainedBytes(entries)};
    });
  }

  list(): Promise<PackageBatchListEntry[]> {
    return this.guarded(async () => {
      const entries = (await this.scan()).sort((a, b) => a.meta.createdAt - b.meta.createdAt || a.id.localeCompare(b.id));
      const listed = await Promise.all(entries.map(async (entry): Promise<PackageBatchListEntry | undefined> => {
        try {
          return {...await this.info(entry), clientKey: entry.meta.clientKey};
        } catch (error) {
          if (errorCode(error) === "ENOENT") return undefined; // removed by another instance while we were listing
          throw error;
        }
      }));
      return listed.filter((entry): entry is PackageBatchListEntry => entry !== undefined);
    });
  }

  async close(): Promise<void> {
    // Nothing is held open: the directory is the state.
  }

  /** Test seam: runs between writing the files and verifying the batch limits. */
  protected async afterWrite(): Promise<void> {}

  /**
   * Runs `work` after the root exists and expired batches left over from a previous run were removed.
   * Disk problems answer 503 and are logged, never thrown into the request as 500 or crashes.
   * `byId`: the call looks up one batch, so only there a vanished directory (ENOENT) means "not found"; the global
   * scans (create, stats, sweep) skip vanished entries themselves and treat any other ENOENT as a disk problem.
   */
  private async guarded<T>(work: () => Promise<T>, byId = false): Promise<T> {
    try {
      await this.initialize();
      const result = await work();
      this.failures.ok();
      return result;
    } catch (error) {
      if (error instanceof PackageError) {
        throw error;
      }
      if (byId && errorCode(error) === "ENOENT") {
        // The batch directory vanished under us (deleted, swept or expired on another instance).
        throw new PackageError(BATCH_NOT_FOUND, 404);
      }
      logStoreFailure(this.failures, error, "Packaging batch storage failed");
      throw new PackageError("Packaging storage is unavailable; retry later", 503, retryHints.unavailable);
    }
  }

  /** Creates the root and adopts still-valid directories (nothing to load: they are read on use) by removing expired ones. */
  private initialize(): Promise<void> {
    this.ready ??= (async () => {
      await mkdir(this.root, {recursive: true, mode: 0o700});
      await this.sweepExpired();
    })().catch(error => {
      this.ready = undefined;
      throw error;
    });
    return this.ready;
  }

  /** Runs jobs with the same key one after another (in this process). */
  private serialize<T>(key: string, job: () => Promise<T>): Promise<T> {
    const result = (this.tails.get(key) ?? Promise.resolve()).then(job);
    const tail = result.then(() => undefined, () => undefined);
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) {
        this.tails.delete(key);
      }
    });
    return result;
  }

  /** The directory of a batch id; undefined for anything that is not a UUID, so hostile ids never reach a path. */
  private dirOf(id: string): string | undefined {
    return isValidBatchId(id) ? resolveInside(this.root, id) : undefined;
  }

  private async readEntry(id: string, dir: string): Promise<Entry | undefined> {
    const file = resolveInside(dir, META_FILE);
    let text: string;
    let touchedAt: number;
    try {
      touchedAt = Math.round((await stat(file)).mtimeMs);
      text = await readFile(file, "utf8");
    } catch (error) {
      if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") {
        return undefined;
      }
      throw error;
    }
    const meta = parseMeta(text);
    if (!meta) {
      getLogger().warn({event: "batch.meta_damaged"}, "Ignoring packaging batch with a damaged meta.json");
      return undefined;
    }
    return {id, dir, meta, touchedAt};
  }

  /** The batch whether or not its idle window elapsed. */
  private async entry(id: string): Promise<Entry | undefined> {
    const dir = this.dirOf(id);
    return dir ? this.readEntry(id, dir) : undefined;
  }

  /** A live batch; an expired one is removed on the way. `locked`: the caller already holds the batch's lock. */
  private async live(id: string, locked = false): Promise<Entry | undefined> {
    const entry = await this.entry(id);
    if (!entry) {
      return undefined;
    }
    if (this.expired(entry)) {
      await (locked ? this.discardIfExpired(id) : this.removeIfExpired(id));
      return undefined;
    }
    return entry;
  }

  private pastLifetime(entry: Entry): boolean {
    return this.now() > entry.meta.createdAt + this.limits.maxLifetimeMs;
  }

  private expired(entry: Entry): boolean {
    return this.pastLifetime(entry) || this.now() > entry.touchedAt + this.limits.idleTtlMs;
  }

  private async setTouched(dir: string, at: number): Promise<void> {
    await utimes(resolveInside(dir, META_FILE), at / 1000, at / 1000);
  }

  /** Re-reads the batch under its lock, so a touch from another request or instance wins over a stale sweep. */
  private removeIfExpired(id: string): Promise<boolean> {
    return this.serialize(id, () => this.discardIfExpired(id));
  }

  private async discardIfExpired(id: string): Promise<boolean> {
    const entry = await this.entry(id);
    if (!entry || !this.expired(entry)) {
      return false;
    }
    await rm(entry.dir, {recursive: true, force: true});
    return true;
  }

  /** Every live batch. Foreign files and directories in the root are ignored. */
  private async scan(): Promise<Entry[]> {
    return (await this.scanAll()).entries.filter(entry => !this.expired(entry));
  }

  private async scanAll(): Promise<{entries: Entry[]; orphans: string[]}> {
    // A vanished root holds no batches; create() makes it again.
    const dirents = await readdir(this.root, {withFileTypes: true}).catch(error => {
      if (errorCode(error) === "ENOENT") return [];
      throw error;
    });
    const names = dirents
      .filter(dirent => dirent.isDirectory() && isValidBatchId(dirent.name))
      .map(dirent => dirent.name);
    const entries: Entry[] = [];
    const orphans: string[] = [];
    await Promise.all(names.map(async name => {
      const entry = await this.readEntry(name, resolveInside(this.root, name));
      if (entry) {
        entries.push(entry);
      } else {
        orphans.push(name);
      }
    }));
    return {entries, orphans};
  }

  private async sweepExpired(): Promise<number> {
    const {entries, orphans} = await this.scanAll();
    let removed = 0;
    for (const entry of entries) {
      if (this.expired(entry) && await this.removeIfExpired(entry.id)) {
        removed++;
      }
    }
    for (const name of orphans) {
      const dir = resolveInside(this.root, name);
      const modified = await stat(dir).then(info => info.mtimeMs, () => undefined);
      // Real clock on purpose: this age is about the file system, not about batch time.
      if (modified !== undefined && Date.now() - modified > ORPHAN_GRACE_MS) {
        await rm(dir, {recursive: true, force: true});
        removed++;
      }
    }
    return removed;
  }

  private async listProcesses(dir: string): Promise<StoredProcess[]> {
    const names = (await readdir(resolveInside(dir, PROCESSES_DIR))).filter(name => name.endsWith(".xml")).sort();
    const found = await Promise.all(names.map(async (name): Promise<StoredProcess | undefined> => {
      try {
        return {local: name.slice(0, -".xml".length), size: (await stat(resolveInside(dir, PROCESSES_DIR, name))).size};
      } catch (error) {
        if (errorCode(error) === "ENOENT") {
          return undefined; // rolled back by another writer while we were listing
        }
        throw error;
      }
    }));
    return found.filter((process): process is StoredProcess => process !== undefined);
  }

  private async measure(entry: Entry): Promise<{count: number; bytes: number}> {
    const processes = await this.listProcesses(entry.dir);
    return {count: processes.length, bytes: processes.reduce((sum, process) => sum + process.size, 0)};
  }

  private async retainedBytes(entries: Entry[]): Promise<number> {
    // A batch deleted or completed since the scan holds nothing any more.
    const sizes = await Promise.all(entries.map(async entry => {
      try {
        return (await this.measure(entry)).bytes + entry.meta.manifestBytes;
      } catch (error) {
        if (errorCode(error) === "ENOENT") return 0;
        throw error;
      }
    }));
    return sizes.reduce((sum, size) => sum + size, 0);
  }

  private assertWithinPackageLimits(meta: Meta, processIds: string[], count: number, processBytes: number): void {
    if (count > this.limits.maxProcesses) {
      throw new PackageError("Application package exceeds the process limit", 413);
    }
    if (projectedPackageBytes({manifestBytes: meta.manifestBytes, metadata: meta.metadata}, processIds, processBytes)
      > this.limits.maxPackageBytes) {
      throw new PackageError("Application package exceeds the size limit", 413);
    }
  }

  /**
   * Writes under a temp name, then `link`s it to the final name: link fails with EEXIST exactly like O_EXCL, so
   * a duplicate has one winner, and the final name never shows a half-written file.
   */
  private async writeProcess(dir: string, appId: string, file: ProcessXmlFile): Promise<string> {
    const local = file.id.slice(appId.length + 1); // assertUploadIds made sure the id is `<appId>/<safe segment>`
    const final = resolveInside(dir, PROCESSES_DIR, `${local}.xml`);
    const tmp = resolveInside(dir, PROCESSES_DIR, `.${randomUUID()}.tmp`);
    try {
      await writeFile(tmp, file.content, {flag: "wx", mode: 0o600});
      await link(tmp, final);
    } catch (error) {
      if (errorCode(error) === "EEXIST") {
        throw new PackageError(`Duplicate process id: ${file.id}`, 409);
      }
      throw error;
    } finally {
      await unlink(tmp).catch(() => undefined);
    }
    return final;
  }

  private async info(entry: Entry): Promise<PackageBatchInfo> {
    const {count, bytes} = await this.measure(entry);
    return {
      id: entry.id,
      appId: entry.meta.appId,
      validationEnabled: entry.meta.validationEnabled,
      processCount: count,
      retainedBytes: bytes + entry.meta.manifestBytes,
      createdAt: entry.meta.createdAt,
      updatedAt: entry.touchedAt,
      expiresAt: Math.min(entry.touchedAt + this.limits.idleTtlMs, entry.meta.createdAt + this.limits.maxLifetimeMs),
    };
  }

  private async *readChunks(file: string): AsyncGenerator<Uint8Array> {
    try {
      yield* createReadStream(file, {highWaterMark: READ_CHUNK_BYTES});
    } catch (error) {
      logStoreFailure(this.failures, error, "Reading a packaging batch file failed");
      throw new PackageError("Packaging storage is unavailable; retry later", 503, retryHints.unavailable);
    }
  }
}
