import path from "node:path";
import {strToU8, Zip, ZipDeflate} from "fflate";
import type {Element} from "libxmljs5";
import {isXmlGuardError, parseXmlSafely} from "./xml-guard";
import {generateAppManifest, type AppManifestMetadata} from "./app-manifest.service";
import {getConfig} from "./config.service";
import {withSpan} from "../telemetry/tracing";
import {isValidSegment, parseProcessIdentifier, type ProcessIdentifier} from "./process-identifier";

/** Packaging limits from the environment (defaults and variable names: config.service.ts). */
export const getPackageLimits = () => getConfig().packaging;

export type PackageStatusCode = 400 | 404 | 408 | 409 | 413 | 429 | 499 | 503;

/** Stable `reason` of the `package.rejected` log event (and later the metric label). */
export type PackageRejectionReason =
  | "size" | "count" | "quota" | "busy" | "timeout" | "invalid" | "validation_unavailable" | "store" | "aborted";

export class PackageError extends Error {
  /**
   * `retryAfterSeconds` becomes the `Retry-After` header of 429/503 answers. `reason` is only needed where the status
   * alone does not say why (503: validator vs storage vs busy); see {@link packageRejectionReason}.
   */
  constructor(
    message: string,
    readonly statusCode: PackageStatusCode = 400,
    readonly retryAfterSeconds?: number,
    readonly reason?: PackageRejectionReason,
  ) {
    super(message);
    this.name = "PackageError";
  }
}

/** Why a packaging request was turned away, for logs and metrics. Never derived from user input. */
export function packageRejectionReason(error: PackageError): PackageRejectionReason {
  if (error.reason) return error.reason;
  switch (error.statusCode) {
    case 408: return "timeout";
    case 413: return /process limit/.test(error.message) ? "count" : "size";
    case 429: return "quota";
    case 499: return "aborted";
    case 503: return /unavailable/.test(error.message) ? "store" : "busy";
    default: return "invalid";
  }
}

export interface ProcessXmlFile {
  name: string;
  id: string;
  content: Buffer;
}

/** A process whose bytes are read on demand (e.g. from disk), so a large package is never fully in memory. */
export interface ProcessSource {
  id: string;
  size: number;
  chunks(): AsyncIterable<Uint8Array>;
}

export interface ApplicationPackage {
  archive: Buffer;
  manifestXml: string;
  processIds: string[];
}

export interface ApplicationManifest {
  xml: string;
  content: Buffer;
  appId: string;
  processIds: string[];
}

export interface ApplicationPackageInput {
  manifest?: ApplicationManifest;
  metadata?: AppManifestMetadata;
  processes: Array<ProcessXmlFile | ProcessSource>;
}

export interface ApplicationPackageLimits {
  maxPackageBytes: number;
}

/** Lets other requests run; used between the heavy synchronous steps of packaging. */
export const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const ZIP_CHUNK_BYTES = 1024 * 1024;

interface ZipEntry {
  name: string;
  chunks: () => AsyncIterable<Uint8Array>;
}

/**
 * Zips the entries on the main thread, one megabyte at a time, giving the event loop a turn after
 * each chunk. A one-shot `zipSync` of a 50 MiB package blocks every other request for over a second.
 */
async function zipEntries(entries: ZipEntry[]): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let failure: Error | null = null;
  const zip = new Zip((error, chunk) => {
    if (error) failure = error;
    else chunks.push(chunk);
  });

  for (const entry of entries) {
    const file = new ZipDeflate(entry.name, {level: 6});
    zip.add(file);
    // One chunk of lookahead: the last piece of the source must be pushed with the final flag.
    let pending: Uint8Array | undefined;
    const flush = async (data: Uint8Array, final: boolean) => {
      let offset = 0;
      do {
        const end = Math.min(offset + ZIP_CHUNK_BYTES, data.length);
        file.push(data.subarray(offset, end), final && end >= data.length);
        offset = end;
        await yieldToEventLoop();
      } while (offset < data.length);
    };
    for await (const chunk of entry.chunks()) {
      if (pending) await flush(pending, false);
      pending = chunk;
    }
    await flush(pending ?? new Uint8Array(0), true);
  }
  zip.end();

  if (failure) throw failure;
  return Buffer.concat(chunks);
}

const inMemory = (content: Uint8Array) => async function* () { yield content; };


