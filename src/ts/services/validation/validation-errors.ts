/** The validator cannot answer right now (busy, timed out, not installed). Callers answer 503, never "invalid". */
export class ValidationUnavailableError extends Error {
  readonly statusCode = 503;

  constructor(message: string, readonly retryAfterSeconds = 5) {
    super(message);
    this.name = "ValidationUnavailableError";
  }
}

/**
 * True for a {@link ValidationUnavailableError} from any copy of this module. The xmcp adapter bundle and the main
 * process each carry their own copy of the classes while sharing the service singletons, so `instanceof` is false for
 * an error thrown by the other copy (seen end to end: the tool leaked the raw message). Use this, not `instanceof`.
 */
export function isValidationUnavailableError(err: unknown): err is ValidationUnavailableError {
  return err instanceof Error && err.name === "ValidationUnavailableError";
}

/** The error a job is rejected with when its caller aborted it before it ran: a `DOMException` named `AbortError`. */
export function abortError(): Error {
  return new DOMException("Groovy validation was aborted", "AbortError");
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

/** What an MCP tool returns, as an error result, when the validator cannot answer; the model may retry. */
export function unavailableToolResult() {
  return {isError: true, content: [{type: "text" as const, text: "validator busy/unavailable, retry later"}]};
}

/** Validation is switched off by an operator (admin maintenance). The reason an operator gave is never part of the message. */
export function maintenanceError(): ValidationUnavailableError {
  return new ValidationUnavailableError("Validation is in maintenance; retry later", 30);
}

/**
 * `busy` (queue full), `timeout` and `disabled` (operator maintenance) are the causes the operator acts on differently;
 * everything else is plain `error`.
 */
export function unavailableOutcome(err: ValidationUnavailableError): "busy" | "timeout" | "disabled" | "error" {
  if (/maintenance/i.test(err.message)) return "disabled";
  if (/busy/i.test(err.message)) return "busy";
  if (/timed out/i.test(err.message)) return "timeout";
  return "error";
}
