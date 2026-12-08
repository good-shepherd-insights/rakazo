import type { ModelCatalogEntry } from "@rakazo/contracts";
import { sanitizeModelConnectionError } from "@rakazo/core";
import { useMemo, useState } from "react";
import { errorText } from "../../lib/query/user-error";

/**
 * The fields shared by the web connection forms; the caller owns saving.
 */
export function useModelConnectionForm({ catalog }: { catalog: readonly ModelCatalogEntry[] }) {
  const [provider, setProvider] = useState("");
  const [modelId, setModelId] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const modelsForProvider = useMemo(
    () => catalog.filter((entry) => entry.provider === provider),
    [catalog, provider],
  );
  const selected = modelsForProvider.find((entry) => entry.id === modelId) ?? modelsForProvider[0];

  /** Points the form at another provider's connection, clearing the key and any results. */
  function openConnection(nextProvider: string, nextModelId: string) {
    setProvider(nextProvider);
    setModelId(nextModelId);
    setApiKey("");
    setError(null);
  }

  /** A failed connection's message, without the credentials this form holds. */
  function connectionErrorText(err: unknown, fallback: string): string {
    return sanitizeModelConnectionError(errorText(err, fallback), [apiKey]);
  }

  return {
    apiKey,
    connectionErrorText,
    error,
    modelId,
    modelsForProvider,
    openConnection,
    provider,
    selected,
    setApiKey,
    setError,
    setModelId,
    setProvider,
  };
}
