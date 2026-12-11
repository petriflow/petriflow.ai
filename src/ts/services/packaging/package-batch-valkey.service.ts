import {randomUUID} from "node:crypto";
import type {Decoder, GlideString, Script} from "@valkey/valkey-glide";
import {generateAppManifest, type AppManifestMetadata} from "./app-manifest.service";
import {PackageError, parseManifestXml, type ProcessSource, type ProcessXmlFile} from "./app-packaging.service";
import type {Config} from "../core/config.service";
import {getLogger} from "../core/logger.service";
import {
  assertUploadIds,
  BATCH_NOT_FOUND,
  FailureLog,
  isValidBatchId,
  retryHints,
  type PackageBatchContent,
  type PackageBatchCreateInput,
  type PackageBatchInfo,
  type PackageBatchLimits,
  type PackageBatchListEntry,
  type PackageBatchStats,
  type PackageBatchStore,
} from "./package-batch.service";
import {SCRIPTS} from "./package-batch-valkey-scripts";
import {connectValkey} from "../core/valkey-connection";

/** Every key carries this hash tag, so all keys of the store live in one cluster slot and scripts may touch several. */
const HASH_TAG = "{petriflow}";
/**
 * Calls that carry process XML (up to PACKAGE_MAX_BYTES) get a client of their own with at least
 * VALKEY_PAYLOAD_TIMEOUT_MS (15 s by default): VALKEY_REQUEST_TIMEOUT_MS (500 ms by default) is meant for small commands,
 * and a 50 MiB add can exceed it on a busy pod while the server still applies it.
 */

/** The keys of one batch and of the store: `<prefix>:{petriflow}:batches`, `…:batch:<id>`, `…:batch:<id>:p`. */
export function batchKeys(keyPrefix: string, id: string) {
  const base = `${keyPrefix}:${HASH_TAG}:`;
  return {batches: `${base}batches`, batch: `${base}batch:${id}`, processes: `${base}batch:${id}:p`};
}

/**
 * The generated manifest grows by a constant plus the id for every process (ids need no XML escaping), so the
 * package-size check can run inside the server-side script: `fixed` is the manifest without processes.
 */
export function manifestOverhead(metadata: AppManifestMetadata): {fixed: number; perId: number} {
  const size = (processes: string[]) => Buffer.byteLength(generateAppManifest({...metadata, processes}), "utf8");
  const fixed = size([]);
  const probe = `${metadata.appId}/x`;
  return {fixed, perId: size([probe]) - fixed - probe.length};
}

type Reply = Array<string | number | Buffer | null>;

/** The part of the SDK client the store uses, so tests and both client kinds fit. */
interface ValkeyClient {
  invokeScript(script: Script, options?: {keys?: string[]; args?: GlideString[]; decoder?: Decoder}): Promise<unknown>;
  hget(key: string, field: string, options?: {decoder?: Decoder}): Promise<GlideString | null>;
  close(): void;
}

/** A script reply element as text; with the bytes decoder strings arrive as buffers. */
const text = (value: string | number | Uint8Array | null | undefined): string =>
  value === null || value === undefined ? "" : typeof value === "object" ? Buffer.from(value).toString("utf8") : String(value);

/** The SDK's TimeoutError, by name: the SDK is loaded lazily, so it cannot be imported for `instanceof`. */
const isTimeout = (error: unknown): boolean => (error as {name?: unknown} | undefined)?.name === "TimeoutError";

/** Error class name for logs; the message and stack are never logged (they can carry keys, and keys carry batch ids). */
const errorClass = (error: unknown): string => {
  const name = (error as {name?: unknown} | undefined)?.name;
  return typeof name === "string" ? name.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 60) || "Error" : "Error";
};

/**
 * `client` serves the small commands (500 ms by default); `payloadClient` serves the calls that carry XML and may be
 * the same object. A timeout on a payload call is ambiguous (the server may still apply it) and is settled by
 * looking at the batch on the same connection, where commands run in order.
 */
export class ValkeyBatchStore implements PackageBatchStore {
  private closed = false;
  private readonly failures = new FailureLog("package_batch_store_error", "package_batch_store_recovered");

