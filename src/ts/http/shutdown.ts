import type {FastifyBaseLogger} from "fastify";

export interface ShutdownServer {
  /** Stops accepting and resolves when in-flight requests are done (Fastify `app.close()`). */
  close(): Promise<unknown>;
  /** Drops connections with no request in flight (`app.server.closeIdleConnections()`). */
  closeIdleConnections(): void;
  /** Drops every connection, including active ones (`app.server.closeAllConnections()`). */
  destroyConnections(): void;
}

export interface ShutdownDeps {
  readiness: {startDraining(): void};
  delayMs: number;
  graceMs: number;
  servers: ShutdownServer[];
  /** Runs after the servers are closed, e.g. stops the Groovy daemon. */
  closeServices(): void | Promise<void>;
  exit(code: number): void;
  log: Pick<FastifyBaseLogger, "info" | "warn" | "error" | "fatal">;
}

export interface Shutdown {
  signal(name: string): void;
  fatal(event: string, error: unknown): void;
}

/** A hung service close must not keep a crashing or force-stopped process alive. */
const SERVICE_CLOSE_LIMIT_MS = 2000;
/**
 * `close()` drops idle connections once, but a keep-alive connection that finishes its request afterwards stays open
 * until the keep-alive timeout (75 s by default), which would eat the whole grace period. So sweep while closing.
 */
const IDLE_SWEEP_MS = 250;

/**
 * idle -> draining (readiness 503 now, listeners still open while endpoint removal propagates)
 *      -> closing  (after `delayMs`, or at a second signal: stop accepting, wait for in-flight requests, at most `graceMs`)
 *      -> exit 0, or exit 1 when forced (grace elapsed, second signal while closing, close failed, fatal error).
 */
export function createShutdown(deps: ShutdownDeps): Shutdown {
  const {log} = deps;
  let phase: "idle" | "draining" | "closing" | "done" = "idle";
  let delayTimer: ReturnType<typeof setTimeout> | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let sweepTimer: ReturnType<typeof setInterval> | undefined;

  async function closeServices(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(() => deps.closeServices()),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            log.warn({event: "shutdown.close_services_timeout", limitMs: SERVICE_CLOSE_LIMIT_MS}, "Closing services took too long; exiting anyway");
            resolve();
          }, SERVICE_CLOSE_LIMIT_MS);
        }),
      ]);
    } catch (err) {
      log.error({event: "shutdown.close_services_failed", err}, "Closing services failed");
    } finally {
      clearTimeout(timer);
    }
  }

  async function finish(code: number, destroy: boolean): Promise<void> {
    if (phase === "done") return;
    phase = "done";
    clearTimeout(delayTimer);
    clearTimeout(graceTimer);
    clearInterval(sweepTimer);
    if (destroy) {
      for (const server of deps.servers) {
        try { server.destroyConnections(); } catch (err) { log.error({event: "shutdown.destroy_failed", err}, "Destroying connections failed"); }
      }
    }
    await closeServices();
    deps.exit(code);
  }

  async function beginClose(): Promise<void> {
    // The delay timer, a second signal and a fatal error can all get here; only the first from "draining" counts.
    if (phase !== "draining") return;
    clearTimeout(delayTimer);
    phase = "closing";
    log.info({event: "shutdown.closing", graceMs: deps.graceMs}, "Draining in-flight requests");
    graceTimer = setTimeout(() => {
      log.error({event: "shutdown.forced", graceMs: deps.graceMs}, "Grace period elapsed; forcing stop");
      void finish(1, true);
    }, deps.graceMs);
    const closing = Promise.allSettled(deps.servers.map((server) => server.close()));
    sweepTimer = setInterval(() => {
      for (const server of deps.servers) server.closeIdleConnections();
    }, IDLE_SWEEP_MS);
    const results = await closing;
    if (phase !== "closing") return;
    const failed = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    for (const result of failed) log.error({event: "shutdown.close_failed", err: result.reason}, "Closing server failed");
    await finish(failed.length > 0 ? 1 : 0, false);
  }

  return {
    signal(name) {
      if (phase === "idle") {
        phase = "draining";
        deps.readiness.startDraining();
        log.info({event: "shutdown.draining", signal: name, delayMs: deps.delayMs}, "Shutdown requested; not ready");
        delayTimer = setTimeout(() => { void beginClose(); }, deps.delayMs);
      } else if (phase === "draining") {
        // A second signal while waiting for endpoint removal means "stop now": skip the wait, still drain gracefully.
        log.info({event: "shutdown.skip_delay", signal: name}, "Second signal; ending the shutdown delay");
        void beginClose();
      } else if (phase === "closing") {
        log.warn({event: "shutdown.forced", signal: name}, "Second signal while draining; forcing stop");
        void finish(1, true);
      } else {
        log.info({event: "shutdown.duplicate_signal", signal: name}, "Shutdown already in progress");
      }
    },
    fatal(event, error) {
      log.fatal({event, err: error}, "Fatal error; exiting");
      void finish(1, true);
    },
  };
}

/** Routes process signals and fatal errors to the shutdown. `proc` is injectable for tests. */
export function installProcessHandlers(proc: Pick<NodeJS.Process, "on">, shutdown: Shutdown): void {
  proc.on("SIGTERM", () => shutdown.signal("SIGTERM"));
  proc.on("SIGINT", () => shutdown.signal("SIGINT"));
  proc.on("uncaughtException", (error) => shutdown.fatal("uncaughtException", error));
  proc.on("unhandledRejection", (reason) => shutdown.fatal("unhandledRejection", reason));
}
