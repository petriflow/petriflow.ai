import type {Span} from "@opentelemetry/api";
import {SpanStatusCode} from "@opentelemetry/api";
import {allowLog, getLogger} from "../core/logger.service";
import {withSpan} from "../../telemetry/tracing";
import {recordToolCall} from "../../telemetry/metrics";
import {getControlPlane} from "../admin/admin-state.service";
import {knownToolNames} from "../core/feature-flags.service";
import {currentScope, runInScope, type McpOutcome} from "../core/request-scope.service";

/** The slice of xmcp's middleware context this needs; keeps the service free of the xmcp runtime. */
export interface McpCallContext {
  readonly method: string;
  readonly params?: {readonly name?: unknown} | Readonly<Record<string, unknown>>;
  readonly signal: AbortSignal;
  readonly http?: {readonly id?: string; readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>};
}

interface ToolResult {
  isError?: boolean;
  content?: Array<{type?: string; text?: string}>;
  structuredContent?: {valid?: unknown; issues?: Array<{severity?: string}>};
}

const TOOLS: ReadonlySet<string> = new Set(knownToolNames);
const VALIDATORS = new Set(["validate_process", "validate_action"]);

/** Only a registered tool name is ever logged or used as a metric label; anything a client sends becomes "unknown". */
export function registeredToolName(name: unknown): string {
  return typeof name === "string" && TOOLS.has(name) ? name : "unknown";
}

function textOf(result: ToolResult): string {
  return (result.content ?? []).map((part) => part.text ?? "").join("");
}

/**
 * A tool that knows why it failed notes it; otherwise a Groovy-limit issue in the validation result is `rejected_limits` and
 * any other `isError` is `error`. Tool-input schema violations never get here: xmcp answers them before the middleware.
 */
function classify(result: ToolResult, noted: McpOutcome | undefined): McpOutcome {
  if (noted) return noted;
  if (result.isError) return "error";
  const issues = result.structuredContent?.issues;
  if (issues?.some((issue) => /GROOVY_MAX_/.test(String((issue as {message?: unknown}).message ?? "")))) return "rejected_limits";
  return "ok";
}

/** Same rule as http/request-id.ts: only a short, header- and log-safe id is trusted. */
const VALID_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;
function requestIdHeader(value: string | readonly string[] | undefined): string | undefined {
  const id = typeof value === "string" ? value : value?.[0];
  return id !== undefined && VALID_REQUEST_ID.test(id) ? id : undefined;
}

/** Failures repeat at attack speed (a busy validator, a flood of bad calls): per outcome, 10 lines per 10 s; successes are not limited. */
const LIMIT = 10;
const WINDOW_MS = 10_000;

/**
 * Runs one MCP operation as the span `mcp <method> [<tool>]`, makes its cancellation signal available to the code
 * underneath, records the tool metrics and logs `mcp.call`.
 */
export function observeMcpCall<T>(ctx: McpCallContext, next: () => Promise<T>): Promise<T> {
  const isToolCall = ctx.method === "tools/call";
  const tool = isToolCall ? registeredToolName((ctx.params as {name?: unknown} | undefined)?.name) : undefined;
  return withSpan(
    tool ? `mcp ${ctx.method} ${tool}` : `mcp ${ctx.method}`,
    {"mcp.method": ctx.method, ...(tool ? {"mcp.tool": tool} : {})},
    (span) => runObserved(ctx, next, tool, span),
  );
}

async function runObserved<T>(ctx: McpCallContext, next: () => Promise<T>, tool: string | undefined, span: Span): Promise<T> {
  const started = process.hrtime.bigint();
  const parent = currentScope();
  const scope = {...parent, signal: ctx.signal};
  const reqId = parent?.reqId ?? requestIdHeader(ctx.http?.headers["x-request-id"]);
  const isToolCall = tool !== undefined;
  const elapsed = () => Math.round(Number(process.hrtime.bigint() - started) / 1e4) / 100;

  const finish = (outcome: McpOutcome, extra: Record<string, unknown> = {}, thrown = false) => {
    const durationMs = elapsed();
    span.setAttribute("outcome", outcome);
    if (outcome === "error") span.setStatus({code: SpanStatusCode.ERROR});
    if (tool) recordToolCall(tool, outcome, durationMs);
    let suppressed = 0;
    if (outcome !== "ok") {
      const verdict = allowLog(`mcp.call:${outcome}`, LIMIT, WINDOW_MS);
      if (!verdict.allowed) return;
      suppressed = verdict.suppressed;
    }
    const level = outcome === "ok" ? (isToolCall ? "info" : "debug") : thrown && outcome === "error" ? "error" : "warn";
    getLogger()[level]({
      event: "mcp.call",
      "mcp.method": ctx.method,
      ...(tool ? {"mcp.tool": tool} : {}),
      outcome,
      duration_ms: durationMs,
      reqId,
      ...(suppressed ? {suppressed} : {}),
      ...extra,
    }, "mcp call");
  };

  // An operator's kill switch (admin API): the tool is not run, the caller is told why and may try another tool or retry later.
  if (tool && tool !== "unknown" && getControlPlane().isToolDisabled(tool)) {
    finish("disabled");
    return {
      isError: true,
      content: [{type: "text", text: `Tool "${tool}" is temporarily disabled by the operator`}],
    } as T;
  }

  let result: T;
  try {
    result = await runInScope(scope, next);
  } catch (error) {
    finish(ctx.signal.aborted || (error as Error)?.name === "AbortError" ? "aborted" : "error", {}, true);
    throw error;
  }

  const tr = (result ?? {}) as ToolResult;
  const structured = tool && VALIDATORS.has(tool) ? tr.structuredContent : undefined;
  const issues = Array.isArray(structured?.issues) ? structured.issues : undefined;
  finish(ctx.signal.aborted ? "aborted" : classify(tr, scope.outcome), {
    ...(tr.content ? {result_bytes: textOf(tr).length} : {}),
    ...(structured ? {
      valid: structured.valid === true,
      errors: issues?.filter((issue) => issue.severity === "error").length ?? 0,
      warnings: issues?.filter((issue) => issue.severity === "warning").length ?? 0,
    } : {}),
  });
  return result;
}
