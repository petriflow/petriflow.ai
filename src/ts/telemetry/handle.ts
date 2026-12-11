import {getSingleton} from "../services/core/singleton-registry.service";

/** The running SDK, if telemetry.ts started one; shared across module graphs so shutdown can flush it. */
interface TelemetryHandle {
  shutdown?: () => Promise<void>;
  /** Serves the Prometheus scrape; set only when `OTEL_METRICS_EXPORTER` includes `prometheus`. */
  prometheus?: {getMetricsRequestHandler(req: unknown, res: unknown): void};
}

export const telemetryHandle = (): TelemetryHandle => getSingleton<TelemetryHandle>("netgrif.petriflow.ai/telemetry", () => ({}));

/** Flushes and stops the SDK; a no-op without one. Never throws. */
export async function shutdownTelemetry(): Promise<void> {
  try {
    await telemetryHandle().shutdown?.();
  } catch {
    // Exporting is best effort at exit.
  }
}
