import { describe, expect, it } from "vitest";
import { expectLinearTime } from "../testing/timing.test-support.js";
import {
  connectedBackupOptions,
  connectionDisplayName,
  modelRoleChoiceKey,
  moveBackupChoice,
  providerDisplayName,
  sameBackupChoices,
  withConnectionName,
} from "./model-backups.js";
import type { ModelBackupChoice, ModelCatalogEntry, ModelCredential } from "./model-connections.js";

const catalog: ModelCatalogEntry[] = [
  {
    provider: "anthropic",
    providerName: "Anthropic",
    id: "claude-sonnet",
    label: "Claude Sonnet",
  },
  {
    provider: "anthropic",
    providerName: "Anthropic",
    id: "claude-haiku",
    label: "Claude Haiku",
  },
  {
    provider: "unconnected",
    providerName: "Unconnected",
    id: "model-1",
    label: "Model 1",
  },
  {
    provider: "anthropic",
    id: "anthropic-placeholder",
    label: "Anthropic",
    placeholder: true,
  },
];
const credentials: ModelCredential[] = [
  {
    id: "cred-anthropic",
    provider: "anthropic",
    label: "Anthropic",
    hasKey: true,
    isDefault: true,
  },
];
const choices: ModelBackupChoice[] = [
  { provider: "anthropic", modelId: "claude-sonnet" },
  { provider: "anthropic", modelId: "claude-haiku" },
];

describe("connected backup model choices", () => {
  it("treats the catalog's provider name as a default label", () => {
    const credential = { provider: "anthropic", label: "Anthropic" };
    expect(connectionDisplayName(credential, "Anthropic API", ["Anthropic"])).toBe("Anthropic API");
    expect(connectionDisplayName({ ...credential, label: "Work" }, "Anthropic API")).toBe(
      "Anthropic API (Work)",
    );
  });
  it("names a provider by the catalog's name", () => {
    expect(providerDisplayName({ provider: "anthropic", providerName: "Anthropic" })).toBe(
      "Anthropic",
    );
    expect(providerDisplayName({ provider: "custom" })).toBe("custom");
  });
  it("offers only non-placeholder catalog models for connected providers", () => {
    expect(connectedBackupOptions(catalog, credentials)).toEqual([
      {
        provider: "anthropic",
        modelId: "claude-sonnet",
        label: "Claude Sonnet",
        providerName: "Anthropic",
        credentialId: "cred-anthropic",
        connectionName: "Anthropic",
      },
      {
        provider: "anthropic",
        modelId: "claude-haiku",
        label: "Claude Haiku",
        providerName: "Anthropic",
        credentialId: "cred-anthropic",
        connectionName: "Anthropic",
      },
    ]);
  });

  it("skips disconnected catalog rows", () => {
    const mobileCatalog: ModelCatalogEntry[] = [
      {
        provider: "anthropic",
        providerName: "Anthropic",
        id: "sonnet",
        label: "Sonnet",
      },
      {
        provider: "anthropic",
        providerName: "Anthropic",
        id: "haiku",
        label: "Haiku",
      },
      { provider: "other", id: "other-model", label: "Other" },
      {
        provider: "anthropic",
        id: "placeholder",
        label: "Anthropic",
        placeholder: true,
      },
    ];
    const mobileCredentials: ModelCredential[] = [
      {
        id: "anthropic-credential",
        provider: "anthropic",
        label: "Anthropic",
        hasKey: true,
        isDefault: false,
      },
    ];

    expect(
      connectedBackupOptions(mobileCatalog, mobileCredentials).map(
        ({ provider, modelId, credentialId }) => ({ provider, modelId, credentialId }),
      ),
    ).toEqual([
      { provider: "anthropic", modelId: "sonnet", credentialId: "anthropic-credential" },
      { provider: "anthropic", modelId: "haiku", credentialId: "anthropic-credential" },
    ]);
  });

  it("offers a provider's models once per connection, named by the connection", () => {
    const work: ModelCredential = {
      ...credentials[0]!,
      id: "cred-anthropic-work",
      label: "Work",
      isDefault: false,
    };
    const options = connectedBackupOptions(catalog, [credentials[0]!, work]).filter(
      (option) => option.provider === "anthropic",
    );
    expect(options.map((option) => [option.connectionName, option.modelId])).toEqual([
      ["Anthropic", "claude-sonnet"],
      ["Anthropic", "claude-haiku"],
      ["Anthropic (Work)", "claude-sonnet"],
      ["Anthropic (Work)", "claude-haiku"],
    ]);
    expect(new Set(options.map(modelRoleChoiceKey)).size).toBe(4);
  });

  it("offers a model only under the connections that can run it", () => {
    const work: ModelCredential = { ...credentials[0]!, id: "cred-anthropic-work", label: "Work" };
    const limited = catalog.map((entry) =>
      entry.id === "claude-haiku" ? { ...entry, credentialIds: [work.id] } : entry,
    );
    expect(
      connectedBackupOptions(limited, [credentials[0]!, work])
        .filter((option) => option.provider === "anthropic")
        .map((option) => [option.credentialId, option.modelId]),
    ).toEqual([
      ["cred-anthropic", "claude-sonnet"],
      ["cred-anthropic-work", "claude-sonnet"],
      ["cred-anthropic-work", "claude-haiku"],
    ]);
  });

  it("offers deployment-managed models only while the provider has no connection", () => {
    const managed: ModelCatalogEntry = { ...catalog[2]!, managed: true };
    expect(connectedBackupOptions([managed], [])).toEqual([
      {
        provider: "unconnected",
        modelId: "model-1",
        label: "Model 1",
        providerName: "Unconnected",
        connectionName: "Unconnected",
      },
    ]);
  });

  it("names a connection by its label, adding the provider when the label omits it", () => {
    const base = { provider: "openai-codex", label: "ChatGPT" };
    expect(connectionDisplayName(base, "ChatGPT")).toBe("ChatGPT");
    expect(connectionDisplayName({ ...base, label: "ChatGPT 2" }, "ChatGPT")).toBe("ChatGPT 2");
    expect(connectionDisplayName({ ...base, label: "me@example.com" }, "ChatGPT")).toBe(
      "ChatGPT (me@example.com)",
    );
    expect(connectionDisplayName({ ...base, label: "openai-codex" }, "ChatGPT")).toBe("ChatGPT");
  });

  it("moves a backup one place without changing the source list", () => {
    expect(moveBackupChoice(choices, 1, -1)).toEqual([choices[1], choices[0]]);
    expect(choices).toEqual([
      { provider: "anthropic", modelId: "claude-sonnet" },
      { provider: "anthropic", modelId: "claude-haiku" },
    ]);
    expect(moveBackupChoice(choices, 0, -1)).toEqual(choices);
    expect(moveBackupChoice(choices, 1, 1)).toEqual(choices);
  });

  it("compares ordered pairs exactly", () => {
    expect(sameBackupChoices(choices, [...choices])).toBe(true);
    expect(sameBackupChoices(choices, [choices[1]!, choices[0]!])).toBe(false);
    expect(sameBackupChoices(choices, [{ ...choices[0]!, modelId: "other" }, choices[1]!])).toBe(
      false,
    );
  });
});

