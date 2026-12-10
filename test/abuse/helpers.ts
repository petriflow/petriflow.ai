import {spawn, spawnSync, type ChildProcess} from "node:child_process";
import {mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync} from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {multipartBody, type MultipartPart} from "../routes/multipart.helper";

/**
 * Shared plumbing of the abuse suite: spawn the built server with small limits, talk to it over real sockets,
 * read its memory, and snapshot directory trees. The suite runs only with PETRIFLOW_TEST_SERVER_PATH and Groovy.
 */

export const serverPath = process.env.PETRIFLOW_TEST_SERVER_PATH;
export const hasGroovy = spawnSync("groovy", ["--version"]).status === 0;
/** Pass to `describe.skipIf`. */
export const skipAbuse = !serverPath || !hasGroovy;

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function getFreePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const {port} = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export interface AbuseServer {
  publicPort: number;
  publicUrl: string;
  internalUrl: string;
  child: ChildProcess;
  pid: number;
  /** A temporary root that holds the batch dir, storage and cache: nothing may appear in it besides those. */
  root: string;
  batchDir: string;
  output: () => string;
  /** Resident set of the server process in KiB, from /proc. */
  rssKb: () => number;
  stop: () => Promise<void>;
}

/** Server limits kept small so an abuse scenario needs kilobytes, not gigabytes. */
export async function startServer(env: Record<string, string> = {}): Promise<AbuseServer> {
  const publicPort = await getFreePort();
  const internalPort = await getFreePort();
  const root = mkdtempSync(path.join(os.tmpdir(), "petriflow-abuse-"));
  const batchDir = path.join(root, "batches");
  mkdirSync(batchDir);
  const child = spawn(process.execPath, [path.resolve(serverPath!)], {
    env: {
      ...process.env,
      HOST: "127.0.0.1", PORT: String(publicPort), INTERNAL_HOST: "127.0.0.1", INTERNAL_PORT: String(internalPort),
      PETRIFLOW_MODE: "LOCAL", LOG_LEVEL: "silent",
      PACKAGE_BATCH_DIR: batchDir,
      PETRIFLOW_STORAGE_DIR: path.join(root, "storage"),
      PETRIFLOW_CACHE_FILE: path.join(root, "cache.json"),
      SHUTDOWN_DELAY_MS: "0", SHUTDOWN_GRACE_MS: "3000",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk) => { output += chunk.toString(); });
  child.stderr?.on("data", (chunk) => { output += chunk.toString(); });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));

  const server: AbuseServer = {
    publicPort, publicUrl: `http://127.0.0.1:${publicPort}`, internalUrl: `http://127.0.0.1:${internalPort}`,
    child, pid: child.pid!, root, batchDir, output: () => output,
    rssKb: () => rssKb(child.pid!),
    stop: async () => {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await Promise.race([exited, sleep(8000)]);
        child.kill("SIGKILL");
      }
      rmSync(root, {recursive: true, force: true});
    },
  };

  for (let attempt = 0; attempt < 300; attempt++) {
    if (child.exitCode !== null) throw new Error(`server exited early: ${output}`);
    try {
      if ((await fetch(`${server.internalUrl}/ready`)).status === 200) return server;
    } catch {
      // still starting
    }
    await sleep(100);
  }
  await server.stop();
  throw new Error(`server did not become ready: ${output}`);
}

/** Resident memory of the process tree (Node plus the Groovy JVMs) is what the pod pays; this is the Node process alone. */
export function rssKb(pid: number): number {
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  return Number(/^VmRSS:\s+(\d+) kB/m.exec(status)?.[1] ?? 0);
}

export async function isReady(server: AbuseServer): Promise<boolean> {
  try {
    return (await fetch(`${server.internalUrl}/ready`)).status === 200;
  } catch {
    return false;
  }
}

/** Waits until /ready is 200 again (a daemon restart after a kill takes a couple of seconds). */
export async function waitReady(server: AbuseServer, timeoutMs = 20_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isReady(server)) return true;
    await sleep(100);
  }
  return false;
}

// ---- MCP ----

export interface ToolResult {
  isError?: boolean;
  structuredContent?: any;
  content?: Array<{type: string; text: string}>;
}

