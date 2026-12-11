import type {FastifyInstance, FastifyReply, FastifyRequest} from "fastify";
import fastifyMultipart from "@fastify/multipart";
import {findIllegalXmlField, type AppManifestMetadata} from "../services/packaging/app-manifest.service";
import {
  assertProcessBelongsToApp,
  buildApplicationPackage,
  getPackageLimits,
  yieldToEventLoop,
  PackageError,
  packageRejectionReason,
  type PackageRejectionReason,
  parseManifestXml,
  parseProcessXml,
  type ApplicationManifest,
  type ProcessXmlFile,
} from "../services/packaging/app-packaging.service";
import {getControlPlane} from "../services/admin/admin-state.service";
import {getConfig, type Config} from "../services/core/config.service";
import {GroovyBudget} from "../services/validation/groovy-budget";
import {getLogger} from "../services/core/logger.service";
import {clientKeyOf} from "../services/packaging/client-key";
import {isValidSegment} from "../services/core/process-identifier";
import {createBatchStore} from "../services/packaging/package-batch-factory";
import {setPackagingHandle} from "../services/packaging/packaging-handle.service";
import {
  BATCH_NOT_FOUND,
  FailureLog,
  isValidBatchId,
  type PackageBatchInfo,
  type PackageBatchStore,
} from "../services/packaging/package-batch.service";
import {recordPackageBytes, recordPackageRejected, setMetricSources} from "../telemetry/metrics";
import validationService, {MAX_VALIDATED_XML_BYTES, type ValidationResult} from "../services/validation/validation.service";
import {isValidationUnavailableError} from "../services/validation/validation-errors";
import petriflowVersionService from "../services/petriflow/petriflow-version.service";

/** What the route hands to the validator for each process. */
export interface ProcessValidationOptions {
  appId?: string;
  source?: "package";
  /** Aborted when the client disconnects. */
  signal?: AbortSignal;
  /** Groovy characters left for the whole request (one-shot) or batch. */
  budget?: GroovyBudget;
}

export type ValidateProcess = (xml: string, options: ProcessValidationOptions) => Promise<ValidationResult>;

/** Every value defaults to the environment configuration; tests inject overrides. */
export interface ApplicationPackageRouteOptions {
  maxFileBytes?: number;
  maxFilesPerRequest?: number;
  maxPackageBytes?: number;
  maxProcesses?: number;
  maxFieldBytes?: number;
  maxBatches?: number;
  maxRetainedBytes?: number;
  /** Requests that may buffer an upload at once; each can hold up to `maxPackageBytes` in memory. */
  maxConcurrentUploads?: number;
  /** Concurrent uploads per client IP; 0 disables. */
  maxUploadsPerClient?: number;
  /** Open batches per client IP; 0 disables. */
  maxBatchesPerClient?: number;
  batchIdleTtlMs?: number;
  batchMaxLifetimeMs?: number;
  /** A multipart read that takes longer is aborted with 408. */
  requestTimeoutMs?: number;
  /** A response that has not been fully written this long after the handler finished is cut off; its slots are freed. */
  responseTimeoutMs?: number;
  /** Groovy characters one one-shot request or one batch may validate. */
  maxRequestChars?: number;
  /** Origins that may call /applications/* from a browser; empty = no CORS. */
  corsOrigins?: string[];
  batchStore?: Config["packaging"]["batchStore"];
  batchDir?: string;
  sweepIntervalMs?: number;
  validateProcess?: ValidateProcess;
}

interface UploadedFile {
  filename: string;
  content: Buffer;
}

interface UploadedForm {
  fields: Record<string, string>;
  files: UploadedFile[];
}

interface ResolvedSource {
  manifest?: ApplicationManifest;
  metadata?: AppManifestMetadata;
  processFiles: UploadedFile[];
}

const MANIFEST_FILENAME = "manifest.xml";
const RETRY_AFTER_UPLOAD_SECONDS = 5;
const STORE_UNAVAILABLE = "Packaging storage is unavailable; retry later";

function isManifestFile(filename: string): boolean {
  const base = filename.replace(/\\/g, "/").split("/").pop() ?? "";
  return base.toLowerCase() === MANIFEST_FILENAME;
}