/** Reduce an uploaded filename to a safe ZIP entry name. */
export function sanitizeFileName(filename: string): string {
  const base = path.posix.basename(filename.replace(/\\/g, "/")).trim();
  if (!base || base === "." || base === "..") {
    throw new PackageError(`Invalid file name: ${filename}`, 400);
  }
  return base;
}

function decodeXml(content: Buffer, description: string): string {
  if ((content[0] === 0xff && content[1] === 0xfe) || (content[0] === 0xfe && content[1] === 0xff)) {
    throw new PackageError(`UTF-16 XML is not supported in ${description}; save it as UTF-8`, 400);
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", {fatal: true}).decode(content);
  } catch {
    throw new PackageError(`XML in ${description} must be UTF-8`, 400);
  }
  text = text.replace(/^\uFEFF/, "");

  const declared = /^<\?xml[^>]*encoding=["']([^"']+)["']/i.exec(text)?.[1];
  if (declared && !/^utf-?8$/i.test(declared)) {
    throw new PackageError(`Unsupported XML encoding ${declared} in ${description}; save it as UTF-8`, 400);
  }

  return text;
}

function parseDocument(text: string, description: string) {
  try {
    // The guard runs before libxml2: a start tag with thousands of attributes takes libxml2 quadratic time (seconds for
    // under 1 MB), and uploads can be tens of MiB.
    return parseXmlSafely(text);
  } catch (error) {
    if (isXmlGuardError(error)) throw new PackageError(`${error.message} in ${description}`, 400);
    throw new PackageError(`Invalid XML in ${description}`, 400);
  }
}

/** Parses a process XML, rejects non-Petriflow names and extracts its id. */
export function parseProcessXml(filename: string, content: Buffer): ProcessXmlFile {
  const name = sanitizeFileName(filename);
  if (!name.toLowerCase().endsWith(".xml")) {
    throw new PackageError(`Only .xml files are accepted: ${name}`, 400);
  }
  if (name.toLowerCase() === "manifest.xml") {
    throw new PackageError("manifest.xml must be sent as the manifest, not as a process", 400);
  }

  const text = decodeXml(content, name);
  if (!text.trim()) {
    throw new PackageError(`Empty XML file: ${name}`, 400);
  }

  const doc = parseDocument(text, name);
  if (doc.root()?.name() !== "document") {
    throw new PackageError(`Process XML ${name} must have a <document> root`, 400);
  }

  const id = doc.get<Element>("/document/id")?.text().trim() ?? "";
  if (!id) {
    throw new PackageError(`Process XML ${name} has no <id>`, 400);
  }

  return {name, id, content};
}

/** At most this many ids appear in an error message, however many a manifest or upload carries. */
const MAX_LISTED_IDS = 20;
const listIds = (ids: string[]): string =>
  ids.length === 0 ? "none" : ids.slice(0, MAX_LISTED_IDS).join(", ") + (ids.length > MAX_LISTED_IDS ? `, … and ${ids.length - MAX_LISTED_IDS} more` : "");

/**
 * Parses a provided manifest, requiring an app id and application-scoped process references.
 * `maxProcesses` bounds the declared ids (413): a 5 MiB manifest could declare hundreds of thousands.
 */
export function parseManifestXml(content: Buffer, maxProcesses: number = getPackageLimits().maxProcesses): ApplicationManifest {
  const text = decodeXml(content, "manifest.xml");
  if (!text.trim()) {
    throw new PackageError("Empty manifest.xml", 400);
  }

  const doc = parseDocument(text, "manifest.xml");
  if (doc.root()?.name() !== "cases") {
    throw new PackageError("manifest.xml must have a <cases> root", 400);
  }

  const appId = doc.get<Element>(
    "//*[local-name()='dataField'][*[local-name()='id']='app_id']/*[local-name()='value']",
  )?.text().trim() ?? "";
  if (!appId) {
    throw new PackageError("manifest.xml must contain a non-empty app_id", 400);
  }
  if (!isValidSegment(appId)) {
    throw new PackageError(`manifest.xml app_id "${appId}" is not a valid application id`, 400);
  }

  const processIds = doc.find<Element>(
    "//*[local-name()='dataField'][*[local-name()='id']='processes']/*[local-name()='allowedNets']/*[local-name()='value']",
  ).map(node => node.text().trim());
  if (processIds.length === 0) {
    throw new PackageError("manifest.xml must declare at least one process", 400);
  }
  if (processIds.length > maxProcesses) {
    throw new PackageError("Application package exceeds the process limit", 413);
  }
  if (new Set(processIds).size !== processIds.length) {
    throw new PackageError("manifest.xml declares duplicate process ids", 400);
  }

  for (const processId of processIds) {
    const identifier = parseProcessIdentifier(processId);
    if (!identifier) {
      throw new PackageError(
        `manifest.xml process id "${processId}" must have the form "<appId>/<processId>"`,
        400,
      );
    }
    if (identifier.appId !== appId) {
      throw new PackageError(
        `manifest.xml process id "${processId}" does not belong to application "${appId}"`,
        400,
      );
    }
  }

  return {xml: text, content, appId, processIds};
}