/** One stateless JSON-RPC call to /mcp; the event-stream frame is unwrapped. */
export async function mcpRpc(server: AbuseServer, method: string, params?: unknown, id = 1): Promise<any> {
  const response = await fetch(`${server.publicUrl}/mcp`, {
    method: "POST",
    headers: {accept: "application/json, text/event-stream", "content-type": "application/json"},
    body: JSON.stringify({jsonrpc: "2.0", id, method, params}),
  });
  const body = await response.text();
  if (response.status !== 200) throw new Error(`/mcp answered ${response.status}: ${body.slice(0, 200)}`);
  const data = response.headers.get("content-type")?.includes("text/event-stream")
    ? body.split("\n").find((line) => line.startsWith("data:"))?.slice(5).trim() ?? ""
    : body;
  return JSON.parse(data);
}

export async function callTool(server: AbuseServer, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const response = await mcpRpc(server, "tools/call", {name, arguments: args});
  if (response.error) throw new Error(`JSON-RPC error: ${JSON.stringify(response.error)}`);
  return response.result;
}

export const validateAction = (server: AbuseServer, definition: string) =>
  callTool(server, "validate_action", {definition});

// ---- packaging ----

export const BOUNDARY = "----abuse-boundary";

export interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  text: () => string;
  json: () => any;
}

export interface RawOptions {
  method?: string;
  headers?: Record<string, string | number>;
  /** Source address; 127.0.0.2 gives a second client identity on the loopback interface. */
  localAddress?: string;
  signal?: AbortSignal;
}

/** node:http instead of fetch: a fresh socket per request, a chosen source address, exact bytes. */
export function rawRequest(server: AbuseServer, urlPath: string, body?: Buffer | string, options: RawOptions = {}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: "127.0.0.1", port: server.publicPort, path: urlPath, method: options.method ?? "POST", agent: false,
      localAddress: options.localAddress, signal: options.signal,
      headers: {...(body === undefined ? {} : {"content-length": Buffer.byteLength(body)}), ...options.headers},
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const buffer = Buffer.concat(chunks);
        resolve({
          status: response.statusCode!, headers: response.headers, body: buffer,
          text: () => buffer.toString("utf8"), json: () => JSON.parse(buffer.toString("utf8")),
        });
      });
      response.on("error", reject);
    });
    request.on("error", reject);
    request.end(body);
  });
}

export function multipart(parts: MultipartPart[]) {
  const {payload, contentType} = multipartBody(parts, BOUNDARY);
  return {payload, headers: {"content-type": contentType} as Record<string, string>};
}

export const field = (name: string, value: string): MultipartPart => ({name, value});
export const file = (filename: string, content: string | Buffer, name = "files"): MultipartPart => ({name, filename, content});

export const APP_FIELDS = [field("appId", "app"), field("name", "App"), field("version", "1.0.0")];

export const minimalProcess = (id = "ok") =>
  `<document><id>app/${id}</id><version>1.0.0</version><initials>ABC</initials><title>O</title></document>`;

/** A valid process that carries `functions` as process-scope Groovy functions (compiled when validate=true). */
export function processWithFunctions(id: string, bodies: string[]): string {
  const functions = bodies.map((body, index) => `<function scope="process" name="fn${index}"><![CDATA[${body}]]></function>`).join("");
  return `<document><id>app/${id}</id><version>1.0.0</version><initials>ABC</initials><title>O</title>${functions}<transition><id>t1</id><x>0</x><y>0</y><label>T</label></transition></document>`;
}

export const postPackage = (server: AbuseServer, parts: MultipartPart[], options: RawOptions = {}, urlPath = "/applications/package") => {
  const {payload, headers} = multipart(parts);
  return rawRequest(server, urlPath, payload, {...options, headers: {...headers, ...options.headers}});
};

export const createBatch = (server: AbuseServer, options: RawOptions = {}, extra: MultipartPart[] = []) =>
  postPackage(server, [...APP_FIELDS, ...extra], options, "/applications/package/batches");

// ---- stats ----

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

/** Every path under `root` with its type and size, relative to `root`, sorted. Used to prove nothing was written elsewhere. */
export function snapshotTree(root: string, ignore: (relative: string) => boolean = () => false): string[] {
  const entries: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      const relative = path.relative(root, full);
      if (ignore(relative)) continue;
      const info = statSync(full);
      entries.push(`${info.isDirectory() ? "d" : "f"} ${relative}${info.isDirectory() ? "" : ` ${info.size}`}`);
      if (info.isDirectory()) walk(full);
    }
  };
  walk(root);
  return entries.sort();
}
