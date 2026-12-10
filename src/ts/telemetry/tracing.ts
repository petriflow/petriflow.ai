import {SpanStatusCode, trace, type Attributes, type Span} from "@opentelemetry/api";

const tracer = () => trace.getTracer("petriflow-mcp");

/**
 * Runs `fn` inside an active span (a child of whatever span is current, e.g. the HTTP server span). Without an SDK the
 * tracer is a no-op. A thrown error marks the span failed and is rethrown unchanged; the message is not recorded
 * because it can echo user input.
 */
export function withSpan<T>(name: string, attributes: Attributes, fn: (span: Span) => Promise<T>): Promise<T> {
  return tracer().startActiveSpan(name, {attributes}, async (span) => {
    try {
      return await fn(span);
    } catch (error) {
      span.setStatus({code: SpanStatusCode.ERROR});
      span.setAttribute("error.type", (error as Error)?.name ?? "Error");
      throw error;
    } finally {
      span.end();
    }
  });
}

/** For spans that start and end in different places (a queued Groovy job). Parent = the span active right now. */
export function startSpan(name: string, attributes: Attributes): Span {
  return tracer().startSpan(name, {attributes});
}