const elapsedMs = (started: number) => Math.round((performance.now() - started) * 100) / 100;

const clientGone = () => new PackageError("Client closed the request", 499);

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw clientGone();
  }
}

/**
 * Reads the multipart body within `deadlineMs`. When the deadline or the client's disconnect comes first, the
 * collected buffers are dropped right away and the read is abandoned: a trickling upload must not hold memory.
 */
async function readForm(
  request: FastifyRequest,
  limits: {maxPackageBytes: number; maxFieldBytes: number},
  signal: AbortSignal,
  deadlineMs: number,
): Promise<UploadedForm> {
  const form: UploadedForm = {fields: {}, files: []};
  let totalBytes = 0;
  let stopped = false;

  const consume = async () => {
    for await (const part of request.parts()) {
      if (stopped) {
        return;
      }
      if (part.type === "file") {
        const content = await part.toBuffer();
        if (stopped) {
          return;
        }
        totalBytes += content.length;
        if (totalBytes > limits.maxPackageBytes) {
          throw new PackageError("Application package exceeds the size limit", 413);
        }
        form.files.push({filename: part.filename ?? "", content});
      } else {
        if (part.valueTruncated) {
          throw new PackageError(`Field ${part.fieldname} exceeds the ${limits.maxFieldBytes}-byte limit`, 413);
        }
        form.fields[part.fieldname] = String(part.value);
      }
    }
  };

  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new PackageError("The upload took too long; retry with a faster connection or fewer files", 408)), deadlineMs);
  });
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(clientGone());
    signal.addEventListener("abort", onAbort, {once: true});
  });
  // busboy reports a client's broken body (bad or missing boundary, cut short) as a plain Error without a status.
  const reading = consume().catch((error: unknown) => {
    if (error instanceof PackageError || typeof (error as {statusCode?: unknown})?.statusCode === "number") {
      throw error;
    }
    if (signal.aborted) {
      throw clientGone();
    }
    request.log.debug({err: error}, "Multipart body could not be parsed");
    throw new PackageError("Malformed multipart request", 400);
  });
  // Whichever promise loses the race must not become an unhandled rejection later.
  for (const promise of [deadline, aborted, reading]) {
    promise.catch(() => undefined);
  }

  try {
    throwIfAborted(signal);
    await Promise.race([reading, deadline, aborted]);
  } catch (error) {
    form.files.length = 0;
    throw error;
  } finally {
    stopped = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort!);
  }

  return form;
}

function requiredField(fields: Record<string, string>, name: string): string {
  const value = fields[name]?.trim();
  if (!value) {
    throw new PackageError(`Missing required field: ${name}`, 400);
  }
  return value;
}

function optionalField(fields: Record<string, string>, name: string): string | undefined {
  return fields[name]?.trim() || undefined;
}

function metadataFromFields(fields: Record<string, string>): AppManifestMetadata {
  const appId = requiredField(fields, "appId");
  if (!isValidSegment(appId)) {
    throw new PackageError(`Application id "${appId}" is not valid`, 400);
  }
  // They end up in manifest.xml, which must stay well-formed.
  const illegal = findIllegalXmlField(fields);
  if (illegal) {
    throw new PackageError(`Field ${illegal} contains characters that are not allowed in XML`, 400);
  }

  return {
    appId,
    name: requiredField(fields, "name"),
    version: requiredField(fields, "version"),
    description: optionalField(fields, "description"),
    author: optionalField(fields, "author"),
    title: optionalField(fields, "title"),
  };
}

function parseValidateFlag(fields: Record<string, string>): boolean {
  const value = fields.validate?.trim();
  if (!value) {
    return false;
  }
  if (value === "true") {
    return true;
  }
  if (value === "false") {
    return false;
  }
  throw new PackageError("validate must be true or false", 400);
}