  constructor(
    private readonly client: ValkeyClient,
    private readonly payloadClient: ValkeyClient,
    private readonly scripts: Record<keyof typeof SCRIPTS, Script>,
    private readonly bytesDecoder: Decoder,
    private readonly keyPrefix: string,
    private readonly limits: PackageBatchLimits,
  ) {}

  create(input: PackageBatchCreateInput): Promise<PackageBatchInfo> {
    const appId = input.manifest?.appId ?? input.metadata?.appId;
    if (!appId) {
      return Promise.reject(new PackageError("Packaging batch has no application id", 400));
    }
    const {fixed, perId} = input.manifest
      ? {fixed: input.manifest.content.length, perId: 0}
      : manifestOverhead(input.metadata!);

    return this.run(async () => {
      const id = randomUUID();
      const args = [
        id, appId, input.validationEnabled ? "1" : "0", input.clientKey ?? "", String(fixed), String(perId),
        input.manifest ? "0" : "1", input.metadata ? JSON.stringify(input.metadata) : "",
        input.manifest?.content ?? "",
        String(this.limits.maxBatches), String(this.limits.maxRetainedBytes), String(this.limits.maxBatchesPerClient),
      ];
      if (!input.manifest) {
        return this.expectInfo(await this.invoke("create", id, args), id);
      }
      try {
        return this.expectInfo(await this.invoke("create", id, args, undefined, this.payloadClient), id);
      } catch (error) {
        if (!isTimeout(error)) throw error;
        // Ambiguous: the batch exists when the script ran. If it did not (yet), the caller retries with a new id.
        const created = await this.peekOn(this.payloadClient, id, false);
        this.logAmbiguous("create", Boolean(created));
        if (created) return created;
        throw error;
      }
    });
  }

  get(id: string): Promise<PackageBatchInfo | undefined> {
    return this.peek(id, false);
  }

  touch(id: string): Promise<PackageBatchInfo | undefined> {
    return this.peek(id, true);
  }

  refresh(id: string): Promise<boolean> {
    if (!isValidBatchId(id)) {
      return Promise.resolve(false);
    }
    return this.run(async () => Number(await this.invoke("refresh", id, [id])) === 1);
  }

  addProcesses(id: string, files: ProcessXmlFile[]): Promise<PackageBatchInfo> {
    if (!isValidBatchId(id)) {
      return Promise.reject(new PackageError(BATCH_NOT_FOUND, 404));
    }
    return this.run(async () => {
      // The application id never changes, so reading it ahead of the atomic add is safe.
      const appId = await this.client.hget(batchKeys(this.keyPrefix, id).batch, "appId");
      if (appId === null) {
        throw new PackageError(BATCH_NOT_FOUND, 404);
      }
      assertUploadIds(files, text(appId));

      const args: Array<string | Buffer> = [
        id, String(this.limits.maxProcesses), String(this.limits.maxPackageBytes), String(this.limits.maxRetainedBytes),
      ];
      for (const file of files) {
        args.push(file.id, file.content);
      }
      try {
        return this.expectInfo(await this.invoke("add", id, args, undefined, this.payloadClient), id);
      } catch (error) {
        if (!isTimeout(error)) throw error;
        return this.settleTimedOutAdd(id, files, error);
      }
    });
  }

  /**
   * The add may have been applied although its reply did not arrive. Reading the batch on the same connection runs
   * after the add, so: all uploaded ids present = applied (success), otherwise it was not applied (retry later).
   * The script is all-or-nothing, so "some present" cannot come from our add.
   */
  private async settleTimedOutAdd(id: string, files: ProcessXmlFile[], timeout: unknown): Promise<PackageBatchInfo> {
    const content = await this.readOn(this.payloadClient, id);
    if (!content) {
      throw new PackageError(BATCH_NOT_FOUND, 404);
    }
    const present = new Set(content.processes.map(process => process.id));
    const applied = files.every(file => present.has(file.id));
    this.logAmbiguous("add", applied);
    if (!applied) {
      throw timeout;
    }
    const info = await this.peekOn(this.payloadClient, id, false);
    if (!info) {
      throw new PackageError(BATCH_NOT_FOUND, 404);
    }
    return info;
  }

  private logAmbiguous(operation: "create" | "add", applied: boolean): void {
    getLogger().warn({event: "package_batch_timeout_settled", operation, applied},
      "A Valkey packaging call timed out; its outcome was checked");
  }

