import type { AgentRuntime } from "@rakazo/adapter-kit";
import type { AgentRuntimeOptions } from "@rakazo/adapters";
import { createAgentRuntime } from "@rakazo/adapters";

/**
 * The real runtime a conformance test runs on. Unit tests pin AGENT_RUNTIME to scripted for the
 * app, which calls no model, so a suite that needs a real one runs on Mastra.
 */
export function agentRuntimeUnderTest(options: AgentRuntimeOptions = {}): Promise<AgentRuntime> {
  return createAgentRuntime("mastra", options);
}
