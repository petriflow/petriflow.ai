import {randomUUID} from "node:crypto";
import {generateAppManifest, type AppManifestMetadata} from "./app-manifest.service";
import {
  assertProcessBelongsToApp,
  PackageError,
  type ApplicationManifest,
  type ProcessSource,
  type ProcessXmlFile,
} from "./app-packaging.service";
import type {Config} from "../core/config.service";
import {getLogger} from "../core/logger.service";

/** Size, count and lifetime limits shared by every batch store implementation. */
export interface PackageBatchLimits {
  maxProcesses: number;
  maxPackageBytes: number;
  maxBatches: number;
  maxRetainedBytes: number;
  /** Idle window: a batch expires this long after its last touch. */
  idleTtlMs: number;
  /** Hard cap from creation, however often the batch is touched. */
  maxLifetimeMs: number;
  /** Open batches one client key may hold; 0 disables the quota. */
  maxBatchesPerClient: number;
}

export function batchLimitsFromConfig(packaging: Config["packaging"]): PackageBatchLimits {
  return {
    maxProcesses: packaging.maxProcesses,
    maxPackageBytes: packaging.maxPackageBytes,
    maxBatches: packaging.maxBatches,
    maxRetainedBytes: packaging.maxRetainedBytes,
    idleTtlMs: packaging.batchIdleTtlMs,
    maxLifetimeMs: packaging.batchMaxLifetimeMs,
    maxBatchesPerClient: packaging.maxBatchesPerClient,
  };
}

/** A live batch as callers see it; the bytes stay in the store until {@link PackageBatchStore.read}. */
export interface PackageBatchInfo {
  id: string;
  appId: string;
  validationEnabled: boolean;
  processCount: number;
  /** Bytes the batch holds: process files plus an uploaded manifest. */
  retainedBytes: number;
  createdAt: number;
  updatedAt: number;
  /** When the batch ends unless touched: the idle expiry, capped by the absolute lifetime. */
  expiresAt: number;
}

/** What is needed to build the ZIP; process bytes are read lazily so a large batch never sits in memory. */
export interface PackageBatchContent {
  manifest?: ApplicationManifest;
  metadata?: AppManifestMetadata;
  processes: ProcessSource[];
}

/** Initial manifest or metadata used when creating a batch. */
export interface PackageBatchCreateInput {
  manifest?: ApplicationManifest;
  metadata?: AppManifestMetadata;
  validationEnabled?: boolean;
  /** Identifies the caller (request IP) for the per-client batch quota. */
  clientKey?: string;
}

export interface PackageBatchStats {
  openBatches: number;
  retainedBytes: number;
}

/** A live batch as an operator listing sees it: {@link PackageBatchInfo} plus the client key that created it. Never shown raw. */
export interface PackageBatchListEntry extends PackageBatchInfo {
  clientKey?: string;
}

/**
 * Where packaging batches live. All stores fail with {@link PackageError}: 404 unknown/expired batch,
 * 409 duplicate process id, 413 limits, 429 per-client quota, 503 store full or storage unavailable.
 */
export interface PackageBatchStore {
  create(input: PackageBatchCreateInput): Promise<PackageBatchInfo>;
  /** A live batch, or undefined when unknown, malformed or expired. Does not renew the idle window. */
  get(id: string): Promise<PackageBatchInfo | undefined>;
  /** Like get, and renews the idle window (never beyond the absolute lifetime). */
  touch(id: string): Promise<PackageBatchInfo | undefined>;
  /**
   * Renews the idle window of a batch that was live at the start of a long upload, even when the idle window
   * elapsed meanwhile and no sweep removed it yet. The absolute lifetime still applies.
   */
  refresh(id: string): Promise<boolean>;
  /** Adds the files all-or-nothing after duplicate, count, size and storage checks. */
  addProcesses(id: string, files: ProcessXmlFile[]): Promise<PackageBatchInfo>;
  /** Content for building the ZIP, or undefined when the batch is not live. */
  read(id: string): Promise<PackageBatchContent | undefined>;
  /** True when a live batch was removed. */
  delete(id: string): Promise<boolean>;
  /** Removes expired batches; returns how many. */
  sweep(): Promise<number>;
  stats(): Promise<PackageBatchStats>;
  /** Every live batch, oldest first (for the admin API). Expired batches are not listed. */
  list(): Promise<PackageBatchListEntry[]>;
  /** Releases resources (timers, connections). Idempotent. */
  close(): Promise<void>;
}

/** Batch ids are UUIDs; anything else must never reach a file path. */
const BATCH_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isValidBatchId = (id: string): boolean => BATCH_ID_PATTERN.test(id);

