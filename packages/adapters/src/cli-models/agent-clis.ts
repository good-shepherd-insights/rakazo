import { antigravityAgent } from "../providers/agent-cli/antigravity/antigravity-agent.js";
import { openCodeAgent } from "../providers/agent-cli/opencode/opencode-agent.js";
import type { AcpAgentDescriptor } from "../runtime/acp/acp-agent.js";

/** The agent CLIs a deployment model can run on, each described by its own provider. */
const agentClis: readonly AcpAgentDescriptor[] = [openCodeAgent, antigravityAgent];

export function agentCli(provider: string): AcpAgentDescriptor | undefined {
  return agentClis.find((descriptor) => descriptor.id === provider);
}
