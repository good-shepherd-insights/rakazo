import { describe, expect, it } from "vitest";
import { newestModelsFirst } from "./model-providers.js";
import { catalogEntryFor, modelDefaultThinkingLevel } from "./model-settings-form.js";

describe("modelDefaultThinkingLevel", () => {
  it("is the runtime default when no chat, bot or role picks one", () => {
    expect(modelDefaultThinkingLevel()).toBe("medium");
  });

  it("names the level the runtime moves the default to when the model lacks it", () => {
    expect(modelDefaultThinkingLevel(["high"])).toBe("high");
  });
});

describe("catalogEntryFor", () => {
  it("finds a model under any alias of its provider", () => {
    const catalog = [
      { provider: "zai", id: "glm-5.3" },
      { provider: "azure", id: "deployment" },
    ];
    expect(catalogEntryFor(catalog, "azure-openai-responses", "deployment")).toBe(catalog[1]);
    expect(catalogEntryFor(catalog, "zai", "missing")).toBeUndefined();
    expect(catalogEntryFor(catalog, "elsewhere", "glm-5.3")).toBeUndefined();
  });
});

describe("newestModelsFirst", () => {
  it("orders by the version in each id, keeping the catalog's order on ties", () => {
    const ids = [
      "gpt-5.6-luna",
      "gpt-5.6-sol",
      "gpt-6-astra",
      "gpt-6.1-sol",
      "claude-sonnet-4-20250514",
      "claude-opus-5-5",
      "gpt-4o-2024-08-06",
      "gpt-4.1",
      "llama-3-8b",
      "llama-3.1-8b",
      "unversioned",
    ].map((id) => ({ id }));
    expect(newestModelsFirst(ids).map((model) => model.id)).toEqual([
      "gpt-6.1-sol",
      "gpt-6-astra",
      "gpt-5.6-luna",
      "gpt-5.6-sol",
      "claude-opus-5-5",
      "gpt-4.1",
      "claude-sonnet-4-20250514",
      "gpt-4o-2024-08-06",
      "llama-3.1-8b",
      "llama-3-8b",
      "unversioned",
    ]);
  });
});
