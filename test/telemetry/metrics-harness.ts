import {metrics} from "@opentelemetry/api";
import {MeterProvider, MetricReader, type MetricData} from "@opentelemetry/sdk-metrics";

class CollectingReader extends MetricReader {
  protected onForceFlush(): Promise<void> { return Promise.resolve(); }
  protected onShutdown(): Promise<void> { return Promise.resolve(); }
}

/** Registers an in-memory SDK as the global meter provider; call before the first metric is recorded. */
export function installMetricsSdk() {
  const reader = new CollectingReader();
  metrics.setGlobalMeterProvider(new MeterProvider({readers: [reader]}));
  return {
    async collect(): Promise<MetricData[]> {
      const {resourceMetrics} = await reader.collect();
      return resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics);
    },
  };
}

export function points(all: MetricData[], name: string): Array<{attributes: Record<string, unknown>; value: any}> {
  const metric = all.find((candidate) => candidate.descriptor.name === name);
  return metric ? metric.dataPoints.map((point) => ({attributes: point.attributes as Record<string, unknown>, value: point.value})) : [];
}
