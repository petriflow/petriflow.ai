import {NodeSDK} from "@opentelemetry/sdk-node";

export interface FinishedSpan {
  name: string;
  attributes: Record<string, unknown>;
  parentSpanContext?: {spanId: string};
  spanContext(): {traceId: string; spanId: string};
  status: {code: number};
}

/** Starts the real NodeSDK with a collecting span processor (no sdk-trace import needed). Call once per test file. */
export function startSpanCollection() {
  const spans: FinishedSpan[] = [];
  const sdk = new NodeSDK({
    spanProcessors: [{
      onStart() {},
      onEnd(span: unknown) { spans.push(span as FinishedSpan); },
      forceFlush: async () => {},
      shutdown: async () => {},
    }],
    metricReaders: [],
    instrumentations: [],
    autoDetectResources: false,
  } as never);
  sdk.start();
  const byName = (name: string) => spans.filter((span) => span.name === name);
  return {spans, byName, stop: () => sdk.shutdown(), clear: () => { spans.length = 0; }};
}

export const parentOf = (child: FinishedSpan, spans: FinishedSpan[]) =>
  spans.find((candidate) => candidate.spanContext().spanId === child.parentSpanContext?.spanId);
