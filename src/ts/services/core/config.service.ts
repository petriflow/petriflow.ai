import {isIP} from "node:net";
import os from "node:os";
import path from "node:path";
import {z} from "zod";
import {resolvePaths} from "./paths";

/**
 * The one place that reads the environment. Values are validated together, so a misconfigured deployment stops at
 * startup with every problem listed, not at the first request that happens to touch a bad value.
 * Units: `*_BYTES` are bytes, `*_MS` are milliseconds; numbers are plain integers.
 */

const MiB = 1024 * 1024;
const MAX_INT = Number.MAX_SAFE_INTEGER;

const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;
const BATCH_STORES = ["auto", "filesystem", "valkey", "memory"] as const;
const PROXY_KEYWORDS = ["loopback", "linklocal", "uniquelocal"];

/** Integer in [min, max]; the issue message is prefixed with the variable name when errors are reported. */
function int(min: number, max = MAX_INT) {
  const message = max === MAX_INT ? `must be an integer >= ${min}` : `must be an integer from ${min} to ${max}`;
  return z.string().regex(/^\d+$/, message).transform(Number).refine((n) => n >= min && n <= max, message);
}

/** Milliseconds: Node timers fire after 1 ms when given more than 2^31-1, silently turning "very long" into "now". */
const ms = (min: number) => int(min, 2_147_483_647);

const bool = z.string().transform((value, ctx) => {
  const lower = value.toLowerCase();
  if (lower === "true" || lower === "false") return lower === "true";
  ctx.issues.push({code: "custom", message: "must be true or false", input: value});
  return z.NEVER;
});

function oneOf<const T extends readonly string[]>(values: T, message = `must be one of ${values.join(", ")}`) {
  return z.string().transform((value, ctx) => {
    const lower = value.toLowerCase();
    const found = values.find((candidate) => candidate.toLowerCase() === lower);
    if (found) return found as T[number];
    ctx.issues.push({code: "custom", message, input: value});
    return z.NEVER;
  });
}

function list(parse: (entry: string) => string | undefined, message: string) {
  return z.string().transform((value, ctx) => {
    const entries = value.split(",").map((entry) => entry.trim());
    if (entries.some((entry) => parse(entry) === undefined)) {
      ctx.issues.push({code: "custom", message, input: value});
      return z.NEVER;
    }
    return entries;
  });
}

/** Reason an entry cannot be used, or undefined when it is fine. Fastify throws at boot on a /0 range and never matches a zone id. */
function proxyEntryProblem(entry: string): string | undefined {
  if (PROXY_KEYWORDS.includes(entry)) return undefined;
  const [address, prefix, ...rest] = entry.split("/");
  const version = isIP(address);
  const shape = "must be true, false, a hop count, or a comma-separated list of IPs/CIDR ranges";
  if (!version || rest.length > 0) return shape;
  if (address.includes("%")) return "zone ids (%eth0) are not supported; list the plain address or use TRUST_PROXY=true";
  if (prefix === undefined) return undefined;
  if (!/^\d+$/.test(prefix) || Number(prefix) > (version === 4 ? 32 : 128)) return shape;
  return Number(prefix) === 0 ? "a /0 range trusts every address; use TRUST_PROXY=true to trust every proxy" : undefined;
}

/** `false` | `true` | hop count | list of IPs, CIDR ranges or Fastify keywords (loopback, linklocal, uniquelocal). */
const trustProxy = z.string().transform((value, ctx): boolean | number | string[] => {
  const lower = value.toLowerCase();
  if (lower === "false") return false;
  if (lower === "true") return true;
  if (/^\d+$/.test(value)) return Number(value) === 0 ? false : Number(value);
  const entries = value.split(",").map((entry) => entry.trim());
  const problem = entries.map(proxyEntryProblem).find((found) => found !== undefined);
  if (problem === undefined) return entries;
  ctx.issues.push({code: "custom", message: problem, input: value});
  return z.NEVER;
});

const origins = list((entry) => {
  try {
    const url = new URL(entry);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === entry ? entry : undefined;
  } catch {
    return undefined;
  }
}, "must be a comma-separated list of origins such as https://app.example.com (no path, no trailing slash, no *)");

export interface ValkeyAddress {
  host: string;
  port: number;
}

