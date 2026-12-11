import {spawn, ChildProcessWithoutNullStreams} from "node:child_process";
import path from "node:path";
import {SpanStatusCode, type Span} from "@opentelemetry/api";
import {getConfig} from "../core/config.service";
import {startSpan} from "../../telemetry/tracing";
import {recordGroovyRestart, recordGroovyTimeout} from "../../telemetry/metrics";
import {getLogger} from "../core/logger.service";
import {paths} from "../core/paths";
import {getSingleton} from "../core/singleton-registry.service";
import {exceedsNesting, MAX_NESTING_DEPTH} from "./groovy-nesting";
import {getControlPlane} from "../admin/admin-state.service";
import {abortError, maintenanceError, ValidationUnavailableError} from "./validation-errors";

/**
 * Validation of a single Petriflow action (a Groovy code snippet).
 *
 * The action code is validated by compiling it (compile-only, never executed)
 * against a stripped `ActionDelegate` that exposes the full Petriflow DSL
 * method surface. Compilation happens in a persistent Groovy daemon process to
 * avoid paying JVM startup cost on every call.
 */

export type ActionValidationSeverity = "error" | "warning";

export interface ActionValidationIssue {
  /** Identifier of the check that produced the issue (currently "compile"). */
  rule: string;
  severity: ActionValidationSeverity;
  message: string;
  /** 1-based line number in the action source, when available. */
  line?: number;
  /** 1-based column number in the action source, when available. */
  column?: number;
}

export interface ActionValidationResult {
  valid: boolean;
  issues: ActionValidationIssue[];
}

/** A process-scoped `<function>` definition (name + closure body). */
export interface CompiledFunction {
  name: string;
  body: string;
}

/**
 * Matches a Petriflow field/transition reference of the form
 *   name: f.fieldId;   or   name: t.transitionId;
 * (also the comma-separated multi-reference form). The `f`/`t` accessor is
 * used only for Petriflow references, so it is safe to rewrite them to typed
 * local declarations that static compilation can resolve.
 *
 * The lookbehind makes a match start only at the beginning of a word. Without
 * it the engine retries every position inside a long word and takes quadratic
 * time, which freezes the whole server on a large action.
 */
const FIELD_REF_RE = /(?<![\w$])(\w+)\s*:\s*([ft])\.\w+\s*[,;]?/g;

/**
 * Matches a single field/transition identifier reference in a label.
 * Used to extract the referenced ids for the field-existence check.
 */
const FIELD_REF_ID_RE = /(?<![\w$])(\w+)\s*:\s*([ft])\.(\w+)/g;

/** A parsed field/transition reference: `{name, kind, id}`. */
export interface FieldReference {
  /** The local variable name declared by the label. */
  name: string;
  /** `"f"` (field) or `"t"` (transition). */
  kind: "f" | "t";
  /** The referenced field/transition id. */
  id: string;
}

/**
 * Extracts all field/transition references from an action source, returning
 * `{name, kind, id}` for each. Used by the action-validation rule to check that
 * referenced ids exist in the process.
 */
export function extractFieldRefs(source: string): FieldReference[] {
  const refs: FieldReference[] = [];
  let match: RegExpExecArray | null;
  const re = new RegExp(FIELD_REF_ID_RE.source, "g");
  while ((match = re.exec(source)) !== null) {
    refs.push({name: match[1], kind: match[2] as "f" | "t", id: match[3]});
  }
  return refs;
}

/**
 * Rewrites Petriflow field/transition references into typed local variables:
 *   c_active: f.c_active;   ->   Field c_active = null
 *   transition: t.transitionId; -> Transition transition = null
 */
export function normalizeFieldRefs(source: string): string {
  return source.replace(FIELD_REF_RE, (_match, name: string, accessor: string) => {
    const type = accessor === "f" ? "Field" : "Transition";
    return `${type} ${name} = null\n`;
  });
}


