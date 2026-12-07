import { antigravityAgent } from "../providers/agent-cli/antigravity/antigravity-agent.js";
import { openCodeAgent } from "../providers/agent-cli/opencode/opencode-agent.js";
import type { AcpAgentDescriptor } from "../runtime/acp/acp-agent.js";
import type { RuntimeModel } from "../runtime/runtime-model.js";

/** The agent CLIs a deployment model can run on, each described by its own provider. */
const agentClis: readonly AcpAgentDescriptor[] = [openCodeAgent, antigravityAgent];

export function agentCli(provider: string): AcpAgentDescriptor | undefined {
  return agentClis.find((descriptor) => descriptor.id === provider);
}

/**
 * What the rest of Rakazo knows about a model an agent CLI runs: only whether it sees images,
 * which the CLI's descriptor says. The CLI keeps its own limits.
 */
export function agentCliModel(descriptor: AcpAgentDescriptor, id: string): RuntimeModel {
  return {
    id,
    name: id,
    api: "acp",
    provider: descriptor.id,
    baseUrl: "",
    reasoning: false,
    input: descriptor.acceptsImages ? ["text", "image"] : ["text"],
    contextWindow: 0,
    maxTokens: 0,
  };
}