  read(id: string): Promise<PackageBatchContent | undefined> {
    if (!isValidBatchId(id)) {
      return Promise.resolve(undefined);
    }
    return this.run(() => this.readOn(this.payloadClient, id));
  }

  /** The reply carries the uploaded manifest (payload), so it is read on the payload client. */
  private async readOn(client: ValkeyClient, id: string): Promise<PackageBatchContent | undefined> {
    const reply = await this.invoke("read", id, [id], this.bytesDecoder, client) as Reply;
    if (text(reply[0]) !== "OK") {
      return undefined;
    }
    const metadata = text(reply[1]);
    const manifest = reply[2] && Buffer.isBuffer(reply[2]) && reply[2].length > 0 ? parseManifestXml(reply[2]) : undefined;
    const processes: ProcessSource[] = [];
    for (let i = 3; i < reply.length; i += 2) {
      processes.push(this.source(id, text(reply[i]), Number(reply[i + 1])));
    }
    return {manifest, metadata: metadata ? JSON.parse(metadata) as AppManifestMetadata : undefined, processes};
  }

  delete(id: string): Promise<boolean> {
    if (!isValidBatchId(id)) {
      return Promise.resolve(false);
    }
    return this.run(async () => Number(await this.invoke("delete", id, [id])) === 1);
  }

  sweep(): Promise<number> {
    return this.run(async () => Number(await this.invoke("sweep", undefined, [])));
  }

  stats(): Promise<PackageBatchStats> {
    return this.run(async () => {
      const [openBatches, retainedBytes] = await this.invoke("stats", undefined, []) as Reply;
      return {openBatches: Number(openBatches), retainedBytes: Number(retainedBytes)};
    });
  }

