import { describe, expect, it } from "vitest";
import { ANTIGRAVITY_CLI_PROVIDER_ID } from "../providers/agent-cli/antigravity/provider-id.js";
import { OPENCODE_CLI_PROVIDER_ID } from "../providers/agent-cli/opencode/provider-id.js";
import { providerSignIn } from "../providers/model/model-providers.js";
import {
  hiddenListedModel,
  isRecommendedCatalogModel,
  listModelCatalog,
} from "./catalog/catalog-listing.js";
import { resolveDeploymentModel } from "./deployment-model.js";
import { LOCAL_PROVIDER_ID } from "./local-provider-id.js";
import type { ModelProviderDefinition } from "./model-provider-registry.js";
import { modelProviders } from "./model-provider-registry.js";

type ProviderId = keyof typeof modelProviders;
/** Providers the model registry does not list, because Rakazo runs them itself. */
const outsideCatalog: readonly string[] = [
  OPENCODE_CLI_PROVIDER_ID,
  ANTIGRAVITY_CLI_PROVIDER_ID,
  LOCAL_PROVIDER_ID,
];

const entries = Object.entries(modelProviders) as [ProviderId, ModelProviderDefinition][];
const catalog = listModelCatalog();

function catalogIds(provider: string) {
  return catalog.filter((entry) => entry.provider === provider).map((entry) => entry.id);
}

const servesAgents = (entry: { provider: string; id: string }) => !hiddenListedModel(entry);

describe.each(entries)("%s model provider", (id, definition) => {
  it("is a provider the model registry lists, or one Rakazo runs itself", () => {
    expect(catalogIds(id).length > 0 || outsideCatalog.includes(id)).toBe(true);
  });

  if (definition.displayName) {
    it("keeps its display name in the catalog", () => {
      const names = new Set(
        catalog.filter((entry) => entry.provider === id).map((entry) => entry.providerName),
      );
      expect([...names]).toEqual([definition.displayName]);
    });
  }

  if (definition.recommendedModel) {
    const recommended = definition.recommendedModel;
    it("recommends one catalog model agents can run", () => {
      expect(catalogIds(id)).toContain(recommended);
      expect(servesAgents({ provider: id, id: recommended })).toBe(true);
      expect(
        catalog.filter((entry) => entry.provider === id && entry.recommended).map((e) => e.id),
      ).toEqual([recommended]);
      expect(isRecommendedCatalogModel(id, recommended)).toBe(true);
    });
  }

  if (definition.unservedModels) {
    const unserved = definition.unservedModels;
    it("keeps the models it refuses out of agent runs", () => {
      for (const model of unserved) {
        expect(servesAgents({ provider: id, id: model })).toBe(false);
      }
    });
  }

  if (definition.deployment) {
    const { keyEnv, defaultModel } = definition.deployment;
    it("runs a catalog model agents can run as the deployment default", () => {
      expect(catalogIds(id)).toContain(defaultModel);
      expect(servesAgents({ provider: id, id: defaultModel })).toBe(true);
    });

    it("runs the deployment default from its own key alone", () => {
      const model = resolveDeploymentModel({ DEFAULT_MODEL_PROVIDER: id, [keyEnv]: "test-key" });
      expect(model).toMatchObject({ provider: id, model: defaultModel, key: "test-key" });
      expect(model.configured).toBe(true);
      expect(resolveDeploymentModel({ DEFAULT_MODEL_PROVIDER: id }).configured).toBe(false);
    });
  }

  if (definition.signIn) {
    it("offers sign-in only where the provider has its own sign-in steps", async () => {
      expect(providerSignIn(id)?.signIn).toBeDefined();
    });
  }
});
