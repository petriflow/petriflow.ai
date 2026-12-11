import {getLogger} from "../core/logger.service";
import {RUNTIME_LOG_LEVELS, type ControlPlane, type DesiredState} from "./admin-state.service";

/** More verbose is higher; the configured `silent` is below everything. */
const verbosity = (level: string): number => RUNTIME_LOG_LEVELS.indexOf(level as typeof RUNTIME_LOG_LEVELS[number]);
/** Node fires a timer set beyond this at once (after 1 ms), which would turn a far deadline into a busy loop. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Applies the temporary log level of the desired state to the process logger. pino children made before a change keep the
 * level they inherited; Fastify makes a child per request and the services log through `getLogger()`, so the new level
 * reaches everything that logs after the change.
 *
 * The level returns to `baseLevel` at the deadline: a timer clears it in the plane, which notifies this effect again.
 * Returns a function that undoes the effect (restores the level, cancels the timer, stops listening).
 */
export function installLogLevelEffect(
  plane: Pick<ControlPlane, "state" | "update" | "subscribe">,
  log: {level: string},
  options: {baseLevel: string},
): () => void {
  let timer: NodeJS.Timeout | undefined;
  let applied: string | undefined;

  const stopTimer = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };

  const apply = (state: DesiredState) => {
    // Observe more, never less: a level quieter than this instance's configured one is not applied, wherever it came from
    // (a route on another replica with a different LOG_LEVEL, or a document written straight into the shared store).
    const wanted = state.logLevel && verbosity(state.logLevel.level) >= verbosity(options.baseLevel) ? state.logLevel : undefined;
    if (!wanted) {
      stopTimer();
      if (applied !== undefined) {
        log.level = options.baseLevel;
        applied = undefined;
        getLogger().info({event: "admin.log_level", level: options.baseLevel, reverted: true}, "Log level back to the configured one");
      }
      return;
    }
    stopTimer();
    if (applied !== wanted.level) {
      log.level = wanted.level;
      applied = wanted.level;
      getLogger().info({event: "admin.log_level", level: wanted.level, reverted: false}, "Temporary log level in force");
    }
    timer = setTimeout(() => {
      timer = undefined;
      // What is still in force decides, not the level this timer was armed for: another source (the cluster-wide level while
      // an instance level ends, or the reverse) may carry on, and then it has to be applied and timed in its turn.
      const current = plane.state();
      if (current.logLevel && current.logLevel.until !== wanted.until) {
        apply(current);
        return;
      }
      // Nothing else: the plane drops an expired level on its own; the update tells every listener, this one included.
      void plane.update({logLevel: null}).catch(() => undefined);
    }, Math.min(Math.max(wanted.until - Date.now(), 0), MAX_TIMER_MS));
    timer.unref();
  };

  apply(plane.state());
  const off = plane.subscribe(apply);
  return () => {
    off();
    stopTimer();
    if (applied !== undefined) {
      log.level = options.baseLevel;
      applied = undefined;
    }
  };
}