/** Validates that a process id is scoped to the expected application. */
export function assertProcessBelongsToApp(processId: string, appId: string): ProcessIdentifier {
  if (!isValidSegment(appId)) {
    throw new PackageError(`Application id "${appId}" is not valid`, 400);
  }

  const identifier = parseProcessIdentifier(processId);
  if (!identifier) {
    throw new PackageError(
      `Process id "${processId}" must have the form "<appId>/<processId>"`,
      400,
    );
  }
  if (identifier.appId !== appId) {
    throw new PackageError(
      `Process id "${processId}" belongs to application "${identifier.appId}", not "${appId}"`,
      400,
    );
  }

  return identifier;
}

function uniqueProcessIds(processes: Array<{id: string}>): string[] {
  const ids = new Set<string>();

  for (const process of processes) {
    if (ids.has(process.id)) {
      throw new PackageError(`Duplicate process id: ${process.id}`, 409);
    }
    ids.add(process.id);
  }

  return [...ids];
}

/** Builds the application ZIP from a provided or generated manifest. */
export function buildApplicationPackage(
  input: ApplicationPackageInput,
  limits: ApplicationPackageLimits = getPackageLimits(),
): Promise<ApplicationPackage> {
  return withSpan("package.build", {processes: input.processes.length}, async (span) => {
    const built = await buildPackage(input, limits);
    span.setAttribute("bytes", built.archive.length);
    return built;
  });
}

async function buildPackage(input: ApplicationPackageInput, limits: ApplicationPackageLimits): Promise<ApplicationPackage> {
  if (input.processes.length === 0) {
    throw new PackageError("At least one process XML file is required", 400);
  }

  const processIds = uniqueProcessIds(input.processes);
  if (!input.manifest && !input.metadata) {
    throw new PackageError("Manifest metadata is required when manifest.xml is not uploaded", 400);
  }

  const appId = input.manifest?.appId ?? input.metadata!.appId;
  if (!appId || !isValidSegment(appId)) {
    throw new PackageError(`Application id "${appId ?? ""}" is not valid`, 400);
  }

  const processEntries = input.processes.map(process => {
    const identifier = assertProcessBelongsToApp(process.id, appId);
    return {
      name: `processes/${appId}/${identifier.processId}.xml`,
      size: "content" in process ? process.content.length : process.size,
      chunks: "content" in process ? inMemory(process.content) : () => process.chunks(),
    };
  });

  let manifestXml: string;
  let manifestContent: Buffer;
  if (input.manifest) {
    const declared = new Set(input.manifest.processIds);
    const uploaded = new Set(processIds);
    const missing = [...declared].filter(id => !uploaded.has(id));
    const extra = [...uploaded].filter(id => !declared.has(id));
    if (missing.length > 0 || extra.length > 0) {
      throw new PackageError(
        `manifest.xml processes do not match uploads (missing: ${listIds(missing)}; extra: ${listIds(extra)})`,
        400,
      );
    }

    manifestXml = input.manifest.xml;
    manifestContent = input.manifest.content;
  } else {
    manifestXml = generateAppManifest({...input.metadata!, processes: processIds});
    manifestContent = Buffer.from(strToU8(manifestXml));
  }

  const totalBytes = manifestContent.length + processEntries.reduce((sum, entry) => sum + entry.size, 0);
  if (totalBytes > limits.maxPackageBytes) {
    throw new PackageError("Application package exceeds the size limit", 413);
  }

  const entries: ZipEntry[] = [{name: "manifest.xml", chunks: inMemory(manifestContent)}, ...processEntries];

  return {
    archive: await withSpan("package.zip", {entries: entries.length}, async (span) => {
      const archive = await zipEntries(entries);
      span.setAttribute("bytes", archive.length);
      return archive;
    }),
    manifestXml,
    processIds,
  };
}
