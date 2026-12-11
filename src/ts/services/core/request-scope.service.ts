import {AsyncLocalStorage} from "node:async_hooks";
import {getSingleton} from "./singleton-registry.service";

/** `disabled`: an operator switched the tool off, or validation is in maintenance. */
export type McpOutcome = "ok" | "error" | "rejected_limits" | "busy" | "timeout" | "aborted" | "disabled";

/** What the code running for one HTTP/MCP request may need to know without having it passed down every call. */
export interface RequestScope {
  /** Request id of the HTTP request (the `X-Request-Id` the client also gets). */
  reqId?: string;
  /** Aborted when the MCP client goes away; validators drop queued work on it. */
  signal?: AbortSignal;
  /** A tool that knows better than the result shape why it failed records it here for the access/mcp log. */
  outcome?: McpOutcome;
}

// The xmcp adapter graph and the main graph each have a copy of this module; they must share one storage.
const storage = getSingleton("netgrif.petriflow.ai/request-scope", () => new AsyncLocalStorage<RequestScope>());

export function runInScope<T>(scope: RequestScope, callback: () => T): T {
  return storage.run(scope, callback);
}

export function currentScope(): RequestScope | undefined {
  return storage.getStore();
}

/** The cancellation signal of the MCP request being served, if any (undefined outside a request, e.g. in unit tests). */
export function currentSignal(): AbortSignal | undefined {
  return storage.getStore()?.signal;
}

/** Called by a tool that caught a failure whose cause the generic result classification cannot see. */
export function noteOutcome(outcome: McpOutcome): void {
  const scope = storage.getStore();
  if (scope) scope.outcome = outcome;
}
