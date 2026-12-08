import type { ModelCatalogEntry } from "@rakazo/contracts";
import { providerDisplayName } from "@rakazo/contracts";
import { popularModelProvidersFirst } from "@rakazo/core";

/** The providers an organization admin can add a shared model for, popular ones first. */
export function organizationProviderChoices(catalog: readonly ModelCatalogEntry[]) {
  return popularModelProvidersFirst(
    [...new Map(catalog.map((entry) => [entry.provider, entry])).values()].map((entry) => ({
      id: entry.provider,
      name: providerDisplayName(entry),
    })),
    (entry) => entry.id,
    (entry) => entry.name,
  );
}
