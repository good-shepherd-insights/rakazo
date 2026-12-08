import { MODEL_KEY_FORMAT_ERROR } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { buildModelConnectPlaintext, modelCredentialDto } from "./model-connect.js";

const connectAsOwner = buildModelConnectPlaintext;

describe("built-in provider connections", () => {
  const row = {
    id: "cred-builtin",
    provider: "anthropic",
    label: "Anthropic",
    isDefault: true,
  };

  it("stores the bare API key", () => {
    const plaintext = connectAsOwner({ provider: "anthropic", apiKey: "sk-test-key" });
    expect(plaintext).toBe("sk-test-key");
    expect(modelCredentialDto(row, plaintext)).toMatchObject({
      hasKey: true,
      authKind: "api_key",
    });
    expect(JSON.stringify(modelCredentialDto(row, plaintext))).not.toContain("sk-test-key");
  });

  it("asks for a new connection to a provider Rakazo no longer offers", () => {
    const radius = { ...row, provider: "radius", label: "Radius" };
    const plaintext = "rk-fixture";
    expect(modelCredentialDto(radius, plaintext).reconnectRequired).toBe(true);
    expect(modelCredentialDto(row, plaintext).reconnectRequired).toBeUndefined();
  });

  it.each([
    ["non-Latin text", "sk-fixture-你好-key"],
    ["a pasted sentence", "my key is sk-fixture-key"],
    ["a line break", "sk-fixture\nkey-part"],
  ])("refuses a key with %s before saving it", (_, apiKey) => {
    expect(() => connectAsOwner({ provider: "deepseek", apiKey })).toThrow(MODEL_KEY_FORMAT_ERROR);
  });

  it("trims the whitespace around a pasted key", () => {
    expect(connectAsOwner({ provider: "deepseek", apiKey: "  sk-fixture-key\n" })).toBe(
      "sk-fixture-key",
    );
  });

  it("keeps the saved key when a save sends none", () => {
    const previous = connectAsOwner({ provider: "anthropic", apiKey: "sk-test-key" });
    expect(connectAsOwner({ provider: "anthropic" }, previous)).toBe("sk-test-key");
  });

  it("rejects a save without a key when no credential exists", () => {
    expect(() => connectAsOwner({ provider: "anthropic" })).toThrow(/API key/);
  });
});

describe("API key connections", () => {
  it("keeps other providers' API keys working", () => {
    expect(connectAsOwner({ provider: "anthropic", apiKey: "sk-test-key-123" })).toBe(
      "sk-test-key-123",
    );
    expect(connectAsOwner({ provider: "openai", apiKey: "sk-test-key-123" })).toBe(
      "sk-test-key-123",
    );
  });
});

describe("modelCredentialDto", () => {
  it("reports a stored API key without returning the secret", () => {
    const deepseek = connectAsOwner({
      provider: "deepseek",
      apiKey: "sk-deepseek-test",
    });
    const row = {
      id: "cred-deepseek",
      provider: "deepseek",
      label: "DeepSeek",
      isDefault: true,
      defaultModel: "deepseek-chat",
    };
    expect(modelCredentialDto(row, deepseek)).toMatchObject({ hasKey: true });
    expect(JSON.stringify(modelCredentialDto(row, deepseek))).not.toContain("sk-deepseek-test");

    expect(modelCredentialDto(row).hasKey).toBe(false);
  });

  it("exposes defaultModel as modelId for provider credentials", () => {
    expect(
      modelCredentialDto({
        id: "cred-2",
        provider: "xai",
        label: "xAI",
        isDefault: false,
        defaultModel: "grok-4.6",
      }),
    ).toEqual({
      id: "cred-2",
      provider: "xai",
      label: "xAI",
      hasKey: false,
      isDefault: false,
      modelId: "grok-4.6",
    });
  });
});

it("exposes saved Azure credentials under the catalog provider id", () => {
  expect(
    modelCredentialDto({
      id: "credential-azure",
      provider: "azure-openai-responses",
      label: "Azure",
      isDefault: true,
      defaultModel: "gpt-4o",
    }),
  ).toMatchObject({ provider: "azure", modelId: "gpt-4o" });
});