/**
 * Logs a storage failure once when it starts (and again when its cause changes) and a recovery once when a call
 * succeeds again, so an outage costs two lines instead of one per request, metrics scrape and sweep.
 * Callers pass sanitized fields only: error messages and stacks of file/Valkey errors embed the batch id (a bearer capability).
 */
export class FailureLog {
  private cause: string | undefined;

  constructor(private readonly failedEvent: string, private readonly recoveredEvent: string) {}

  failed(cause: string, fields: Record<string, unknown>, message: string): void {
    if (this.cause === cause) return;
    this.cause = cause;
    getLogger().error({event: this.failedEvent, ...fields}, message);
  }

  ok(): void {
    if (this.cause === undefined) return;
    this.cause = undefined;
    getLogger().info({event: this.recoveredEvent}, "Packaging batch storage works again");
  }
}

export const BATCH_NOT_FOUND = "Packaging batch not found or expired";

/** Package bytes after adding files: the manifest that will be emitted (uploaded or generated) plus all processes. */
export function projectedPackageBytes(
  batch: {manifestBytes: number; metadata?: AppManifestMetadata},
  processIds: Iterable<string>,
  processBytes: number,
): number {
  if (!batch.metadata) {
    return batch.manifestBytes + processBytes;
  }
  const manifestXml = generateAppManifest({...batch.metadata, processes: [...processIds]});
  return processBytes + Buffer.byteLength(manifestXml, "utf8");
}

const MAX_PROCESS_ID_CHARS = 200;

/** Checks every file belongs to the batch's application and no id repeats within the upload. */
export function assertUploadIds(files: ProcessXmlFile[], appId: string): void {
  const seen = new Set<string>();
  for (const file of files) {
    // The id becomes a file name in the filesystem store; 255 bytes is the usual limit there.
    if (file.id.length > MAX_PROCESS_ID_CHARS) {
      throw new PackageError(`Process id exceeds ${MAX_PROCESS_ID_CHARS} characters`, 400);
    }
    assertProcessBelongsToApp(file.id, appId);
    if (seen.has(file.id)) {
      throw new PackageError(`Duplicate process id: ${file.id}`, 409);
    }
    seen.add(file.id);
  }
}

export const retryHints = {
  full: 30,
  quota: 30,
  unavailable: 5,
} as const;

interface MemoryBatch {
  id: string;
  createdAt: number;
  updatedAt: number;
  manifest?: ApplicationManifest;
  metadata?: AppManifestMetadata;
  appId: string;
  validationEnabled: boolean;
  clientKey?: string;
  processes: ProcessXmlFile[];
  totalBytes: number;
}

/** Clock and id overrides for tests. */
export interface MemoryBatchStoreOptions {
  now?: () => number;
  createId?: () => string;
}

/** Process-local batch storage on the heap. Lost on restart, not shared between instances: explicit opt-in or tests only. */
export class MemoryBatchStore implements PackageBatchStore {
  private readonly batches = new Map<string, MemoryBatch>();
  private readonly now: () => number;
  private readonly createId: () => string;
  private retainedBytes = 0;

  constructor(private readonly limits: PackageBatchLimits, options: MemoryBatchStoreOptions = {}) {
    this.now = options.now ?? Date.now;
    this.createId = options.createId ?? randomUUID;
  }

  async create(input: PackageBatchCreateInput): Promise<PackageBatchInfo> {
    const appId = input.manifest?.appId ?? input.metadata?.appId;
    if (!appId) {
      throw new PackageError("Packaging batch has no application id", 400);
    }

    this.removeExpired();
    if (this.batches.size >= this.limits.maxBatches) {
      throw new PackageError("Too many open packaging batches; retry later", 503, retryHints.full);
    }
    if (input.clientKey !== undefined && this.limits.maxBatchesPerClient > 0) {
      const held = [...this.batches.values()].filter(batch => batch.clientKey === input.clientKey).length;
      if (held >= this.limits.maxBatchesPerClient) {
        throw new PackageError("Too many open packaging batches for this client; retry later", 429, retryHints.quota);
      }
    }

    const manifestBytes = input.manifest?.content.length ?? 0;
    if (this.retainedBytes + manifestBytes > this.limits.maxRetainedBytes) {
      throw new PackageError("Packaging storage is full; retry later", 503, retryHints.full);
    }

    const now = this.now();
    const batch: MemoryBatch = {
      id: this.createId(),
      createdAt: now,
      updatedAt: now,
      manifest: input.manifest,
      metadata: input.metadata,
      appId,
      validationEnabled: input.validationEnabled ?? false,
      clientKey: input.clientKey,
      processes: [],
      totalBytes: 0,
    };
    this.batches.set(batch.id, batch);
    this.retainedBytes += manifestBytes;
    return this.info(batch);
  }

