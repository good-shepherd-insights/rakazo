import type { AgentRuntime } from "@rakazo/adapter-kit";
import { createTraces } from "../telemetry/traces.js";
import type { AgentRuntimeKind } from "./agent-runtime-kind.js";
import type { AgentRuntimeOptions } from "./agent-runtime-options.js";
import type { RuntimeModelEndpoint } from "./runtime-model.js";
import { ScriptedAgentRuntime } from "./scripted-runtime.js";

/** The process's trace export, which every runtime this factory builds shares. */
const traces = createTraces();

/** Flushes the traces of the runtimes this factory built as the process stops. */
export async function shutdownTelemetry(): Promise<void> {
  try {
    await traces.shutdown();
  } catch {
    // Export failures are best effort, already warned about once; invalid optional
    // observability configuration must not fail shutdown or log headers.
  }
}

/** The Mastra runtime's module, with Mastra's telemetry off before any Mastra module loads. */
function mastraRuntime() {
  process.env.MASTRA_TELEMETRY_DISABLED = "1";
  return import("../providers/agent-runtime/mastra/mastra-runtime.js");
}

/** The model a run's endpoint names, as the Mastra runtime calls it, for a call outside a run. */
export async function runtimeModel(endpoint: RuntimeModelEndpoint) {
  return (await mastraRuntime()).runModel(endpoint.router);
}

/** Builds the run runtime AGENT_RUNTIME names. Mastra loads only when it is chosen. */
export async function createAgentRuntime(
  kind: AgentRuntimeKind,
  options: AgentRuntimeOptions = {},
): Promise<AgentRuntime> {
  if (kind === "scripted") return new ScriptedAgentRuntime();
  const { MastraAgentRuntime } = await mastraRuntime();
  const { modelEndpoint } = await import("../models/model-resolver.js");
  return new MastraAgentRuntime({
    resolveModel: modelEndpoint,
    pool: options.pool,
    sealer: options.sealer,
    traces,
  });
}

/** Mastra's storage setup, loaded only when `pnpm db:migrate` runs, with its telemetry off. */
async function mastraSetup() {
  process.env.MASTRA_TELEMETRY_DISABLED = "1";
  return import("../providers/agent-runtime/mastra/mastra-memory-setup.js");
}

/**
 * Creates the tables a runtime keeps its own state in, for `pnpm db:migrate` as the owner role.
 * Mastra's conversation memory is the only such state.
 */
export async function migrateAgentRuntimeStorage(migrationUrl: string): Promise<void> {
  await (await mastraSetup()).migrateAgentMemory(migrationUrl);
}
