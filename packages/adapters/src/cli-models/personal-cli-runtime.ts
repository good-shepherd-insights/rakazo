import type { AgentRuntime } from "@rakazo/adapter-kit";
import { acpAgentRuntime } from "../runtime/acp/acp-runtime.js";
import { agentCli } from "./agent-clis.js";
import type { PersonalCliAccessCheck } from "./personal-access.js";

/**
 * Runs a runtime's calls to `provider` through a person's own signed-in agent CLI over the Agent
 * Client Protocol, or undefined when it is not such a provider. Usage counts against that
 * person's plan, so its cost is unknown, not $0.
 */
export function personalCliRuntime(
  provider: string,
  accessCheck: PersonalCliAccessCheck,
): ((runtime: AgentRuntime) => AgentRuntime) | undefined {
  const descriptor = agentCli(provider);
  return descriptor
    ? (runtime) => acpAgentRuntime(runtime, descriptor, { accessCheck })
    : undefined;
}