function resolveSource(form: UploadedForm, allowProcesses: boolean, maxProcesses: number): ResolvedSource {
  const manifests = form.files.filter(file => isManifestFile(file.filename));
  if (manifests.length > 1) {
    throw new PackageError("Only one manifest.xml may be uploaded", 400);
  }

  const processFiles = form.files.filter(file => !isManifestFile(file.filename));
  if (!allowProcesses && processFiles.length > 0) {
    throw new PackageError("Send process files to the batch processes endpoint", 400);
  }

  if (manifests.length === 1) {
    return {manifest: parseManifestXml(manifests[0].content, maxProcesses), processFiles};
  }

  return {metadata: metadataFromFields(form.fields), processFiles};
}

/** Parsing a 5 MiB file blocks for ~100 ms, so other requests get a turn between files. */
async function parseProcesses(files: UploadedFile[]): Promise<ProcessXmlFile[]> {
  const processes: ProcessXmlFile[] = [];
  for (const file of files) {
    processes.push(parseProcessXml(file.filename, file.content));
    await yieldToEventLoop();
  }
  return processes;
}

/** Aggregated result of validating the uploaded processes. */
interface ProcessValidationReport {
  invalid: boolean;
  issues: Array<Record<string, unknown>>;
}

/** Validates processes and collects issues; an unavailable validator is a 503, never an "invalid" verdict. */
async function validateProcesses(
  processes: ProcessXmlFile[],
  validateProcess: ValidateProcess,
  context: {appId?: string; signal: AbortSignal; budget: GroovyBudget},
): Promise<ProcessValidationReport> {
  const issues: Array<Record<string, unknown>> = [];
  let invalid = false;

  for (const process of processes) {
    throwIfAborted(context.signal);
    if (process.content.length > MAX_VALIDATED_XML_BYTES) {
      // Validation blocks the event loop for seconds on a document this size; the validate_process tool refuses it too.
      invalid = true;
      issues.push({
        filename: process.name, id: process.id, rule: "xml", severity: "error",
        message: `${process.name} is larger than 1 MiB and cannot be validated. Upload it without validate=true, or validate it separately.`,
      });
      continue;
    }
    let result: ValidationResult;
    try {
      result = await validateProcess(process.content.toString("utf8"), {
        appId: context.appId,
        source: "package",
        signal: context.signal,
        budget: context.budget,
      });
    } catch (error) {
      throwIfAborted(context.signal);
      // By name, not instanceof: the xmcp adapter bundle holds its own copy of the error class (AGENTS.md, two graphs).
      if (isValidationUnavailableError(error)) {
        throw new PackageError(error.message, 503, error.retryAfterSeconds, "validation_unavailable");
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new PackageError(`Process validation is unavailable for ${process.name}: ${message}`, 503, undefined, "validation_unavailable");
    }

    if (!result.valid) {
      invalid = true;
    }
    for (const issue of result.issues) {
      issues.push({filename: process.name, id: process.id, ...issue});
    }
  }

  return {invalid, issues};
}

function sendZip(reply: FastifyReply, archive: Buffer, appId?: string) {
  const name = appId?.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "application";
  return reply
    .type("application/zip")
    .header("Content-Disposition", `attachment; filename="${name}.zip"`)
    .send(archive);
}

function logRejected(reply: FastifyReply, reason: PackageRejectionReason, status: number): void {
  recordPackageRejected(reason);
  reply.request.log.warn({event: "package.rejected", reason, status}, "Packaging request rejected");
}

function sendError(reply: FastifyReply, error: unknown) {
  if (error instanceof PackageError) {
    logRejected(reply, packageRejectionReason(error), error.statusCode);
    if (error.retryAfterSeconds !== undefined) {
      reply.header("Retry-After", String(error.retryAfterSeconds));
    }
    if (error.statusCode === 408) {
      // The rest of the body may still be on its way; do not keep the connection for it.
      reply.header("Connection", "close");
    }
    return reply.code(error.statusCode).send({
      status: error.statusCode === 404 ? "not_found" : "error",
      error: error.message,
    });
  }

  const statusCode = (error as { statusCode?: number })?.statusCode;
  if (typeof statusCode === "number" && statusCode >= 400 && statusCode < 500) {
    logRejected(reply, "invalid", statusCode);
    return reply.code(statusCode).send({
      status: "error",
      error: (error as Error).message,
    });
  }

  throw error;
}

function batchResponse(batch: PackageBatchInfo) {
  return {
    batchId: batch.id,
    processCount: batch.processCount,
    validate: batch.validationEnabled,
    expiresAt: new Date(batch.expiresAt).toISOString(),
  };
}

/** Everything a handler needs from the request it serves. */
interface RequestContext {
  request: FastifyRequest;
  reply: FastifyReply;
  /** Aborted when the client disconnects before the answer is sent. */
  signal: AbortSignal;
  clientKey: string;
}

/**
 * Registers the application packaging HTTP endpoints. Batches live in the configured store
 * (filesystem by default, Valkey when configured); the store is built on the first batch request, so a
 * slow or unreachable Valkey never delays startup and never affects one-shot packaging.
 */
export function registerApplicationPackageRoutes(
  app: FastifyInstance,
  store?: PackageBatchStore,
  options: ApplicationPackageRouteOptions = {},
): void {
  const config = getPackageLimits();
  const limits = {
    maxFileBytes: options.maxFileBytes ?? config.maxFileBytes,
    maxFilesPerRequest: options.maxFilesPerRequest ?? config.maxFilesPerRequest,
    maxProcesses: options.maxProcesses ?? config.maxProcesses,
    maxPackageBytes: options.maxPackageBytes ?? config.maxPackageBytes,
    maxFieldBytes: options.maxFieldBytes ?? config.maxFieldBytes,
    maxBatches: options.maxBatches ?? config.maxBatches,
    maxRetainedBytes: options.maxRetainedBytes ?? config.maxRetainedBytes,
    maxConcurrentUploads: options.maxConcurrentUploads ?? config.maxConcurrentUploads,
    maxUploadsPerClient: options.maxUploadsPerClient ?? config.maxUploadsPerClient,
    maxBatchesPerClient: options.maxBatchesPerClient ?? config.maxBatchesPerClient,
    idleTtlMs: options.batchIdleTtlMs ?? config.batchIdleTtlMs,
    maxLifetimeMs: options.batchMaxLifetimeMs ?? config.batchMaxLifetimeMs,
    requestTimeoutMs: options.requestTimeoutMs ?? config.requestTimeoutMs,
    // Wall-clock limit for writing the answer to a slow reader (PACKAGE_RESPONSE_TIMEOUT_MS); until it is written the
    // upload slots stay taken, so held archives are bounded by them.
    responseTimeoutMs: options.responseTimeoutMs ?? getConfig().packaging.responseTimeoutMs,
    maxRequestChars: options.maxRequestChars ?? getConfig().groovy.maxRequestChars,
  };
  const corsOrigins = new Set(options.corsOrigins ?? getConfig().http.corsPackagingOrigins);
  const validateProcess: ValidateProcess = options.validateProcess ??
    ((xml, validation) => validationService.validate(xml, petriflowVersionService.getLatestVersion(), validation));

  // Outages are logged when they start and end, not once per request or sweep tick.
  const startFailures = new FailureLog("batch.store_unavailable", "batch.store_started");
  const sweepFailures = new FailureLog("batch.sweep_failed", "batch.sweep_recovered");
  const failureClass = (error: unknown) => error instanceof Error ? error.name : "Error";

  // The store is built lazily and a failed build is retried by the next batch request.
  let storePromise: Promise<PackageBatchStore> | undefined = store && Promise.resolve(store);
  const getStore = (): Promise<PackageBatchStore> => {
    storePromise ??= createBatchStore(
      {
        packaging: {
          ...config,
          batchStore: options.batchStore ?? config.batchStore,
          batchDir: options.batchDir ?? config.batchDir,
        },
        valkey: getConfig().valkey,
      },
      // `limits` already holds the store's seven fields under the same names (tests override them there).
      limits,
    ).then(created => {
      startFailures.ok();
      return created;
    }, error => {
      storePromise = undefined;
      // No batch exists yet, so the error itself (connection, import) is safe to log.
      startFailures.failed(failureClass(error), {err: error}, "Packaging batch store could not start");
      throw new PackageError(STORE_UNAVAILABLE, 503, RETRY_AFTER_UPLOAD_SECONDS, "store");
    });
    return storePromise;
  };

  setPackagingHandle({
    getStore,
    peekStore: async () => storePromise ? await storePromise.catch(() => undefined) : undefined,
  });

  // One Groovy budget per batch, kept in this process; entries go when their batch ends (see the sweep below).
  const batchBudgets = new Map<string, GroovyBudget>();
  const budgetFor = (batchId: string) => {
    let budget = batchBudgets.get(batchId);
    if (!budget) {
      budget = new GroovyBudget(limits.maxRequestChars);
      batchBudgets.set(batchId, budget);
    }
    return budget;
  };

  app.register(fastifyMultipart, {
    limits: {
      fileSize: limits.maxFileBytes,
      files: limits.maxFilesPerRequest,
      fields: 10,
      fieldSize: limits.maxFieldBytes,
      parts: limits.maxFilesPerRequest + 10,
    },
  });

  app.addHook("onRequest", async (request, reply) => {
    if (!request.url.startsWith("/applications/")) {
      return;
    }
    reply.header("Cache-Control", "no-store");
    if (corsOrigins.size > 0) {
      reply.header("Vary", "Origin");
      const origin = request.headers.origin;
      if (origin && corsOrigins.has(origin)) {
        reply.header("Access-Control-Allow-Origin", origin);
        reply.header("Access-Control-Expose-Headers", "Content-Disposition, Retry-After");
      }
    }
  });
  if (corsOrigins.size > 0) {
    app.options("/applications/*", async (request, reply) => {
      const origin = request.headers.origin;
      if (origin && corsOrigins.has(origin)) {
        reply
          .header("Access-Control-Allow-Methods", "POST, DELETE, OPTIONS")
          .header("Access-Control-Allow-Headers", "Content-Type")
          .header("Access-Control-Max-Age", "600");
      }
      return reply.code(204).send();
    });
  }

  const sweepIntervalMs = options.sweepIntervalMs ?? 60_000;
  if (sweepIntervalMs > 0) {
    const timer = setInterval(() => {
      // The sweep never creates the store: without batch traffic there is nothing to sweep.
      void storePromise?.then(async batchStore => {
        const expired = await batchStore.sweep();
        if (expired > 0) app.log.info({event: "batch.expired", count: expired}, "Expired packaging batches removed");
        for (const id of [...batchBudgets.keys()]) {
          if (!await batchStore.get(id)) {
            batchBudgets.delete(id);
          }
        }
        sweepFailures.ok();
      }).catch(error => {
        // The store logged the details (without ids); this says that the sweep is not running.
        sweepFailures.failed(failureClass(error), {errorClass: failureClass(error)}, "Packaging batch sweep failed");
      });
    }, sweepIntervalMs);
    timer.unref();
    app.addHook("onClose", () => {
      clearInterval(timer);
    });
  }
  app.addHook("onClose", async () => {
    const batchStore = await storePromise?.catch(() => undefined);
    await batchStore?.close();
  });

  // Uploads are buffered in memory, so the number of requests doing that at once is capped, per client too.
  // A slot is held until the answer has been written (or the client is gone): a ZIP queued for a slow reader is
  // still memory, so releasing when the handler returns would let a paused reader hold archives for free.
  let activeUploads = 0;
  setMetricSources({
    uploadsActive: () => activeUploads,
    // The store is built on the first batch request; until then nothing of this process is held (0, not absent, for dashboards).
    batches: async () => storePromise ? (await storePromise).stats() : {openBatches: 0, retainedBytes: 0},
  });
  const uploadsByClient = new Map<string, number>();
  const limited = (handler: (context: RequestContext) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      // Operator maintenance (admin API): turned away before a slot is taken or a byte of the upload is read.
      if (getControlPlane().maintenance().packaging) {
        logRejected(reply, "maintenance", 503);
        return reply.code(503).header("Retry-After", "30").send({
          status: "error",
          error: "Packaging is in maintenance; retry later",
        });
      }
      const clientKey = clientKeyOf(request.ip);
      if (activeUploads >= limits.maxConcurrentUploads) {
        logRejected(reply, "busy", 503);
        return reply.code(503).header("Retry-After", String(RETRY_AFTER_UPLOAD_SECONDS)).send({
          status: "error",
          error: "Too many uploads in progress; retry later",
        });
      }
      const clientUploads = uploadsByClient.get(clientKey) ?? 0;
      if (limits.maxUploadsPerClient > 0 && clientUploads >= limits.maxUploadsPerClient) {
        logRejected(reply, "quota", 429);
        return reply.code(429).header("Retry-After", String(RETRY_AFTER_UPLOAD_SECONDS)).send({
          status: "error",
          error: "Too many uploads in progress for this client; retry later",
        });
      }

      activeUploads++;
      uploadsByClient.set(clientKey, clientUploads + 1);
      const controller = new AbortController();
      let responseTimer: NodeJS.Timeout | undefined;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        clearTimeout(responseTimer);
        reply.raw.off("close", onClose);
        reply.raw.off("finish", release);
        activeUploads--;
        const remaining = (uploadsByClient.get(clientKey) ?? 1) - 1;
        if (remaining > 0) {
          uploadsByClient.set(clientKey, remaining);
        } else {
          uploadsByClient.delete(clientKey);
        }
      };
      // `close` also fires after a normal finish, so only an unfinished response means the client left.
      const onClose = () => {
        if (!reply.raw.writableFinished) {
          controller.abort();
        }
        release();
      };
      reply.raw.once("close", onClose);
      try {
        const result = await handler({request, reply, signal: controller.signal, clientKey});
        if (reply.raw.writableFinished || reply.raw.destroyed) {
          release();
        } else {
          // The answer is queued, not written. Keep the slots until the reader has taken it, within a deadline.
          reply.raw.once("finish", release);
          responseTimer = setTimeout(() => {
            reply.request.log.warn({event: "package.response_timeout"}, "Response not read in time; connection closed");
            reply.raw.destroy();
          }, limits.responseTimeoutMs);
          responseTimer.unref();
        }
        return result;
      } catch (error) {
        release();
        throw error;
      }
    };

  const requireBatchId = (request: FastifyRequest): string => {
    const {batchId} = request.params as { batchId: string };
    if (!isValidBatchId(batchId)) {
      throw new PackageError(BATCH_NOT_FOUND, 404);
    }
    return batchId;
  };

  app.post("/applications/package", limited(async ({request, reply, signal}) => {
    const started = performance.now();
    try {
      const form = await readForm(request, limits, signal, limits.requestTimeoutMs);
      const source = resolveSource(form, true, limits.maxProcesses);
      const validationEnabled = parseValidateFlag(form.fields);
      if (source.processFiles.length === 0) {
        throw new PackageError("At least one process XML file is required", 400);
      }
      if (source.processFiles.length > limits.maxProcesses) {
        throw new PackageError("Application package exceeds the process limit", 413);
      }

      const processes = await parseProcesses(source.processFiles);
      const appId = source.manifest?.appId ?? source.metadata?.appId;
      if (validationEnabled) {
        const report = await validateProcesses(processes, validateProcess, {
          appId,
          signal,
          budget: new GroovyBudget(limits.maxRequestChars),
        });
        if (report.invalid) {
          logRejected(reply, "invalid", 422);
          return reply.code(422).send({status: "invalid", issues: report.issues});
        }
      }
      throwIfAborted(signal);

      const pkg = await buildApplicationPackage({
        manifest: source.manifest,
        metadata: source.metadata,
        processes,
      }, {maxPackageBytes: limits.maxPackageBytes});
      recordPackageBytes(pkg.archive.length);
      request.log.info({
        event: "package.completed", kind: "oneshot", processes: processes.length, bytes: pkg.archive.length,
        validate: validationEnabled, duration_ms: elapsedMs(started),
      }, "Application package built");
      return sendZip(reply, pkg.archive, appId);
    } catch (error) {
      return sendError(reply, error);
    }
  }));

  app.post("/applications/package/batches", limited(async ({request, reply, signal, clientKey}) => {
    try {
      const form = await readForm(request, limits, signal, limits.requestTimeoutMs);
      const source = resolveSource(form, false, limits.maxProcesses);
      const validationEnabled = parseValidateFlag(form.fields);
      const batch = await (await getStore()).create({
        manifest: source.manifest,
        metadata: source.metadata,
        validationEnabled,
        clientKey,
      });
      request.log.info({event: "batch.created", validate: validationEnabled, manifest: Boolean(source.manifest)}, "Packaging batch created");
      return reply.code(201).send(batchResponse(batch));
    } catch (error) {
      return sendError(reply, error);
    }
  }));

  app.post("/applications/package/batches/:batchId/processes", limited(async ({request, reply, signal}) => {
    try {
      const batchId = requireBatchId(request);
      const batchStore = await getStore();
      const batch = await batchStore.touch(batchId);
      if (!batch) {
        throw new PackageError(BATCH_NOT_FOUND, 404);
      }

      const form = await readForm(request, limits, signal, limits.requestTimeoutMs);
      if (form.files.some(file => isManifestFile(file.filename))) {
        throw new PackageError("Send the manifest when starting the batch", 400);
      }
      if (form.files.length === 0) {
        throw new PackageError("No XML files uploaded", 400);
      }

      const processes = await parseProcesses(form.files);
      if (batch.validationEnabled) {
        const report = await validateProcesses(processes, validateProcess, {
          appId: batch.appId,
          signal,
          budget: budgetFor(batchId),
        });
        if (report.invalid) {
          logRejected(reply, "invalid", 422);
          return reply.code(422).send({status: "invalid", batchId, issues: report.issues});
        }
      }
      for (const process of processes) {
        assertProcessBelongsToApp(process.id, batch.appId);
      }
      throwIfAborted(signal);

      // Validation may outlast the idle window; the batch was live when this upload started, so it keeps its place.
      if (!await batchStore.refresh(batchId)) {
        throw new PackageError(BATCH_NOT_FOUND, 404);
      }
      const updated = await batchStore.addProcesses(batchId, processes);
      return reply.send(batchResponse(updated));
    } catch (error) {
      return sendError(reply, error);
    }
  }));

  app.post("/applications/package/batches/:batchId/complete", limited(async ({request, reply}) => {
    const started = performance.now();
    try {
      const batchId = requireBatchId(request);
      const batchStore = await getStore();
      const batch = await batchStore.get(batchId);
      const content = batch && await batchStore.read(batchId);
      if (!batch || !content) {
        throw new PackageError(BATCH_NOT_FOUND, 404);
      }
      // A store that lost data behind our back (evicted keys, partial disk loss) must not produce a short ZIP.
      if (content.processes.length !== batch.processCount) {
        getLogger().error({event: "batch.content_mismatch", expected: batch.processCount, found: content.processes.length},
          "Packaging batch content does not match its process count");
        throw new PackageError(STORE_UNAVAILABLE, 503, RETRY_AFTER_UPLOAD_SECONDS, "store");
      }

      const pkg = await buildApplicationPackage(content, {maxPackageBytes: limits.maxPackageBytes});
      await batchStore.delete(batchId);
      batchBudgets.delete(batchId);
      recordPackageBytes(pkg.archive.length);
      request.log.info({event: "batch.completed", processes: pkg.processIds.length, bytes: pkg.archive.length}, "Packaging batch completed");
      request.log.info({
        event: "package.completed", kind: "batch", processes: pkg.processIds.length, bytes: pkg.archive.length,
        validate: batch.validationEnabled, duration_ms: elapsedMs(started),
      }, "Application package built");
      return sendZip(reply, pkg.archive, batch.appId);
    } catch (error) {
      return sendError(reply, error);
    }
  }));

  app.delete("/applications/package/batches/:batchId", async (request, reply) => {
    try {
      const batchId = requireBatchId(request);
      batchBudgets.delete(batchId);
      if (!await (await getStore()).delete(batchId)) {
        throw new PackageError(BATCH_NOT_FOUND, 404);
      }
      request.log.info({event: "batch.cancelled"}, "Packaging batch cancelled");
      return reply.code(204).send();
    } catch (error) {
      return sendError(reply, error);
    }
  });
}
