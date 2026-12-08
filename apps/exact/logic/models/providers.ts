import type { ModelCatalogEntry, ModelCredential } from "@rakazo/contracts";
import { modelConnectionNames, providerDisplayName } from "@rakazo/contracts/model-backups";
import { canonicalProviderId } from "@rakazo/contracts/model-provider";
import { popularModelProvidersFirst } from "@rakazo/core/model-providers";

/** A provider a connection can be made to. */
export type Connectable = { key: string; provider: string; name: string };

/** Every provider the catalog offers, popular first; `key` names each in a route. */
export function connectableProviders(catalog: readonly ModelCatalogEntry[]): Connectable[] {
  const grouped = new Map<string, Connectable>();
  for (const entry of catalog) {
    if (grouped.has(entry.provider)) continue;
    grouped.set(entry.provider, {
      key: modelRef(entry.provider),
      provider: entry.provider,
      name: providerDisplayName(entry),
    });
  }
  return popularModelProvidersFirst(
    [...grouped.values()],
    (provider) => provider.provider,
    (provider) => provider.name,
  );
}

/** The providers with no connection yet. */
export function unconnectedProviders(
  providers: readonly Connectable[],
  credentials: readonly ModelCredential[],
): Connectable[] {
  return providers.filter((provider) =>
    credentials.every(
      (entry) => canonicalProviderId(entry.provider) !== canonicalProviderId(provider.provider),
    ),
  );
}

export function connectableByKey(
  catalog: readonly ModelCatalogEntry[],
  key: string,
): Connectable | undefined {
  return connectableProviders(catalog).find((provider) => provider.key === key);
}

/** A connection's name as every client shows it, from its provider's catalog entry. */
export function connectionNames(
  catalog: readonly ModelCatalogEntry[],
  credential: ModelCredential,
): { providerName: string; connectionName: string } {
  const entry = catalog.find(
    (candidate) =>
      canonicalProviderId(candidate.provider) === canonicalProviderId(credential.provider),
  );
  return modelConnectionNames(entry ?? { provider: credential.provider }, credential);
}

/** A model id as one route segment: ids may hold slashes, so each is escaped with `~`. */
export function modelRef(modelId: string): string {
  return encodeURIComponent(modelId).replace(/~/g, "%7E").replace(/%/g, "~");
}
