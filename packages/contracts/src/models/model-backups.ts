import type { ModelBackupChoice, ModelCatalogEntry, ModelCredential } from "./model-connections.js";
import { canonicalProviderId } from "./model-provider.js";
import type { ModelRoleChoice } from "./model-roles.js";

export type ConnectedBackupOption = ModelBackupChoice & {
  label: string;
  providerName: string;
  /** The connection serving it; absent for a deployment-managed model. */
  credentialId?: string;
  /** The connection's name, or the provider's for a deployment-managed model. */
  connectionName: string;
};

/** Provider and model only, so a model keeps its effort on whichever connection runs it. */
export function backupChoiceKey(choice: ModelBackupChoice): string {
  return JSON.stringify([canonicalProviderId(choice.provider), choice.modelId]);
}

/** One row of a role list: the same model on two connections is two rows. */
export function modelRoleChoiceKey(
  choice: ModelBackupChoice & { credentialId?: string | null },
): string {
  return JSON.stringify([
    canonicalProviderId(choice.provider),
    choice.modelId,
    modelRoleConnectionId(choice) ?? null,
  ]);
}

export function canAddModelRoleChoice(
  choice: ModelRoleChoice,
  existing: readonly ModelRoleChoice[],
): boolean {
  const key = modelRoleChoiceKey(choice);
  const model = backupChoiceKey(choice);
  return !existing.some(
    (item) =>
      modelRoleChoiceKey(item) === key ||
      (!modelRoleConnectionId(item) && backupChoiceKey(item) === model),
  );
}

/** A runtime identity keeps connections distinct through retries and checkpoints. */
export function modelRoleConnectionId(choice: {
  credentialId?: string | null;
}): string | undefined {
  return choice.credentialId ?? undefined;
}

/** What a provider is called on screen: the catalog's name. */
export function providerDisplayName(
  entry: Pick<ModelCatalogEntry, "provider" | "providerName">,
): string {
  return entry.providerName ?? entry.provider;
}

/**
 * How a connection is named: its own label, prefixed by the provider when the label
 * does not already say which provider it is (a renamed key).
 */
export function connectionDisplayName(
  credential: Pick<ModelCredential, "provider" | "label">,
  providerName: string,
  /** Other names a default label may carry, such as the catalog's provider name. */
  defaultNames: readonly string[] = [],
): string {
  const label = credential.label.trim();
  if (
    !label ||
    label === credential.provider ||
    label === providerName ||
    defaultNames.includes(label)
  )
    return providerName;
  if (label.toLowerCase().startsWith(providerName.toLowerCase())) return label;
  return `${providerName} (${label})`;
}

export function modelConnectionNames(
  entry: Pick<ModelCatalogEntry, "provider" | "providerName" | "managed">,
  credential?: Pick<ModelCredential, "provider" | "label">,
): { providerName: string; connectionName: string } {
  const providerName =
    !credential && entry.managed
      ? (entry.providerName ?? entry.provider)
      : providerDisplayName(entry);
  return {
    providerName,
    connectionName: credential
      ? connectionDisplayName(credential, providerName, [entry.providerName ?? entry.provider])
      : providerName,
  };
}

/**
 * "Model (OpenRouter)", folding a named connection in so it reads "Model (OpenRouter, Work)"
 * instead of nesting brackets.
 */
export function withConnectionName(label: string, connection: string): string {
  const open = connection.endsWith(")") ? connection.lastIndexOf(" (", connection.length - 4) : -1;
  const named =
    open > 0 ? `${connection.slice(0, open)}, ${connection.slice(open + 2, -1)}` : connection;
  return `${label} (${named})`;
}

/**
 * Models a role can pick, grouped by the connection that runs them: every connection of a
 * provider offers that provider's models, and deployment-managed models need none.
 */
export function connectedBackupOptions(
  catalog: ModelCatalogEntry[],
  credentials: ModelCredential[],
  /** Screen work needs a model that accepts images, on a connection of the member's own. */
  computerUse = false,
): ConnectedBackupOption[] {
  const connections = new Map<string, ModelCredential[]>();
  for (const credential of credentials) {
    const provider = canonicalProviderId(credential.provider);
    connections.set(provider, [...(connections.get(provider) ?? []), credential]);
  }
  const entries = new Map<string, ModelCatalogEntry[]>();
  for (const entry of catalog) {
    if (entry.placeholder) continue;
    const provider = canonicalProviderId(entry.provider);
    entries.set(provider, [...(entries.get(provider) ?? []), entry]);
  }
  const options: ConnectedBackupOption[] = [];
  for (const [provider, models] of entries) {
    const owners = connections.get(provider) ?? [];
    const option = (entry: ModelCatalogEntry, connection?: ModelCredential) => {
      const names = modelConnectionNames(entry, connection);
      return {
        provider: entry.provider,
        modelId: entry.id,
        label: entry.label,
        providerName: names.providerName,
        ...(connection ? { credentialId: connection.id } : {}),
        connectionName: names.connectionName,
      };
    };
    if (owners.length === 0) {
      if (!computerUse)
        options.push(...models.filter((entry) => entry.managed).map((entry) => option(entry)));
      continue;
    }
    for (const connection of owners)
      options.push(
        ...models
          .filter((entry) => !entry.credentialIds || entry.credentialIds.includes(connection.id))
          .map((entry) => option(entry, connection)),
      );
  }
  return options;
}

export function moveBackupChoice(
  choices: ModelBackupChoice[],
  index: number,
  direction: -1 | 1,
): ModelBackupChoice[] {
  const target = index + direction;
  if (index < 0 || index >= choices.length || target < 0 || target >= choices.length) {
    return choices;
  }
  const next = [...choices];
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

export function sameBackupChoices(left: ModelBackupChoice[], right: ModelBackupChoice[]): boolean {
  return (
    left.length === right.length &&
    left.every(
      (choice, index) =>
        canonicalProviderId(choice.provider) ===
          canonicalProviderId(right[index]?.provider ?? "") &&
        choice.modelId === right[index]?.modelId,
    )
  );
}
