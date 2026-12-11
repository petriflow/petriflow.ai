import {recordAdminAction} from "../../telemetry/metrics";

/** `invalid` covers every refusal that is the caller's doing (bad input, unknown target); `error` is the server's. */
export type AdminOutcome = "ok" | "invalid" | "conflict" | "error";

export type AdminActionName =
  | "drain" | "resume" | "groovy_restart" | "batch_delete" | "batch_sweep" | "batch_purge"
  | "flags" | "maintenance" | "log_level" | "sync";

/**
 * One `admin.action` line and one `admin.actions` count per mutating call. The line carries the action, the scope, the
 * outcome and, where it means something, how many things changed: never the names, references, reasons or any other
 * input, because a batch reference or a client reference identifies somebody and a reason is free text.
 */
export function auditAction(
  log: {info(fields: Record<string, unknown>, message: string): void},
  entry: {action: AdminActionName; scope: "instance" | "cluster"; outcome: AdminOutcome; count?: number},
): void {
  recordAdminAction(entry.action, entry.outcome);
  log.info({
    event: "admin.action", action: entry.action, scope: entry.scope, outcome: entry.outcome,
    ...(entry.count !== undefined ? {count: entry.count} : {}),
  }, "Admin action");
}