/** `host:port`, with IPv6 written as `[::1]:6379`. */
function parseValkeyAddress(entry: string): ValkeyAddress | undefined {
  const match = /^(?:\[([^\]]+)\]|([^:\[\]]+)):(\d+)$/.exec(entry);
  const host = match?.[1] ?? match?.[2];
  const port = Number(match?.[3]);
  return host && port >= 1 && port <= 65535 ? {host, port} : undefined;
}

const valkeyAddresses = z.string().transform((value, ctx) => {
  const parsed = value.split(",").map((entry) => parseValkeyAddress(entry.trim()));
  if (parsed.some((address) => !address)) {
    ctx.issues.push({code: "custom", message: "must be a comma-separated list of host:port", input: value});
    return z.NEVER;
  }
  return parsed as ValkeyAddress[];
});

// Defaults of the packaging limits are exactly the values the service had as constants.
const schema = z.object({
  PETRIFLOW_MODE: oneOf(["LOCAL", "REMOTE"] as const, "must be LOCAL or REMOTE").default("LOCAL"),
  DEPLOY_ENV: z.string().optional(),
  LOG_LEVEL: oneOf(LOG_LEVELS).default("info"),

  PORT: int(0, 65535).default(3000),
  HOST: z.string().default("127.0.0.1"),
  INTERNAL_PORT: int(0, 65535).default(9090),
  INTERNAL_HOST: z.string().optional(),
  TRUST_PROXY: trustProxy.default(false),
  HTTP_CONNECTION_TIMEOUT_MS: ms(0).default(0),
  HTTP_HEADERS_TIMEOUT_MS: ms(1).default(10_000),
  HTTP_REQUEST_TIMEOUT_MS: ms(0).optional(),
  HTTP_KEEP_ALIVE_TIMEOUT_MS: ms(1).default(75_000),
  MAX_REQUESTS_PER_SOCKET: int(0).default(0),
  CORS_PACKAGING_ORIGINS: origins.default([]),

  SHUTDOWN_DELAY_MS: ms(0).default(5_000),
  SHUTDOWN_GRACE_MS: ms(1).default(25_000),

  PACKAGE_MAX_FILE_BYTES: int(1).default(5 * MiB),
  PACKAGE_MAX_FILES_PER_REQUEST: int(1).default(100),
  PACKAGE_MAX_FIELD_BYTES: int(1).default(16 * 1024),
  PACKAGE_MAX_PROCESSES: int(1).default(100),
  PACKAGE_MAX_BYTES: int(1).default(50 * MiB),
  PACKAGE_MAX_BATCHES: int(1).default(10),
  PACKAGE_MAX_RETAINED_BYTES: int(1).default(200 * MiB),
  PACKAGE_MAX_CONCURRENT_UPLOADS: int(1).default(3),
  PACKAGE_BATCH_IDLE_TTL_MS: ms(1).default(30 * 60_000),
  PACKAGE_BATCH_MAX_LIFETIME_MS: ms(1).default(2 * 60 * 60_000),
  PACKAGE_MAX_BATCHES_PER_CLIENT: int(0).default(3),
  PACKAGE_MAX_UPLOADS_PER_CLIENT: int(0).default(2),
  PACKAGE_REQUEST_TIMEOUT_MS: ms(1).default(300_000),
  PACKAGE_RESPONSE_TIMEOUT_MS: ms(1).default(120_000),
  PACKAGE_BATCH_STORE: oneOf(BATCH_STORES).default("auto"),
  PACKAGE_BATCH_DIR: z.string().transform((dir) => path.resolve(dir)).optional(),

  VALKEY_ADDRESSES: valkeyAddresses.default([]),
  VALKEY_MODE: oneOf(["standalone", "cluster"] as const, "must be standalone or cluster").default("standalone"),
  VALKEY_TLS: bool.default(false),
  VALKEY_USERNAME: z.string().optional(),
  VALKEY_PASSWORD: z.string().optional(),
  VALKEY_KEY_PREFIX: z.string().default("petriflow"),
  VALKEY_REQUEST_TIMEOUT_MS: ms(1).default(500),
  VALKEY_PAYLOAD_TIMEOUT_MS: ms(1).default(15_000),

  GROOVY_POOL_SIZE: int(1).default(2),
  GROOVY_JOB_TIMEOUT_MS: ms(1).default(10_000),
  GROOVY_MAX_QUEUE: int(1).default(100),
  GROOVY_MAX_ACTION_CHARS: int(1).default(64 * 1024),
  GROOVY_MAX_REQUEST_CHARS: int(1).default(MiB),
  GROOVY_MAX_ACTIONS_PER_DOCUMENT: int(1).default(500),
  GROOVY_JAVA_OPTS: z.string().optional(),

  // Enables the mutating /admin/* routes on the internal listener and makes every /admin/* request need it.
  // Printable ASCII without spaces: anything else can never be sent in an `Authorization: Bearer` header.
  ADMIN_TOKEN: z.string().min(32, "must be at least 32 characters")
    .regex(/^[\x21-\x7e]+$/, "must contain only printable ASCII characters without spaces").optional(),
  // How this instance is named in the registry and in commands. Default: the host name (the pod name in Kubernetes).
  ADMIN_INSTANCE_ID: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/, "must be 1 to 128 letters, digits, '.', '_' or '-'")
    .refine((id) => id !== "all", "must not be `all`: that word addresses every instance").optional(),
  // With Valkey configured the admin control plane is shared: every instance polls the shared state and commands at this
  // interval (a change for the whole cluster reaches the slowest instance within it) and reports itself at the second one.
  ADMIN_POLL_INTERVAL_MS: ms(500).default(5_000),
  ADMIN_HEARTBEAT_INTERVAL_MS: ms(1_000).default(10_000),
});