/** Interactive MCP call, or application packaging (which may use only part of the queue). */
export type JobSource = "mcp" | "package";

export interface ValidationRequestOptions {
  /** Which caller class the job counts against. Default `mcp`. */
  source?: JobSource;
  /**
   * A job still waiting in a queue when this aborts is dropped and rejected with {@link abortError}
   * (a `DOMException` named `AbortError`). A job already running is left alone.
   */
  signal?: AbortSignal;
}

export interface ActionValidationServiceOptions {
  /** Number of daemons. Default: `GROOVY_POOL_SIZE`. */
  poolSize?: number;
  /** Longest time one compile may take before its daemon is killed and restarted. Default: `GROOVY_JOB_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Most jobs (waiting and running, all daemons) before new ones are refused. Default: `GROOVY_MAX_QUEUE`. */
  maxQueue?: number;
  /** JVM options. Default: `GROOVY_JAVA_OPTS`, else {@link DEFAULT_JAVA_OPTS}. */
  javaOpts?: string;
}

/** Memory, stack and metaspace caps; an OOM ends the JVM instead of leaving it half dead. No perf-data, so the JVM needs no writable /tmp. */
export const DEFAULT_JAVA_OPTS = "-Xmx256m -Xss512k -XX:MaxMetaspaceSize=192m -XX:+ExitOnOutOfMemoryError -XX:-UsePerfData";
// Second barrier behind the annotation guard: even if an @Grab got through, it could not download anything.
const GRAPE_OFF = "-Dgroovy.grape.enable=false";
const NICE_LEVEL = "10";
/** After SIGTERM a stuck JVM gets this long before SIGKILL. */
const KILL_GRACE_MS = 2_000;
/** A JVM that has not printed its ready line by then is killed (cold start is about 2 s). */
const START_TIMEOUT_MS = 30_000;
/** Consecutive failed starts of a slot after which it no longer counts as startable for readiness. */
const MAX_START_FAILURES = 3;
/** A failed start is retried in the background after 1 s, 2 s, 4 s ... up to this. */
const RESTART_BACKOFF_BASE_MS = 1_000;
const RESTART_BACKOFF_MAX_MS = 30_000;
/** A job waiting behind a daemon that died is moved once; a second displacement is a 503 (a safety net, see `_die`). */
const MAX_REQUEUES = 1;
/** Daemon output (stderr, protocol errors) can echo user code; at most this much of it is logged or returned. */
const MAX_DAEMON_TEXT = 500;
const STDERR_LINES_PER_MINUTE = 20;
const STDERR_WINDOW_MS = 60_000;
/** `groovy.queue.busy` can fire thousands of times a second under attack; one line per interval carries the count. */
const BUSY_LOG_INTERVAL_MS = 1_000;
const EXCEPTION_LIKE = /exception|error|\bat [\w.$]+\(/i;
/** The daemon compiles untrusted text, so it gets no secrets from the server's environment: only these variables. */
const DAEMON_ENV = ["PATH", "HOME", "JAVA_HOME", "GROOVY_HOME", "LANG", "LC_ALL", "TMPDIR"];

interface Job {
  /** `groovy.job` span; absent for warm-up jobs. */
  span?: Span;
  queuedAt: number;
  startedAt?: number;
  request: Record<string, unknown>;
  source: JobSource;
  signal?: AbortSignal;
  onAbort?: () => void;
  /** The slot whose queue (or running place) the job is in; changes when the job is moved. */
  slot?: Slot;
  /** Times the job was moved off a daemon that died while it waited. */
  requeues: number;
  resolve: (result: ActionValidationResult) => void;
  reject: (err: Error) => void;
}

/** One daemon process and the jobs bound to it: one running (`current`) and a FIFO behind it. */
interface Slot {
  id: number;
  startedAt: number;
  stderrWindowStart: number;
  stderrLines: number;
  proc: ChildProcessWithoutNullStreams | null;
  /** The daemon printed its ready line, so it reads requests. */
  ready: boolean;
  buffer: string;
  queue: Job[];
  current: Job | null;
  /** Start timeout until ready, then the timeout of the running job. */
  timer: NodeJS.Timeout | null;
  /** Starts of this slot that failed in a row (never became ready); reset when one succeeds. */
  failures: number;
  /** Pending background restart after a failed start. */
  retryTimer: NodeJS.Timeout | null;
  /** An operator asked for a fresh daemon: replace this one as soon as its running job has ended. */
  recycle: boolean;
}

const clip = (text: string) => text.length > MAX_DAEMON_TEXT ? `${text.slice(0, MAX_DAEMON_TEXT - 1)}…` : text;
const load = (slot: Slot) => slot.queue.length + (slot.current ? 1 : 0);

function terminate(proc: ChildProcessWithoutNullStreams): void {
  proc.kill("SIGTERM");
  // A compile stuck in native code or a tight loop may ignore SIGTERM.
  const hardKill = setTimeout(() => proc.kill("SIGKILL"), KILL_GRACE_MS);
  hardKill.unref();
  proc.once("exit", () => clearTimeout(hardKill));
}

/**
 * A pool of Groovy daemons. Daemons start lazily, take the least-loaded job queue, and are replaced when they die or
 * time out; a daemon that dies or times out fails only the job it was running, the jobs waiting behind it are moved
 * (see {@link ActionValidationService._die}). A start that fails is retried in the background with a backoff, so a pod
 * recovers without incoming traffic. Everything that stops
 * a job from getting an answer (busy, timeout, daemon gone, cannot start) is a {@link ValidationUnavailableError};
 * compile errors in the user's code are ordinary results.
 */
export class ActionValidationService {
  private readonly _slots: Slot[];
  private readonly timeoutMs: number;
  private readonly maxQueue: number;
  private readonly packageQueueCap: number;
  private readonly javaOpts: string;
  private _pending = 0;
  private _pendingPackage = 0;
  private _closed = false;
  // Cleared when spawning `nice` fails with ENOENT (a minimal image without it).
  private _nice = true;
  private _busyLoggedAt = 0;
  private _busySuppressed = 0;

  constructor(options: ActionValidationServiceOptions = {}) {
    const config = getConfig().groovy;
    this.timeoutMs = options.timeoutMs ?? config.jobTimeoutMs;
    this.maxQueue = options.maxQueue ?? config.maxQueue;
    // MCP callers keep at least 20% of the queue (and at least one slot) however much packaging is waiting.
    this.packageQueueCap = Math.max(1, this.maxQueue - Math.max(1, Math.floor(this.maxQueue * 0.2)));
    this.javaOpts = `${options.javaOpts ?? config.javaOpts ?? DEFAULT_JAVA_OPTS} ${GRAPE_OFF}`;
    this._slots = Array.from({length: options.poolSize ?? config.poolSize}, (_unused, id) => ({
      id, startedAt: 0, stderrWindowStart: 0, stderrLines: 0,
      proc: null, ready: false, buffer: "", queue: [], current: null, timer: null, failures: 0, retryTimer: null, recycle: false,
    }));
  }

  /**
   * Validates a single action definition (Groovy code). Field references are
   * normalized before being sent to the Groovy compiler.
   */
  validate(definition: string, options?: ValidationRequestOptions): Promise<ActionValidationResult> {
    // Operator maintenance (admin API) is checked where a validation starts, not for each job inside a validation that is
    // already running (the process rule uses validateWithFunctions/validateFunction): in-flight work finishes.
    if (getControlPlane().maintenance().validation) return Promise.reject(maintenanceError());
    return this._request({source: normalizeFieldRefs(definition)}, options);
  }

  /**
   * Validates an action with an associated set of process-scoped `<function>`
   * definitions. The functions are injected so bare (non-DSL) calls in the
   * action resolve against them.
   *
   * The `definition` must already be normalized (field references rewritten to
   * typed declarations) — the caller is responsible for that.
   */
  validateWithFunctions(
    definition: string,
    functions: CompiledFunction[] = [],
    options?: ValidationRequestOptions,
  ): Promise<ActionValidationResult> {
    return this._request({source: definition, functions}, options);
  }

  /**
   * Validates a single `<function>` body (a Groovy closure) in isolation.
   */
  validateFunction(body: string, options?: ValidationRequestOptions): Promise<ActionValidationResult> {
    return this._request({function: body}, options);
  }

  /**
   * Snapshot for readiness probes. `ready` is true when at least one daemon is up, or at least one slot is still
   * startable (not yet started, or fewer than three failed starts in a row). It is false only when no daemon runs and
   * every slot has failed three starts in a row (for example no groovy on PATH); the background retries keep going, so
   * it turns true again by itself once a start succeeds. One bad slot never makes a pool with a working slot unready.
   * `queueLength` counts waiting and running jobs.
   */
  health(): {ready: boolean; daemons: number; healthyDaemons: number; queueLength: number} {
    const healthy = this._slots.filter(slot => slot.proc && slot.ready).length;
    return {
      ready: healthy > 0 || this._slots.some(slot => slot.failures < MAX_START_FAILURES),
      daemons: this._slots.length,
      healthyDaemons: healthy,
      queueLength: this._pending,
    };
  }

  /** Jobs a daemon is compiling right now (the rest of `health().queueLength` is waiting). */
  inflight(): number {
    return this._slots.filter(slot => slot.current).length;
  }

  /**
   * Starts every daemon and compiles one trivial action on each, so the first user request does not pay for the cold
   * JVM. Never throws; when no daemon comes up the pool is reported as not ready.
   */
  async warmUp(): Promise<void> {
    if (this._closed) return;
    const results = await Promise.allSettled(this._slots.map(slot => {
      const {job, promise} = this._job({source: "int warmUp = 1"}, "mcp");
      this._submit(slot, job);
      return promise;
    }));
    const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failed) getLogger().warn({event: "groovy.warmup_failed", reason: clip(String(failed.reason?.message ?? failed.reason))}, "Groovy validator warm-up failed");
    // Nothing came up: report not ready now (the retries are already scheduled).
    if (this.health().healthyDaemons === 0) for (const slot of this._slots) slot.failures = Math.max(slot.failures, MAX_START_FAILURES);
  }

  /**
   * Replaces the running daemons with fresh ones (operator action, for a JVM that is wedged or degraded). Never fails a job:
   * an idle daemon is replaced at once, a busy one when its running job has ended; jobs waiting behind it are then
   * answered by the new daemon. Not a fault: no failure is counted and the restart metric is not touched. A slot that
   * never started stays lazy. Returns how many daemons were replaced now (`restarted`) and how many were newly marked
   * to be replaced later (`deferred`); a slot already marked is not counted again.
   */
  restartDaemons(): {restarted: number; deferred: number} {
    let restarted = 0;
    let deferred = 0;
    if (this._closed) return {restarted, deferred};
    for (const slot of this._slots) {
      if (!slot.proc || slot.recycle) continue;
      if (slot.current) {
        slot.recycle = true;
        deferred++;
      } else {
        this._recycle(slot);
        restarted++;
      }
    }
    return {restarted, deferred};
  }

  private _recycle(slot: Slot): void {
    const proc = slot.proc!;
    slot.proc = null; // the old daemon's exit and error handlers see a replaced process and ignore it
    slot.ready = false;
    slot.buffer = "";
    slot.recycle = false;
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = null;
    getLogger().info({event: "groovy.daemon.recycle", slot: slot.id}, "Replacing Groovy daemon on request");
    terminate(proc);
    this._start(slot);
  }

  /** Stops every daemon and fails the requests that are still waiting. Final: later requests are refused. */
  close(): void {
    this._closed = true;
    for (const slot of this._slots) {
      if (slot.retryTimer) clearTimeout(slot.retryTimer);
      slot.retryTimer = null;
      this._die(slot, new ValidationUnavailableError("Groovy validator daemon exited (closed)"), false);
    }
  }

  private _request(request: Record<string, unknown>, {source = "mcp", signal}: ValidationRequestOptions = {}): Promise<ActionValidationResult> {
    if (signal?.aborted) return Promise.reject(abortError());
    if (this._closed) return Promise.reject(new ValidationUnavailableError("Groovy validator is closed"));
    const tooDeep = nestingIssue(request);
    if (tooDeep) return Promise.resolve({valid: false, issues: [tooDeep]});
    if (this._pending >= this.maxQueue || (source === "package" && this._pendingPackage >= this.packageQueueCap)) {
      this._logBusy(source);
      return Promise.reject(new ValidationUnavailableError("Groovy validator is busy; retry later"));
    }
    const {job, promise} = this._job(request, source, signal);
    // Started here, in the caller's context, so it is a child of the validation/MCP span.
    job.span = startSpan("groovy.job", {source});
    this._submit(this._pick()!, job);
    return promise;
  }

  /**
   * The least-loaded slot (a slot whose starts keep failing counts as heavily loaded, so a working one is preferred;
   * on a tie one with a process wins). Chosen synchronously, so the load seen includes every job submitted before.
   */
  private _pick(exclude?: Slot): Slot | undefined {
    const weight = (slot: Slot) => load(slot) + (slot.failures > 0 && !slot.proc ? 1_000_000 : 0);
    let best: Slot | undefined;
    for (const slot of this._slots) {
      if (slot === exclude) continue;
      if (!best || weight(slot) < weight(best) || (weight(slot) === weight(best) && slot.proc && !best.proc)) best = slot;
    }
    return best;
  }

  private _logBusy(source: JobSource): void {
    const now = Date.now();
    if (now - this._busyLoggedAt < BUSY_LOG_INTERVAL_MS) {
      this._busySuppressed++;
      return;
    }
    getLogger().warn({
      event: "groovy.queue.busy", pending: this._pending, max_queue: this.maxQueue, source, suppressed: this._busySuppressed,
    }, "Groovy validator queue is full");
    this._busyLoggedAt = now;
    this._busySuppressed = 0;
  }

  private _job(request: Record<string, unknown>, source: JobSource, signal?: AbortSignal) {
    let job!: Job;
    const promise = new Promise<ActionValidationResult>((resolve, reject) => {
      job = {request, source, signal, resolve, reject, queuedAt: Date.now(), requeues: 0};
    });
    return {job, promise};
  }

  private _submit(slot: Slot, job: Job): void {
    this._pending++;
    if (job.source === "package") this._pendingPackage++;
    if (job.signal) {
      job.onAbort = () => {
        const queue = job.slot?.queue;
        const index = queue ? queue.indexOf(job) : -1;
        if (index === -1) return; // running: let it finish
        queue!.splice(index, 1);
        this._settle(job, "aborted", () => job.reject(abortError()));
      };
      job.signal.addEventListener("abort", job.onAbort, {once: true});
    }
    this._enqueue(slot, job);
  }

  private _enqueue(slot: Slot, job: Job): void {
    job.slot = slot;
    slot.queue.push(job);
    this._pump(slot);
  }

  /** Every job leaves through here exactly once. */
  private _settle(job: Job, result: string, outcome: () => void): void {
    if (job.onAbort) job.signal?.removeEventListener("abort", job.onAbort);
    if (job.span) {
      const now = Date.now();
      const startedAt = job.startedAt ?? now;
      job.span.setAttributes({
        queue_wait_ms: startedAt - job.queuedAt, duration_ms: now - startedAt, result, timeout: result === "timeout",
      });
      if (result !== "ok" && result !== "invalid") job.span.setStatus({code: SpanStatusCode.ERROR});
      job.span.end();
    }
    this._pending--;
    if (job.source === "package") this._pendingPackage--;
    outcome();
  }

  /** Sends the next waiting job to the daemon, starting it first when needed. One job at a time per daemon. */
  private _pump(slot: Slot): void {
    if (this._closed || slot.current || slot.queue.length === 0) return;
    if (!slot.proc) {
      this._start(slot);
      return;
    }
    if (!slot.ready) return;
    const job = slot.queue.shift()!;
    slot.current = job;
    job.startedAt = Date.now();
    slot.timer = setTimeout(() => {
      recordGroovyTimeout();
      getLogger().warn({event: "groovy.daemon.timeout", slot: slot.id, phase: "job", timeout_ms: this.timeoutMs}, "Groovy job timed out; restarting the daemon");
      this._die(slot, new ValidationUnavailableError(`Groovy validator timed out after ${this.timeoutMs} ms`), true, "timeout");
    }, this.timeoutMs);
    slot.timer.unref();
    slot.proc.stdin.write(JSON.stringify(job.request) + "\n");
  }

  private _start(slot: Slot): void {
    if (this._closed) return;
    if (slot.retryTimer) clearTimeout(slot.retryTimer);
    slot.retryTimer = null;
    const validatorPath = path.join(paths.groovyDir, "Validator.groovy");
    const command = this._nice ? "nice" : "groovy";
    const args = this._nice ? ["-n", NICE_LEVEL, "groovy", validatorPath] : [validatorPath];
    const env: NodeJS.ProcessEnv = {JAVA_OPTS: this.javaOpts};
    for (const name of DAEMON_ENV) if (process.env[name] !== undefined) env[name] = process.env[name];

    getLogger().info({event: "groovy.daemon.start", slot: slot.id, command}, "Starting Groovy action validator daemon");
    slot.startedAt = Date.now();
    let proc: ChildProcessWithoutNullStreams;
    try {
      proc = spawn(command, args, {stdio: ["pipe", "pipe", "pipe"], env});
    } catch (err) {
      // spawn throws for a few failures (EAGAIN, an invalid argument) instead of emitting "error".
      this._die(slot, new ValidationUnavailableError(`Groovy validator cannot start: ${(err as Error).message}`), true);
      return;
    }
    slot.proc = proc;
    slot.ready = false;
    slot.buffer = "";
    // A daemon that was replaced (after a timeout) may still report late; ignore it.
    const current = () => slot.proc === proc;

    // Decode here: a multi-byte character can be split across two chunks.
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      if (current()) this._onData(slot, chunk);
    });
    proc.stderr.on("data", (chunk: Buffer) => this._onStderr(slot, chunk.toString()));
    proc.stdin.on("error", (err) => {
      if (current()) this._die(slot, new ValidationUnavailableError(`Groovy validator stdin error: ${err.message}`), true);
    });
    proc.on("error", (err: NodeJS.ErrnoException) => {
      if (!current()) return;
      if (command === "nice" && err.code === "ENOENT") {
        getLogger().warn({event: "groovy.nice_unavailable"}, "`nice` is not available; starting Groovy without lowering its priority");
        this._nice = false;
        if (slot.timer) clearTimeout(slot.timer);
        slot.proc = null;
        this._start(slot);
        return;
      }
      this._die(slot, new ValidationUnavailableError(`Groovy validator cannot start: ${err.message}`), true);
    });
    proc.on("exit", (code) => {
      if (current()) this._die(slot, new ValidationUnavailableError(`Groovy validator daemon exited (code ${code})`), true, "exit", code);
    });

    slot.timer = setTimeout(() => {
      getLogger().warn({event: "groovy.daemon.timeout", slot: slot.id, phase: "start", timeout_ms: START_TIMEOUT_MS}, "Groovy daemon did not become ready in time");
      this._die(slot, new ValidationUnavailableError(`Groovy validator did not become ready within ${START_TIMEOUT_MS} ms`), true, "timeout");
    }, START_TIMEOUT_MS);
    slot.timer.unref();
  }

  /** Stderr may echo user code, so it is clipped and rate limited per daemon; only exception-like lines are warnings. */
  private _onStderr(slot: Slot, text: string): void {
    for (const line of text.split("\n").map(l => l.trim()).filter(Boolean)) {
      const now = Date.now();
      if (now - slot.stderrWindowStart >= STDERR_WINDOW_MS) {
        slot.stderrWindowStart = now;
        slot.stderrLines = 0;
      }
      slot.stderrLines++;
      if (slot.stderrLines > STDERR_LINES_PER_MINUTE + 1) continue;
      if (slot.stderrLines === STDERR_LINES_PER_MINUTE + 1) {
        getLogger().warn({event: "groovy.daemon.stderr_suppressed", slot: slot.id, limit_per_minute: STDERR_LINES_PER_MINUTE},
          "Groovy daemon stderr rate limit reached; further lines are dropped until the minute ends");
        continue;
      }
      getLogger()[EXCEPTION_LIKE.test(line) ? "warn" : "debug"]({event: "groovy.daemon.stderr", slot: slot.id, line: clip(line)}, "Groovy daemon stderr");
    }
  }

  private _onData(slot: Slot, data: string): void {
    slot.buffer += data;
    let newlineIndex: number;
    while ((newlineIndex = slot.buffer.indexOf("\n")) !== -1) {
      const line = slot.buffer.slice(0, newlineIndex).trim();
      slot.buffer = slot.buffer.slice(newlineIndex + 1);
      if (line) this._onLine(slot, line);
    }
  }

  private _onLine(slot: Slot, line: string): void {
    if (!slot.ready) {
      // The daemon prints {"ready":true} once its delegate is compiled; the job timeout must not include that.
      if (/^\{\s*"ready"\s*:\s*true\s*\}$/.test(line)) {
        slot.ready = true;
        slot.failures = 0;
        getLogger().info({event: "groovy.daemon.ready", slot: slot.id, startup_ms: Date.now() - slot.startedAt}, "Groovy daemon ready");
        if (slot.timer) clearTimeout(slot.timer);
        slot.timer = null;
        this._pump(slot);
      } else {
        getLogger().warn({event: "groovy.daemon.protocol", slot: slot.id, detail: "output before ready", line: clip(line)}, "Unexpected Groovy daemon output");
      }
      return;
    }
    const job = slot.current;
    if (!job) {
      getLogger().warn({event: "groovy.daemon.protocol", slot: slot.id, detail: "response without request", line: clip(line)}, "Unexpected Groovy daemon output");
      return;
    }
    let result: ActionValidationResult;
    try {
      const parsed = JSON.parse(line);
      result = {valid: parsed.ok === true, issues: Array.isArray(parsed.issues) ? parsed.issues : []};
    } catch {
      // The JVM itself prints to stdout when it dies ("Terminating due to java.lang.OutOfMemoryError"); either way the
      // protocol is no longer trustworthy, so the daemon is replaced.
      this._die(slot, new ValidationUnavailableError(`Invalid response from Groovy validator: ${clip(line)}`), true);
      return;
    }
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = null;
    slot.current = null;
    this._settle(job, result.valid ? "ok" : "invalid", () => job.resolve(result));
    if (slot.recycle) {
      // Jobs still queued on this slot stay there; the new daemon takes them as soon as it is ready.
      this._recycle(slot);
      return;
    }
    this._pump(slot);
  }

  /**
   * Takes the daemon out of the slot and kills it. Only the running job is failed (it is the one that timed out or
   * died with the daemon); jobs that were still waiting behind it never ran, so they are moved to the least-loaded
   * slot (the slot's own replacement included) and answered there. A job moved once is not moved again: after a second
   * displacement it gets the 503 too, so no sequence of dying daemons can keep a job circulating.
   *
   * `fault` is false for close(): everything is failed, nothing restarts. After a fault a daemon that had been ready is
   * replaced at once; one that never became ready counts as a failed start and is retried in the background with a
   * backoff (a request that arrives sooner starts it sooner), and its waiting jobs go to the other slots, if any.
   */
  private _die(slot: Slot, err: ValidationUnavailableError, fault: boolean, cause: "timeout" | "exit" = "exit", exitCode?: number | null): void {
    const proc = slot.proc;
    const wasReady = slot.ready;
    slot.proc = null;
    slot.ready = false;
    slot.recycle = false; // the daemon is being replaced anyway
    slot.buffer = "";
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = null;
    const running = slot.current;
    const waiting = slot.queue;
    slot.current = null;
    slot.queue = [];
    if (running) this._settle(running, cause === "timeout" ? "timeout" : "daemon_exit", () => running.reject(err));
    if (proc) terminate(proc);
    if (!fault) {
      for (const job of waiting) this._settle(job, "dropped", () => job.reject(err));
      return;
    }
    // A timeout has its own event (groovy.daemon.timeout); every other loss of a daemon is an exit.
    if (cause === "exit") {
      getLogger().error({event: "groovy.daemon.exit", slot: slot.id, code: exitCode, reason: clip(err.message), was_ready: wasReady}, "Groovy daemon lost");
    }
    if (wasReady) {
      recordGroovyRestart();
      getLogger().info({event: "groovy.daemon.restart", slot: slot.id}, "Restarting Groovy daemon");
      this._start(slot);
    } else {
      slot.failures++;
      const delay = Math.min(RESTART_BACKOFF_BASE_MS * 2 ** (slot.failures - 1), RESTART_BACKOFF_MAX_MS);
      getLogger().warn({event: "groovy.daemon.restart_scheduled", slot: slot.id, failures: slot.failures, delay_ms: delay}, "Groovy daemon failed to start; retrying in the background");
      if (!this._closed) {
        slot.retryTimer = setTimeout(() => {
          slot.retryTimer = null;
          if (!slot.proc) this._start(slot);
        }, delay);
        slot.retryTimer.unref();
      }
    }
    // A slot that failed to start has nothing to move its jobs to unless another slot exists.
    const exclude = wasReady ? undefined : slot;
    for (const job of waiting) {
      const target = job.requeues < MAX_REQUEUES ? this._pick(exclude) : undefined;
      if (!target) {
        this._settle(job, "dropped", () => job.reject(err));
        continue;
      }
      job.requeues++;
      this._enqueue(target, job);
    }
  }
}

/** The ordinary compile issue for code nested too deeply for the Groovy parser, or undefined when the request is fine. */
function nestingIssue(request: Record<string, unknown>): ActionValidationIssue | undefined {
  const message = (what: string) => ({
    rule: "compile", severity: "error" as const,
    message: `${what} is nested more than ${MAX_NESTING_DEPTH} levels deep (brackets, blocks, generic types or string templates). Flatten it; the validator refuses such code.`,
  });
  if (typeof request.source === "string" && exceedsNesting(request.source)) return message("The code");
  if (typeof request.function === "string" && exceedsNesting(request.function)) return message("The function body");
  if (Array.isArray(request.functions)) {
    for (const fn of request.functions as CompiledFunction[]) {
      if (typeof fn?.body === "string" && exceedsNesting(fn.body)) return message(`Function "${String(fn.name).slice(0, 60)}"`);
    }
  }
  return undefined;
}

const actionValidationService = getSingleton(
  "netgrif.petriflow.ai/action-validation",
  () => new ActionValidationService(),
);
export default actionValidationService;
