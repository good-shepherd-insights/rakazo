import {
  getProviderConfig,
  modelSupportsAttachments,
} from "../providers/agent-runtime/mastra/mastra-model-registry.js";
import type { AcpAgentDescriptor } from "../runtime/acp/acp-agent.js";

/** Mastra's attachment answer for a model its registry lists; undefined for any other. */
export function listedSeesImages(provider: string, id: string): boolean | undefined {
  return getProviderConfig(provider)?.models.includes(id)
    ? modelSupportsAttachments(`${provider}/${id}`) === true
    : undefined;
}

/**
 * Whether the model an agent CLI runs sees images, through that CLI: a CLI that reads images
 * passes them to a `provider/model` Mastra lists only if the model reads them too.
 */
export function agentCliModelSeesImages(cli: AcpAgentDescriptor, id: string): boolean {
  const slash = id.indexOf("/");
  const listed = slash > 0 ? listedSeesImages(id.slice(0, slash), id.slice(slash + 1)) : undefined;
  return cli.acceptsImages === true && listed !== false;
}
