import type { Context } from "@opentelemetry/api";
import type { SpanExporter, TracerProvider } from "@opentelemetry/sdk-trace";
import { getLogContext, getLogger } from "@rakazo/logging";

// The OTel packages load on demand: this module is only reached through a dynamic import, and
// bundling inlines it, so static imports here would still load with every server bundle.
const { ROOT_CONTEXT, trace } = await import("@opentelemetry/api");

/** The standard protocol variables pick the encoding, the traces one first. Unset stays JSON. */
function loadOtlpTraceExporter() {
  const protocol =
    process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL?.trim() ||
    process.env.OTEL_EXPORTER_OTLP_PROTOCOL?.trim();
  return protocol === "http/protobuf"
    ? import("@opentelemetry/exporter-trace-otlp-proto")
    : import("@opentelemetry/exporter-trace-otlp-http");
}

/**
 * The SDK reports a refused export nowhere. Warns when exports start failing, then stays quiet
 * until one succeeds again, so a collector outage is one line rather than one per batch.
 */
export function warnOnFailedExport(exporter: SpanExporter): SpanExporter {
  let failing = false;
  return {
    export: (spans, done) =>
      exporter.export(spans, (result) => {
        // ExportResultCode.SUCCESS is 0; its package is not a direct dependency.
        const failed = result.code !== 0;
        if (failed && !failing) {
          // The status and its text only: the error's other fields come from the request and reply.
          const status = (result.error as { code?: unknown } | undefined)?.code;
          getLogger().warn("OTLP trace export failed", { status, reason: result.error?.message });
        }
        failing = failed;
        done(result);
      }),
    forceFlush: () => exporter.forceFlush?.() ?? Promise.resolve(),
    shutdown: () => exporter.shutdown(),
  };
}

/** The process's OTLP tracer provider, from the standard OTLP and service-name variables. */
export async function createTraceProvider(): Promise<TracerProvider> {
  const [
    { BatchSpanProcessor, TracerProvider },
    { OTLPTraceExporter },
    { resourceFromAttributes },
  ] = await Promise.all([
    import("@opentelemetry/sdk-trace"),
    loadOtlpTraceExporter(),
    import("@opentelemetry/resources"),
  ]);
  return new TracerProvider({
    resource: resourceFromAttributes({
      "service.name": process.env.OTEL_SERVICE_NAME?.trim() || "rakazo-worker",
    }),
    // The exporter honors standard OTLP endpoint and header env vars, including /v1/traces.
    spanProcessors: [
      new BatchSpanProcessor({
        exporter: warnOnFailedExport(new OTLPTraceExporter()),
        exportTimeoutMillis: 2_000,
      }),
    ],
  });
}

/** The request or job trace the current log context carries, so a run's spans continue it. */
export function correlatedLogContext(): Context {
  const log = getLogContext();
  const traceId = log["trace.id"];
  const spanId = log["span.id"];
  if (
    typeof traceId !== "string" ||
    !/^[a-f0-9]{32}$/.test(traceId) ||
    /^0+$/.test(traceId) ||
    typeof spanId !== "string" ||
    !/^[a-f0-9]{16}$/.test(spanId) ||
    /^0+$/.test(spanId)
  )
    return ROOT_CONTEXT;
  return trace.setSpanContext(ROOT_CONTEXT, { traceId, spanId, traceFlags: 1, isRemote: true });
}
