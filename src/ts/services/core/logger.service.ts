import {readFileSync} from "node:fs";
import path from "node:path";
import {pino, type DestinationStream} from "pino";
import type {FastifyBaseLogger} from "fastify";
import {getSingleton} from "./singleton-registry.service";
import {getConfig} from "./config.service";
import {paths} from "./paths";

/**
 * Header values never reach a log line, whichever object a caller passes to the logger. Only exact paths: a wildcard path
 * (`*.headers.x`) made every line about 4x slower (17 vs 4 us/line). Nothing here logs a headers object; these are the shapes
 * Fastify and plugins use (`@fastify/multipart` traces `busboyOptions.headers`). Add a path when a new shape shows up.
 */
const REDACT_PATHS = [
  "req.headers.authorization", "req.headers.cookie", "req.headers['x-api-key']",
  "res.headers['set-cookie']",
  "headers.authorization", "headers.cookie", "headers['x-api-key']", "headers['set-cookie']",
  "busboyOptions.headers.authorization", "busboyOptions.headers.cookie", "busboyOptions.headers['x-api-key']",
];

export interface LoggerOptions {
  level?: string;
  deployEnv?: string;
  hostname?: string;
  /** Tests pass a capture stream; the default is stdout. */
  destination?: DestinationStream;
}

/** An invalid configuration must be reported by startup, not by whichever module logs first. */
function configured(): {level: string; deployEnv?: string} {
  try {
    const config = getConfig();
    return {level: config.log.level, deployEnv: config.deployEnv};
  } catch {
    return {level: "info"};
  }
}

let packageVersion: string | undefined;
export function serviceVersion(): string {
  if (packageVersion === undefined) {
    try {
      packageVersion = JSON.parse(readFileSync(path.join(paths.appRoot, "package.json"), "utf8")).version ?? "unknown";
    } catch {
      packageVersion = "unknown";
    }
  }
  return packageVersion!;
}

/**
 * The process's only pino instance (Fastify takes it as `loggerInstance`). Text level, ISO time, and the identity
 * fields a log backend needs to tell replicas and versions apart.
 */
export function createLogger(options: LoggerOptions = {}): FastifyBaseLogger {
  const defaults = configured();
  const deployEnv = options.deployEnv ?? defaults.deployEnv;
  const hostname = options.hostname ?? process.env.HOSTNAME;
  const base: Record<string, unknown> = {
    "service.name": "petriflow-mcp",
    "service.version": serviceVersion(),
    ...(deployEnv ? {"deployment.environment": deployEnv} : {}),
    ...(hostname ? {"host.name": hostname} : {}),
    pid: process.pid,
  };
  return pino({
    level: options.level ?? defaults.level,
    base,
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {level: (label) => ({level: label})},
    redact: {paths: REDACT_PATHS, censor: "[Redacted]"},
  }, options.destination);
}

interface LoggerState {
  current: FastifyBaseLogger;
}

const state = getSingleton<LoggerState>("netgrif.petriflow.ai/logger", () => ({current: createLogger()}));

export function getLogger(): FastifyBaseLogger {
  return state.current;
}

export function setLogger(log: FastifyBaseLogger): void {
  state.current = log;
}

interface Window {start: number; count: number; suppressed: number}
const windows = getSingleton("netgrif.petriflow.ai/log-windows", () => new Map<string, Window>());
const MAX_KEYS = 256;

/**
 * Fixed-window limiter for events that can repeat at attack speed: `limit` lines per `windowMs` per key. `suppressed` is
 * the number of lines dropped in the previous window, to put on the first line of the next one. Keys must come from a closed
 * set (the map is capped; past the cap, new keys are simply not logged).
 */
export function allowLog(key: string, limit: number, windowMs: number, now = Date.now()): {allowed: boolean; suppressed: number} {
  let w = windows.get(key);
  if (!w) {
    if (windows.size >= MAX_KEYS) return {allowed: false, suppressed: 0};
    w = {start: now, count: 0, suppressed: 0};
    windows.set(key, w);
  }
  let carried = 0;
  if (now - w.start >= windowMs) {
    carried = w.suppressed;
    w.start = now;
    w.count = 0;
    w.suppressed = 0;
  }
  if (w.count >= limit) {
    w.suppressed++;
    return {allowed: false, suppressed: 0};
  }
  w.count++;
  return {allowed: true, suppressed: carried};
}
