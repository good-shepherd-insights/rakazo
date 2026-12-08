import type {
  ModelCatalogEntry,
  ModelConnectInput,
  ModelCredential,
  SettingsScope,
} from "@rakazo/contracts";
import { pickCatalogModelId } from "./model-providers.js";

type CatalogModel = Pick<ModelCatalogEntry, "provider" | "id" | "recommended">;
type DefaultModel = { defaultProvider: string | null; defaultModel: string | null };

/**
 * The model a connection form opens on: the model on screen while the catalog still lists it,
 * else the connection's, else the default's.
 */
export function connectionFormModelId(input: {
  catalog: readonly CatalogModel[];
  provider: string;
  credential?: Pick<ModelCredential, "modelId">;
  defaults?: DefaultModel | null;
  current?: string;
}): string {
  const { catalog, provider, credential, defaults, current } = input;
  return (
    catalog.find((entry) => entry.provider === provider && entry.id === current)?.id ??
    pickCatalogModelId(
      catalog,
      provider,
      credential?.modelId ??
        (provider === defaults?.defaultProvider ? defaults.defaultModel : null),
    )
  );
}

export type ConnectionFormDraft = {
  apiKey: string;
  modelId: string;
};

export type ModelConnectRequest =
  | { status: "incomplete" }
  | {
      status: "ready";
      input: ModelConnectInput;
      /** The model the saved connection runs. */
      activeModelId: string;
    };

/** The `models.connect` input for a connection form. `makeDefault` is sent with its scope when set. */
export function modelConnectRequest(input: {
  form: ConnectionFormDraft;
  selected: Pick<ModelCatalogEntry, "provider" | "providerName" | "id">;
  credentialId: string | null;
  makeDefault?: { makeDefault: boolean; scope: SettingsScope };
}): ModelConnectRequest {
  const { form, selected, credentialId, makeDefault } = input;
  const apiKey = form.apiKey.trim();
  if (apiKey.length < 8) return { status: "incomplete" };
  return {
    status: "ready",
    activeModelId: selected.id,
    input: {
      provider: selected.provider,
      apiKey,
      modelId: selected.id,
      ...makeDefault,
      label: selected.providerName ?? selected.provider,
      credentialId,
    },
  };
}