  list(): Promise<PackageBatchListEntry[]> {
    return this.run(async () => {
      const reply = await this.invoke("list", undefined, []) as Reply;
      const entries: PackageBatchListEntry[] = [];
      for (let i = 0; i + 9 <= reply.length; i += 9) {
        const [id, ...fields] = reply.slice(i, i + 9).map(text);
        if (!isValidBatchId(id)) continue;
        entries.push({...this.toInfo(["OK", ...fields.slice(0, 7)], id), clientKey: fields[7] || undefined});
      }
      return entries.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const script of Object.values(this.scripts)) {
      script.release();
    }
    this.client.close();
    if (this.payloadClient !== this.client) this.payloadClient.close();
  }

  private peek(id: string, renew: boolean): Promise<PackageBatchInfo | undefined> {
    if (!isValidBatchId(id)) {
      return Promise.resolve(undefined);
    }
    return this.run(() => this.peekOn(this.client, id, renew));
  }

  private async peekOn(client: ValkeyClient, id: string, renew: boolean): Promise<PackageBatchInfo | undefined> {
    const reply = await this.invoke("peek", id, [id, renew ? "1" : "0"], undefined, client) as Reply;
    return text(reply[0]) === "OK" ? this.toInfo(reply, id) : undefined;
  }

  /** Lazy source: the bytes are fetched when the ZIP writer asks, one process at a time. */
  private source(id: string, processId: string, size: number): ProcessSource {
    const key = batchKeys(this.keyPrefix, id).processes;
    return {
      id: processId,
      size,
      chunks: () => this.chunks(key, processId),
    };
  }

  private async *chunks(key: string, processId: string): AsyncGenerator<Uint8Array> {
    const content = await this.run(() => this.payloadClient.hget(key, processId, {decoder: this.bytesDecoder}));
    if (content === null) {
      throw new PackageError(BATCH_NOT_FOUND, 404); // the batch ended while the package was being built
    }
    yield Buffer.isBuffer(content) ? content : Buffer.from(content);
  }

  private invoke(
    name: keyof typeof SCRIPTS, id: string | undefined, args: Array<string | Buffer>, decoder?: Decoder,
    client: ValkeyClient = this.client,
  ): Promise<unknown> {
    const keys = id ? batchKeys(this.keyPrefix, id) : batchKeys(this.keyPrefix, "");
    return client.invokeScript(this.scripts[name], {
      keys: id ? [keys.batches, keys.batch, keys.processes] : [keys.batches],
      args: [`${this.keyPrefix}:${HASH_TAG}:`, String(this.limits.idleTtlMs), String(this.limits.maxLifetimeMs), ...args],
      // Decoder.Bytes is the enum value 0, so test for undefined, not truthiness.
      ...(decoder !== undefined ? {decoder} : {}),
    });
  }

  private expectInfo(reply: unknown, id: string): PackageBatchInfo {
    const parts = reply as Reply;
    switch (text(parts[0])) {
      case "OK":
        return this.toInfo(parts, id);
      case "GONE":
        throw new PackageError(BATCH_NOT_FOUND, 404);
      case "DUP":
        throw new PackageError(`Duplicate process id: ${text(parts[1])}`, 409);
      case "COUNT":
        throw new PackageError("Application package exceeds the process limit", 413);
      case "BYTES":
        throw new PackageError("Application package exceeds the size limit", 413);
      case "BATCHES":
        throw new PackageError("Too many open packaging batches; retry later", 503, retryHints.full);
      case "QUOTA":
        throw new PackageError("Too many open packaging batches for this client; retry later", 429, retryHints.quota);
      case "FULL":
        throw new PackageError("Packaging storage is full; retry later", 503, retryHints.full);
      default:
        throw new Error(`Unexpected script reply: ${JSON.stringify(parts)}`);
    }
  }

  private toInfo(reply: Reply, id: string): PackageBatchInfo {
    const [, appId, validate, createdAt, touchedAt, count, bytes, manifestBytes] = reply.map(text);
    const created = Number(createdAt);
    const touched = Number(touchedAt);
    return {
      id,
      appId,
      validationEnabled: validate === "1",
      processCount: Number(count),
      retainedBytes: Number(bytes) + Number(manifestBytes),
      createdAt: created,
      updatedAt: touched,
      expiresAt: Math.min(touched + this.limits.idleTtlMs, created + this.limits.maxLifetimeMs),
    };
  }

  /** Every failure that is not already a PackageError (refused connection, timeout, script error) is a 503, never a crash. */
  private async run<T>(work: () => Promise<T>): Promise<T> {
    try {
      const result = await work();
      this.failures.ok();
      return result;
    } catch (error) {
      if (error instanceof PackageError) {
        throw error;
      }
      // The class only: SDK messages can embed the key, which embeds the batch id.
      this.failures.failed(errorClass(error), {errorClass: errorClass(error)}, "Valkey packaging batch store failed");
      throw new PackageError("Packaging storage is unavailable; retry later", 503, retryHints.unavailable);
    }
  }
}

/**
 * Connects to Valkey with the official SDK and returns the store. The SDK is a native module, loaded here and only
 * here, so a deployment without Valkey never loads it. A failed first connection rejects with a 503 PackageError;
 * once connected the SDK reconnects by itself and failing calls become 503 answers.
 */
const connectFailures = new FailureLog("package_batch_store_error", "package_batch_store_recovered");

export async function createValkeyBatchStore(
  config: Config["valkey"],
  limits: PackageBatchLimits,
): Promise<PackageBatchStore> {
  const glide = await import("@valkey/valkey-glide");
  const connect = (requestTimeoutMs?: number): Promise<ValkeyClient> => connectValkey(glide, config, requestTimeoutMs);

  let client: ValkeyClient;
  let payloadClient: ValkeyClient;
  try {
    client = await connect();
    const payloadTimeout = Math.max(config.requestTimeoutMs, config.payloadTimeoutMs);
    // One client is enough when the configured timeout is already generous.
    payloadClient = payloadTimeout === config.requestTimeoutMs
      ? client
      : await connect(payloadTimeout).catch(error => {
        client.close();
        throw error;
      });
  } catch (error) {
    // Every batch request retries the connection while Valkey is down: log the outage once. No batch id exists yet,
    // so the message (address, reason) is safe here.
    connectFailures.failed(errorClass(error), {err: error}, "Valkey connection failed");
    throw new PackageError("Packaging storage is unavailable; retry later", 503, retryHints.unavailable);
  }

  connectFailures.ok();
  const scripts = Object.fromEntries(
    Object.entries(SCRIPTS).map(([name, source]) => [name, new glide.Script(source)]),
  ) as Record<keyof typeof SCRIPTS, Script>;
  return new ValkeyBatchStore(client, payloadClient, scripts, glide.Decoder.Bytes, config.keyPrefix, limits);
}
