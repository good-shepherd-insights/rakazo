import type { ModelSettings } from "@rakazo/contracts";
import { canonicalProviderId } from "@rakazo/contracts";
import { supportedThinkingLevels } from "../../runtime/thinking-levels.js";
import { withModelCapabilities } from "../live-model.js";
import type { CatalogListing } from "./catalog-listing.js";
import {
  catalogModelLabel,
  isRecommendedCatalogModel,
  listModelCatalog,
} from "./catalog-listing.js";
import { typedCatalogModel } from "./model-catalog.js";

// hand-rolled: HR-101 UNAPPROVED (awaiting owner approval)
/**
 * A model id a person typed at an offered provider, described as pickers list it: what Mastra's
 * data says it does, with the image input and thinking saved for it taking precedence.
 */
export function liveCatalogEntry(
  provider: string,
  id: string,
  settings: ModelSettings = {},
): CatalogListing | undefined {
  provider = canonicalProviderId(provider);
  const entry = listModelCatalog().find((entry) => entry.provider === provider);
  const typed = typedCatalogModel(provider, id);
  if (!entry || !typed) return undefined;
  const model = withModelCapabilities(typed, {
    acceptsImages: settings.images,
    reasoning: settings.reasoning,
  });
  const { placeholder: _, ...provided } = entry;
  return {
    ...provided,
    id,
    recommended: isRecommendedCatalogModel(provider, id),
    label: catalogModelLabel(id),
    live: true,
    reasoning: model.reasoning,
    thinkingLevels: supportedThinkingLevels(model),
    images: model.input.includes("image"),
  };
}

/**
 * Rows one request reads again for every model it checks: each connection's secret and the
 * account's saved choices. Make one per request; never keep it across requests.
 */
export type CatalogReads = Map<string, Promise<unknown>>;

export function readOnce<T>(
  reads: CatalogReads | undefined,
  key: string,
  read: () => Promise<T>,
): Promise<T> {
  if (!reads) return read();
  let value = reads.get(key) as Promise<T> | undefined;
  if (!value) {
    value = read();
    reads.set(key, value);
  }
  return value;
}