it("keeps saved Azure connections available for backup selection", () => {
  const legacy = { provider: "azure-openai-responses", modelId: "gpt-4o" };
  const current = { provider: "azure", modelId: "gpt-4o" };
  expect(
    connectedBackupOptions(
      [{ provider: "azure", id: "gpt-4o", label: "GPT-4o" }],
      [
        {
          id: "credential-azure",
          provider: legacy.provider,
          label: "Azure",
          hasKey: true,
          isDefault: true,
        },
      ],
    ),
  ).toMatchObject([current]);
  expect(sameBackupChoices([legacy], [current])).toBe(true);
});

describe("withConnectionName", () => {
  it("names the connection after the model without nesting brackets", () => {
    expect(withConnectionName("Claude Sonnet", "OpenRouter")).toBe("Claude Sonnet (OpenRouter)");
    expect(withConnectionName("Claude Sonnet", "OpenRouter (Work)")).toBe(
      "Claude Sonnet (OpenRouter, Work)",
    );
    expect(withConnectionName("M", "A (B) (C)")).toBe("M (A (B), C)");
    expect(withConnectionName("M", "A ()")).toBe("M (A ())");
    expect(withConnectionName("M", " (B)")).toBe("M ( (B))");
  });

  it("stays fast on a long name full of brackets", () => {
    expectLinearTime(() => withConnectionName("M", `a (${"a (".repeat(100_000)}`));
  });
});
