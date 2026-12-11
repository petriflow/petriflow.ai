import {diag, DiagLogLevel, type DiagLogger} from "@opentelemetry/api";
import {allowLog, getLogger} from "../services/core/logger.service";

const MAX_MESSAGE = 200;
const PER_CLASS_WINDOW_MS = 60_000;

/**
 * Message class: the text with digits and quoted/bracketed parts removed, so "export failed (attempt 3)" and "(attempt 4)"
 * share one budget. The set of classes is the SDK's own fixed message catalogue; allowLog caps it anyway.
 */
const classOf = (message: string) => message.replace(/\d+/g, "#").replace(/["'(\[{].*$/, "").slice(0, 80);

/** Uncaught exporter errors arrive as a JSON dump of the exception with its stack; keep name and message only. */
function readable(message: string): string {
  if (!message.startsWith("{")) return message;
  try {
    const {name, message: text} = JSON.parse(message) as {name?: unknown; message?: unknown};
    return `${String(name ?? "Error")}: ${String(text ?? "")}`;
  } catch {
    return message;
  }
}

function report(level: "error" | "warn", raw: unknown, args: unknown[]): void {
  if (typeof raw !== "string") return;
  const message = readable(raw);
  const {allowed, suppressed} = allowLog(`otel-diag:${level}:${classOf(message)}`, 1, PER_CLASS_WINDOW_MS);
  if (!allowed) return;
  // Only the SDK's own message text, clipped, and the error's name/code: never payloads or arbitrary objects.
  const cause = args.find((arg): arg is Error => arg instanceof Error);
  getLogger()[level]({
    event: "telemetry.diag",
    detail: message.slice(0, MAX_MESSAGE),
    ...(cause ? {error_name: cause.name, error_code: (cause as {code?: unknown}).code} : {}),
    ...(suppressed ? {suppressed} : {}),
  }, "OpenTelemetry reported a problem");
}

const logger: DiagLogger = {
  error: (message, ...args) => report("error", message, args),
  warn: (message, ...args) => report("warn", message, args),
  info: () => {},
  debug: () => {},
  verbose: () => {},
};

/** Routes SDK and exporter errors and warnings (collector unreachable, export timeouts) to the application log. */
export function installDiagLogger(): void {
  diag.setLogger(logger, {logLevel: DiagLogLevel.WARN, suppressOverrideMessage: true});
}
