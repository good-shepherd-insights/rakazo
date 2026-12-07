import { canonicalProviderId, OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts";
import { agentCli, agentCliModel } from "../cli-models/agent-clis.js";
import type { AcpAgentDescriptor } from "../runtime/acp/acp-agent.js";
import type { RuntimeModel } from "../runtime/runtime-model.js";
import { IMAGE_RETURNING_COMPUTER_TOOLS } from "../runtime/tools/computer-mode.js";
import { catalogModel, typedCatalogModel } from "./catalog/model-catalog.js";
import { defaultModelId } from "./default-model-env.js";
import { DEFAULT_OPENROUTER_MODEL_ID } from "./deployment-model.js";
import { withLiveImageInput } from "./live-model.js";
import { openAiCompatibleVisionModelIds } from "./model-modalities.js";
import { CHATGPT_OAUTH_PROVIDER } from "./sign-in/sign-in-session.js";

export function modelIdSupportsImages(
  modelIds: readonly string[] | undefined,
  modelId: string | null | undefined,
): boolean {
  const normalizedModelId = modelId?.trim();
  return Boolean(
    normalizedModelId && modelIds?.some((candidate) => candidate.trim() === normalizedModelId),
  );
}

/** Whether a compatible connection lists the model as seeing images. */
export function compatibleModelSeesImages(
  credential: { supportsImages?: boolean | null; defaultModel?: string | null },
  secret: { visionModelIds?: readonly string[] },
  modelId: string,
): boolean {
  return (
    modelIdSupportsImages(secret.visionModelIds, modelId) ||
    // Legacy secrets have no per-model list, so keep their existing
    // capability scoped to the model saved in the space preference.
    (secret.visionModelIds === undefined &&
      credential.supportsImages === true &&
      credential.defaultModel?.trim() === modelId.trim())
  );
}

/** Update the explicit per-model image capability without disturbing other model ids. */
export function updateModelImageCapabilities(
  modelIds: readonly string[] | undefined,
  modelId: string | null | undefined,
  supportsImages: boolean | undefined,
): string[] {
  const next = new Set(
    (modelIds ?? [])
      .map((candidate) => candidate.trim())
      .filter((candidate) => candidate.length > 0),
  );
  const normalizedModelId = modelId?.trim();
  if (normalizedModelId && supportsImages !== undefined) {
    if (supportsImages) next.add(normalizedModelId);
    else next.delete(normalizedModelId);
  }
  return [...next];
}

function visionModel(provider: string, id: string): RuntimeModel | undefined {
  const cli = agentCli(provider);
  return cli ? agentCliVisionModel(cli, id) : catalogModel(provider, id);
}

function agentCliVisionModel(cli: AcpAgentDescriptor, id: string): RuntimeModel {
  // A CLI that names models `provider/model` runs ones the catalog may know, which then decides.
  const slash = id.indexOf("/");
  const known = slash > 0 ? catalogModel(id.slice(0, slash), id.slice(slash + 1)) : undefined;
  const model = agentCliModel(cli, id);
  return known && cli.acceptsImages ? { ...model, input: known.input } : model;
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
    return {
      provider: "openrouter",
      id: defaultModelId() || DEFAULT_OPENROUTER_MODEL_ID,
    };
  }
  return { provider: normalizedProvider, id: normalizedId };
}

/** The bundled catalog describes this model, so its capabilities are known, not configured. */
export function catalogKnowsModel(provider: string, modelId: string): boolean {
  const resolved = resolveModelRefForVisionCheck(provider, modelId);
  if (!resolved.provider || !resolved.id || resolved.provider === OPENAI_COMPATIBLE_PROVIDER_ID)
    return false;
  return Boolean(visionModel(resolved.provider, resolved.id));
}

/**
 * The catalog decides for models it lists; for Codex, `acceptsImages` is the account catalog's
 * answer and replaces it. Elsewhere `acceptsImages` is the model's setting, and a typed model
 * without one reads images when Mastra's data says so (OpenRouter's for a vendor's id).
 */
export function modelAcceptsImageInput(
  provider: string,
  modelId: string,
  acceptsImages?: boolean,
): boolean {
  const resolved = resolveModelRefForVisionCheck(provider, modelId);
  if (!resolved.provider || !resolved.id) return false;
  // A model's own setting wins, then the ids the operator declared it sees images for.
  if (resolved.provider === OPENAI_COMPATIBLE_PROVIDER_ID)
    return acceptsImages ?? openAiCompatibleVisionModelIds().has(resolved.id);
  const known = visionModel(resolved.provider, resolved.id);
  if (known)
    return (
      resolved.provider === CHATGPT_OAUTH_PROVIDER
        ? withLiveImageInput(known, acceptsImages)
        : known
    ).input.includes("image");
  if (acceptsImages !== undefined) return acceptsImages;
  const model =
    (resolved.provider !== "openrouter" ? catalogModel("openrouter", resolved.id) : undefined) ??
    typedCatalogModel(resolved.provider, resolved.id);
  return Boolean(model?.input.includes("image"));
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
  if (resolved.provider === OPENAI_COMPATIBLE_PROVIDER_ID) return undefined;
  const model = visionModel(resolved.provider, resolved.id);
  return model ? model.input.includes("image") : undefined;
}