  async get(id: string): Promise<PackageBatchInfo | undefined> {
    const batch = this.live(id);
    return batch && this.info(batch);
  }

  async touch(id: string): Promise<PackageBatchInfo | undefined> {
    const batch = this.live(id);
    if (!batch) {
      return undefined;
    }
    batch.updatedAt = this.now();
    return this.info(batch);
  }

  async refresh(id: string): Promise<boolean> {
    const batch = this.batches.get(id);
    if (!batch || this.pastLifetime(batch)) {
      return false;
    }
    batch.updatedAt = this.now();
    return true;
  }

  async addProcesses(id: string, files: ProcessXmlFile[]): Promise<PackageBatchInfo> {
    const batch = this.live(id);
    if (!batch) {
      throw new PackageError(BATCH_NOT_FOUND, 404);
    }

    assertUploadIds(files, batch.appId);
    const existing = new Set(batch.processes.map(process => process.id));
    for (const file of files) {
      if (existing.has(file.id)) {
        throw new PackageError(`Duplicate process id: ${file.id}`, 409);
      }
    }

    const addedBytes = files.reduce((sum, file) => sum + file.content.length, 0);
    if (batch.processes.length + files.length > this.limits.maxProcesses) {
      throw new PackageError("Application package exceeds the process limit", 413);
    }
    const ids = [...existing, ...files.map(file => file.id)];
    const manifestBytes = batch.manifest?.content.length ?? 0;
    if (projectedPackageBytes({manifestBytes, metadata: batch.metadata}, ids, batch.totalBytes + addedBytes)
      > this.limits.maxPackageBytes) {
      throw new PackageError("Application package exceeds the size limit", 413);
    }
    this.removeExpired();
    if (this.retainedBytes + addedBytes > this.limits.maxRetainedBytes) {
      throw new PackageError("Packaging storage is full; retry later", 503, retryHints.full);
    }

    batch.processes.push(...files);
    batch.totalBytes += addedBytes;
    batch.updatedAt = this.now();
    this.retainedBytes += addedBytes;
    return this.info(batch);
  }

  async read(id: string): Promise<PackageBatchContent | undefined> {
    const batch = this.live(id);
    if (!batch) {
      return undefined;
    }
    return {
      manifest: batch.manifest,
      metadata: batch.metadata,
      processes: batch.processes.map(process => ({
        id: process.id,
        size: process.content.length,
        chunks: async function* () { yield process.content; },
      })),
    };
  }

  async delete(id: string): Promise<boolean> {
    const batch = this.batches.get(id);
    if (!batch) {
      return false;
    }
    this.remove(batch);
    return !this.expired(batch);
  }

  async sweep(): Promise<number> {
    return this.removeExpired();
  }

  async stats(): Promise<PackageBatchStats> {
    this.removeExpired();
    return {openBatches: this.batches.size, retainedBytes: this.retainedBytes};
  }

  async list(): Promise<PackageBatchListEntry[]> {
    this.removeExpired();
    return [...this.batches.values()]
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(batch => ({...this.info(batch), clientKey: batch.clientKey}));
  }

  async close(): Promise<void> {
    this.batches.clear();
    this.retainedBytes = 0;
  }

  private info(batch: MemoryBatch): PackageBatchInfo {
    return {
      id: batch.id,
      appId: batch.appId,
      validationEnabled: batch.validationEnabled,
      processCount: batch.processes.length,
      retainedBytes: this.retained(batch),
      createdAt: batch.createdAt,
      updatedAt: batch.updatedAt,
      expiresAt: Math.min(batch.updatedAt + this.limits.idleTtlMs, batch.createdAt + this.limits.maxLifetimeMs),
    };
  }

  private live(id: string): MemoryBatch | undefined {
    const batch = this.batches.get(id);
    if (batch && this.expired(batch)) {
      this.remove(batch);
      return undefined;
    }
    return batch;
  }

  private remove(batch: MemoryBatch): void {
    this.batches.delete(batch.id);
    this.retainedBytes -= this.retained(batch);
  }

  private removeExpired(): number {
    let removed = 0;
    for (const batch of [...this.batches.values()]) {
      if (this.expired(batch)) {
        this.remove(batch);
        removed++;
      }
    }
    return removed;
  }

  private retained(batch: MemoryBatch): number {
    return batch.totalBytes + (batch.manifest?.content.length ?? 0);
  }

  private pastLifetime(batch: MemoryBatch): boolean {
    return this.now() > batch.createdAt + this.limits.maxLifetimeMs;
  }

  private expired(batch: MemoryBatch): boolean {
    return this.pastLifetime(batch) || this.now() > batch.updatedAt + this.limits.idleTtlMs;
  }
}