function parseEnv(env: NodeJS.ProcessEnv) {
  // A blank variable counts as unset, so `FOO=` in a manifest means "use the default".
  const raw = Object.fromEntries(
    Object.entries(env).flatMap(([key, value]) => value?.trim() ? [[key, value.trim()]] : []),
  );
  const result = schema.safeParse(raw);
  if (!result.success) {
    const lines = result.error.issues.map((issue) => ` - ${issue.path.join(".")} ${issue.message}`);
    throw new Error(`Invalid configuration:\n${lines.join("\n")}`);
  }
  return result.data;
}

/** Parses and validates the environment. Pure: nothing is cached and `process.env` is not touched. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const e = parseEnv(env);
  const hasValkey = e.VALKEY_ADDRESSES.length > 0;
  // `auto` never selects memory: batches must survive neither a restart nor a second replica by accident.
  const batchStore = e.PACKAGE_BATCH_STORE === "auto" ? (hasValkey ? "valkey" : "filesystem") : e.PACKAGE_BATCH_STORE;
  if (batchStore === "valkey" && !hasValkey) {
    throw new Error("Invalid configuration:\n - PACKAGE_BATCH_STORE=valkey requires VALKEY_ADDRESSES");
  }

  const serverPaths = resolvePaths(env);

  return {
    mode: e.PETRIFLOW_MODE,
    deployEnv: e.DEPLOY_ENV,
    http: {
      port: e.PORT,
      host: e.HOST,
      internalPort: e.INTERNAL_PORT,
      // Same interface as the public listener unless told otherwise; operators separate them with the network.
      internalHost: e.INTERNAL_HOST ?? e.HOST,
      trustProxy: e.TRUST_PROXY,
      connectionTimeoutMs: e.HTTP_CONNECTION_TIMEOUT_MS,
      headersTimeoutMs: e.HTTP_HEADERS_TIMEOUT_MS,
      // Node's requestTimeout covers the whole request, so it must allow the slowest permitted upload.
      requestTimeoutMs: e.HTTP_REQUEST_TIMEOUT_MS ?? e.PACKAGE_REQUEST_TIMEOUT_MS,
      keepAliveTimeoutMs: e.HTTP_KEEP_ALIVE_TIMEOUT_MS,
      maxRequestsPerSocket: e.MAX_REQUESTS_PER_SOCKET,
      corsPackagingOrigins: e.CORS_PACKAGING_ORIGINS,
    },
    shutdown: {delayMs: e.SHUTDOWN_DELAY_MS, graceMs: e.SHUTDOWN_GRACE_MS},
    packaging: {
      maxFileBytes: e.PACKAGE_MAX_FILE_BYTES,
      maxFilesPerRequest: e.PACKAGE_MAX_FILES_PER_REQUEST,
      maxFieldBytes: e.PACKAGE_MAX_FIELD_BYTES,
      maxProcesses: e.PACKAGE_MAX_PROCESSES,
      maxPackageBytes: e.PACKAGE_MAX_BYTES,
      maxBatches: e.PACKAGE_MAX_BATCHES,
      maxRetainedBytes: e.PACKAGE_MAX_RETAINED_BYTES,
      maxConcurrentUploads: e.PACKAGE_MAX_CONCURRENT_UPLOADS,
      batchIdleTtlMs: e.PACKAGE_BATCH_IDLE_TTL_MS,
      batchMaxLifetimeMs: e.PACKAGE_BATCH_MAX_LIFETIME_MS,
      maxBatchesPerClient: e.PACKAGE_MAX_BATCHES_PER_CLIENT,
      maxUploadsPerClient: e.PACKAGE_MAX_UPLOADS_PER_CLIENT,
      requestTimeoutMs: e.PACKAGE_REQUEST_TIMEOUT_MS,
      responseTimeoutMs: e.PACKAGE_RESPONSE_TIMEOUT_MS,
      batchStore,
      // Under the storage directory, which the server must be able to write anyway: not a guessable name in the shared
      // temp directory, where another local user could have created it first.
      batchDir: e.PACKAGE_BATCH_DIR ?? path.join(serverPaths.storageDir, "batches"),
    },
    valkey: {
      addresses: e.VALKEY_ADDRESSES,
      mode: e.VALKEY_MODE,
      tls: e.VALKEY_TLS,
      username: e.VALKEY_USERNAME,
      password: e.VALKEY_PASSWORD,
      keyPrefix: e.VALKEY_KEY_PREFIX,
      requestTimeoutMs: e.VALKEY_REQUEST_TIMEOUT_MS,
      payloadTimeoutMs: e.VALKEY_PAYLOAD_TIMEOUT_MS,
    },
    groovy: {
      poolSize: e.GROOVY_POOL_SIZE,
      jobTimeoutMs: e.GROOVY_JOB_TIMEOUT_MS,
      maxQueue: e.GROOVY_MAX_QUEUE,
      maxActionChars: e.GROOVY_MAX_ACTION_CHARS,
      maxRequestChars: e.GROOVY_MAX_REQUEST_CHARS,
      maxActionsPerDocument: e.GROOVY_MAX_ACTIONS_PER_DOCUMENT,
      javaOpts: e.GROOVY_JAVA_OPTS,
    },
    admin: {
      token: e.ADMIN_TOKEN,
      // A host name outside the id alphabet (or an empty one) is made to fit rather than failing startup.
      instanceId: e.ADMIN_INSTANCE_ID ?? (os.hostname().replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 128) || "instance"),
      pollIntervalMs: e.ADMIN_POLL_INTERVAL_MS,
      heartbeatIntervalMs: e.ADMIN_HEARTBEAT_INTERVAL_MS,
    },
    log: {level: e.LOG_LEVEL},
    paths: serverPaths,
  };
}

export type Config = ReturnType<typeof loadConfig>;

/** The effective configuration for the `config.effective` startup event: everything except Valkey credentials. */
export function summarizeConfig(config: Config) {
  const {username: _username, password: _password, ...valkey} = config.valkey;
  // JVM options can carry -Dname=secret, so only their presence goes to the log.
  const {javaOpts, ...groovy} = config.groovy;
  return {
    ...config,
    valkey: {...valkey, configured: valkey.addresses.length > 0},
    groovy: {...groovy, javaOptsLength: javaOpts?.length ?? 0},
    // The admin token is a credential: only whether it is set is ever reported.
    admin: {tokenConfigured: Boolean(config.admin.token), instanceId: config.admin.instanceId, pollIntervalMs: config.admin.pollIntervalMs, heartbeatIntervalMs: config.admin.heartbeatIntervalMs},
  };
}
export type PetriflowMode = Config["mode"];

let cached: Config | undefined;

/** The process configuration, read from the environment on first use. It derives from env only, so it needs no registry. */
export function getConfig(): Config {
  return (cached ??= loadConfig());
}
