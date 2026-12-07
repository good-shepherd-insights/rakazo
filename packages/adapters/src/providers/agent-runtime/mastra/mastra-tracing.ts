import type { SpanType } from "@mastra/core/observability";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { bestEffort } from "@rakazo/logging";
import type { Traces } from "../../../telemetry/traces.js";

// hand-rolled: HR-88 UNAPPROVED (awaiting owner approval)
/** Mastra's tracing through the given provider, by Mastra's OTel bridge. */
async function bridged(tracerProvider: Awaited<ReturnType<Traces["provider"]>>) {
  const [{ OtelBridge }, { Observability, SensitiveDataFilter }] = await Promise.all([
    import("@mastra/otel-bridge"),
    import("@mastra/observability"),
  ]);
  const bridge = new OtelBridge({ tracerProvider });
  // One span per streamed chunk would bury the rest.
  const excludeSpanTypes = ["model_chunk" as SpanType];
  // The bot's instructions and the tools' descriptions stay private, beside Mastra's default filter.
  const instructions = new SensitiveDataFilter({
    sensitiveFields: ["instructions", "toolDescription"],
  });
  const spanOutputProcessors = [instructions, new SensitiveDataFilter()];
  const rakazo = { serviceName: "rakazo", bridge, excludeSpanTypes, spanOutputProcessors };
  return new Observability({ configs: { rakazo } });
}

/**
 * Mastra's tracing, sent through the process's OTLP provider when OTLP is configured; the bridge
 * and the OTel SDK load only then. A setup that fails leaves runs untraced.
 */
export async function observabilityFor(traces?: Traces) {
  if (!traces || !process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()) return undefined;
  return bestEffort("Mastra tracing", traces.provider().then(bridged));
}

/** A run's trace: the ids its spans carry, and its content only when operators capture it. */
export function tracingOptions(request: AgentRunRequest) {
  const hidden = process.env.OTEL_CAPTURE_CONTENT !== "true";
  const metadata = {
    "rakazo.bot.id": request.botId,
    "rakazo.run.id": request.runId,
    "rakazo.routine.id": request.routineId ?? undefined,
  };
  return { metadata, hideInput: hidden, hideOutput: hidden };
}
