import {randomUUID} from "node:crypto";
import {mkdir, rm, writeFile} from "node:fs/promises";
import path from "node:path";

export interface ReadinessReport {
  ready: boolean;
  /** Names of the checks that fail; empty when ready. */
  failing: string[];
  checks: {started: boolean; groovy: boolean; accepting: boolean} & Record<string, boolean>;
}

/** How long the outcome of an I/O probe is reused, so a busy orchestrator cannot turn `/ready` into disk load. */
const PROBE_CACHE_MS = 10_000;

interface ProbeLog {
  error(fields: Record<string, unknown>, message: string): void;
  info(fields: Record<string, unknown>, message: string): void;
}

/**
 * The `batches` check: the batch directory exists (it is created if missing) and a file can be created and removed in
 * it. Only for the filesystem batch store; a deployment that mounts it read-only otherwise looks healthy while every
 * batch request fails. The result is cached and shared by concurrent callers; the log line is written when the state changes.
 */
export function batchDirCheck(
  dir: string,
  {log, now = Date.now}: {log: ProbeLog; now?: () => number},
): () => Promise<boolean> {
  let result: {ok: boolean; at: number} | undefined;
  let running: Promise<boolean> | undefined;

  const probe = async (): Promise<boolean> => {
    const file = path.join(dir, `.ready-probe-${randomUUID()}`);
    try {
      await mkdir(dir, {recursive: true, mode: 0o700});
      await writeFile(file, "", {flag: "wx", mode: 0o600});
      await rm(file, {force: true});
      return true;
    } catch (error) {
      await rm(file, {force: true}).catch(() => undefined);
      const previous = result?.ok;
      if (previous !== false) {
        log.error({event: "batch.dir_unwritable", code: (error as NodeJS.ErrnoException).code, err: error},
          "The packaging batch directory is not writable; batch requests will fail");
      }
      return false;
    }
  };

  return () => {
    if (result && now() - result.at < PROBE_CACHE_MS) {
      return Promise.resolve(result.ok);
    }
    running ??= probe().then(ok => {
      if (ok && result?.ok === false) {
        log.info({event: "batch.dir_writable"}, "The packaging batch directory is writable again");
      }
      result = {ok, at: now()};
      return ok;
    }).finally(() => {
      running = undefined;
    });
    return running;
  };
}

/**
 * Readiness for `/ready`. Valkey is deliberately not a check: a cache outage must not take `/mcp` out of rotation.
 * - started: Petriflow data initialised and the public listener is up
 * - groovy: the warm-up compile has finished and the validator reports healthy
 * - accepting: not draining, for shutdown or by an operator
 * - extra checks added with {@link addCheck} (`batches`: the batch directory is writable)
 */
export class Readiness {
  private started = false;
  private groovyWarm = false;
  private draining = false;
  private adminDrain = false;
  private readonly extra = new Map<string, () => Promise<boolean>>();

  constructor(private readonly groovyHealth: () => {ready: boolean}) {}

  markStarted(): void { this.started = true; }
  markGroovyWarm(): void { this.groovyWarm = true; }
  /** Shutdown drain: final, never undone. */
  startDraining(): void { this.draining = true; }
  /** Operator drain (admin API): takes the instance out of rotation without stopping it; reversible. */
  setAdminDrain(on: boolean): void { this.adminDrain = on; }
  adminDraining(): boolean { return this.adminDrain; }
  shuttingDown(): boolean { return this.draining; }

  addCheck(name: string, check: () => Promise<boolean>): void { this.extra.set(name, check); }

  async check(): Promise<ReadinessReport> {
    const checks: ReadinessReport["checks"] = {
      started: this.started,
      groovy: this.groovyWarm && this.groovyHealth().ready,
      accepting: !this.draining && !this.adminDrain,
    };
    await Promise.all([...this.extra].map(async ([name, check]) => {
      checks[name] = await check().catch(() => false);
    }));
    const failing = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name);
    return {ready: failing.length === 0, failing, checks};
  }
}
