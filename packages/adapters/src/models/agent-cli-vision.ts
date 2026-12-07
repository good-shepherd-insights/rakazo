import { OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts";
import type { AcpAgentDescriptor } from "../runtime/acp/acp-agent.js";
import { COMPATIBLE_PLACEHOLDER_ID } from "./catalog/catalog-listing.js";
import { catalogModel } from "./catalog/model-catalog.js";
import { localModelCard } from "./local-provider.js";
import { LOCAL_PROVIDER_ID, localModelIds } from "./local-provider-id.js";
import { openAiCompatibleVisionModelIds } from "./model-modalities.js";

/**
 * Whether the catalog says the model behind a `provider/model` id an agent CLI runs reads
 * images; undefined when it does not know the model.
 */
function catalogModelSeesImages(id: string): boolean | undefined {
  const slash = id.indexOf("/");
  if (slash <= 0) return undefined;
  const provider = id.slice(0, slash);
  const model = id.slice(slash + 1);
  if (provider === LOCAL_PROVIDER_ID) {
    return localModelIds().includes(model)
      ? localModelCard(model).input.includes("image")
      : undefined;
  }
  if (provider === OPENAI_COMPATIBLE_PROVIDER_ID) {
    if (openAiCompatibleVisionModelIds().has(model)) return true;
    return model === COMPATIBLE_PLACEHOLDER_ID ? false : undefined;
  }
  return catalogModel(provider, model)?.input.includes("image");
}

/**
 * Whether the model an agent CLI runs sees images, through that CLI: a CLI that reads images
 * passes them to a model the catalog knows only if the model reads them too.
 */
export function agentCliModelSeesImages(cli: AcpAgentDescriptor, id: string): boolean {
  return cli.acceptsImages === true && catalogModelSeesImages(id) !== false;
}
