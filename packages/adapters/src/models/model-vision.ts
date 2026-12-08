import { canonicalProviderId } from "@rakazo/contracts";
import { agentCli } from "../cli-models/agent-clis.js";
import { IMAGE_RETURNING_COMPUTER_TOOLS } from "../runtime/tools/computer-mode.js";
import { listedSeesImages } from "./agent-cli-vision.js";
import { resolveDeploymentModel } from "./deployment-model.js";

/** Whether Mastra's registry says the model reads images; undefined where it does not list it. */
function seesImages(provider: string, id: string): boolean | undefined {
  const cli = agentCli(provider);
  if (!cli) return listedSeesImages(provider, id);
  // A CLI that names models `provider/model` runs ones Mastra may list, which then decides.
  const slash = id.indexOf("/");
  const known = slash > 0 ? listedSeesImages(id.slice(0, slash), id.slice(slash + 1)) : undefined;
  return cli.acceptsImages && known !== undefined ? known : cli.acceptsImages === true;
}

/**
 * The scripted placeholder resolves as a run resolves it, so vision checks use the same model
 * the runtime will actually call.
 */
export function resolveModelRefForVisionCheck(
  provider: string,
  modelId: string,
): { provider: string; id: string } {
  const normalizedProvider = canonicalProviderId(provider.trim());
  const normalizedId = modelId.trim();
  if (normalizedProvider === "scripted" || normalizedId === "scripted") {
    const { provider, model } = resolveDeploymentModel();
    return { provider, id: model };
  }
  return { provider: normalizedProvider, id: normalizedId };
}

/** Mastra's registry decides; a model it does not list does not read images. */
export function modelAcceptsImageInput(provider: string, modelId: string): boolean {
  const resolved = resolveModelRefForVisionCheck(provider, modelId);
  if (!resolved.provider || !resolved.id) return false;
  return seesImages(resolved.provider, resolved.id) ?? false;
}

export function filterImageReturningComputerTools<T extends { name: string }>(
  tools: T[],
  acceptsImages: boolean,
): T[] {
  if (acceptsImages) return tools;
  return tools.filter((tool) => !IMAGE_RETURNING_COMPUTER_TOOLS.has(tool.name));
}

/** Attachment admission needs proof, unlike conservative screenshot tool gating. */
export function knownModelImageInput(provider: string, modelId: string): boolean | undefined {
  const resolved = resolveModelRefForVisionCheck(provider, modelId);
  return seesImages(resolved.provider, resolved.id);
}
