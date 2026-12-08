import { useLingui } from "@lingui/react/macro";
import type { ModelCatalogEntry } from "@rakazo/contracts";
import { providerDisplayName } from "@rakazo/contracts";
import { pickCatalogModelId, popularModelProvidersFirst } from "@rakazo/core";
import { useMemo } from "react";
import { analyticsSurface } from "../../lib/platform/desktop";
import { rpc } from "../../lib/query/rpc";
import { useModelConnectionForm } from "../model-settings/use-model-connection-form";

const MAIN_PROVIDERS = ["openai", "anthropic", "openrouter", "google"];

export type OnboardingModel = ReturnType<typeof useOnboardingModel>;

/**
 * The model step's connection form and provider choices. The page holds it for its
 * whole life because the bot step and signing out share its error.
 */
export function useOnboardingModel({
  catalog,
  onConnected,
}: {
  catalog: ModelCatalogEntry[];
  onConnected: () => void;
}) {
  const { t } = useLingui();
  const form = useModelConnectionForm({ catalog });
  const {
    apiKey,
    connectionErrorText,
    modelId,
    modelsForProvider,
    openConnection,
    provider,
    selected,
    setError,
  } = form;
  const providers = useMemo(() => {
    const seen = new Map<string, ModelCatalogEntry>();
    for (const entry of catalog) {
      if (!seen.has(entry.provider)) seen.set(entry.provider, entry);
    }
    return popularModelProvidersFirst(
      [...seen.values()],
      (entry) => entry.provider,
      (entry) => entry.providerName ?? entry.provider,
    );
  }, [catalog]);

  const canSaveModel = Boolean(selected && modelId.trim() && apiKey.trim());
  // The common API providers first; every other provider follows by name.
  const providerOptions = useMemo(() => {
    const byId = new Map(providers.map((entry) => [entry.provider, entry]));
    const main = MAIN_PROVIDERS.filter((id) => byId.has(id)).map((id) => ({
      value: id,
      label: providerDisplayName(byId.get(id) ?? { provider: id }),
    }));
    const rest = popularModelProvidersFirst(
      providers
        .filter((entry) => !MAIN_PROVIDERS.includes(entry.provider))
        .map((entry) => ({ value: entry.provider, label: entry.providerName ?? entry.provider })),
      (option) => option.value,
      (option) => option.label,
    );
    return { main, rest };
  }, [providers]);
  // Base UI Select.Value only resolves labels when Root gets `items`.
  const providerItems = useMemo(
    () => [...providerOptions.main, ...providerOptions.rest],
    [providerOptions],
  );
  const modelItems = useMemo(
    () =>
      modelsForProvider
        .filter((entry) => !entry.placeholder)
        .map((entry) => ({ value: entry.id, label: entry.label })),
    [modelsForProvider],
  );

  const providerValue = provider || null;

  function chooseProvider(nextProvider: string) {
    if (nextProvider === provider) return;
    const nextModelId = pickCatalogModelId(catalog, nextProvider);
    openConnection(nextProvider, nextModelId);
  }

  async function saveModel() {
    if (!canSaveModel) return;
    setError(null);
    try {
      await rpc.models.connect({
        provider,
        apiKey,
        modelId,
        label: selected?.providerName ?? provider,
        surface: analyticsSurface(),
      });
      onConnected();
    } catch (err) {
      setError(connectionErrorText(err, t`Could not save model`));
    }
  }

  return {
    ...form,
    canSaveModel,
    providerOptions,
    providerItems,
    modelItems,
    providerValue,
    chooseProvider,
    saveModel,
  };
}
