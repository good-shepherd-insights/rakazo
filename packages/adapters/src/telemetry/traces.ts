import type { TracerProvider } from "@opentelemetry/sdk-trace";

/** A process's OTLP tracer provider, created on first use; the OTel SDK loads only then. */
export interface Traces {
  provider(): Promise<TracerProvider>;
  /** Exports the spans still buffered and ends the provider; the next use creates a new one. */
  shutdown(): Promise<void>;
}

export function createTraces(): Traces {
  let provider: Promise<TracerProvider> | undefined;
  return {
    provider() {
      provider ??= import("./otel-traces.js").then(({ createTraceProvider }) =>
        createTraceProvider(),
      );
      return provider;
    },
    async shutdown() {
      const current = provider;
      provider = undefined;
      await (await current)?.shutdown();
    },
  };
}
