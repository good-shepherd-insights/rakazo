import { describe, expect, it } from "vitest";
import { CHATGPT_OAUTH_PROVIDER } from "../sign-in/sign-in-session.js";
import {
  availableForAuth,
  catalogModelAvailableForAuth,
  modelCredentialAuthKindFromPlaintext,
} from "./catalog-availability.js";
import { listModelCatalog } from "./catalog-listing.js";

describe("openai-codex catalog availability", () => {
  const spark = "gpt-5.3-codex-spark";

  it("excludes Codex Spark for ChatGPT subscription sign-in", () => {
    expect(catalogModelAvailableForAuth(CHATGPT_OAUTH_PROVIDER, spark, "oauth", "oauth")).toBe(
      false,
    );
    const oauthCatalog = availableForAuth(listModelCatalog(), {
      byProvider: { [CHATGPT_OAUTH_PROVIDER]: "oauth" },
    });
    expect(
      oauthCatalog.some((entry) => entry.provider === CHATGPT_OAUTH_PROVIDER && entry.id === spark),
    ).toBe(false);
    expect(
      oauthCatalog.some(
        (entry) => entry.provider === CHATGPT_OAUTH_PROVIDER && entry.id === "gpt-6.1-sol",
      ),
    ).toBe(true);
  });

  it("adds nothing for a model-specific auth kind on a model the bundled catalog lacks", () => {
    const spark = "gpt-5.3-codex-spark";
    const oauthProvider = { [CHATGPT_OAUTH_PROVIDER]: "oauth" as const };
    expect(
      availableForAuth(listModelCatalog(), { byProvider: oauthProvider }).some(
        (entry) => entry.provider === CHATGPT_OAUTH_PROVIDER && entry.id === spark,
      ),
    ).toBe(false);
    // The bundled catalog no longer lists Spark for Codex, so an API-key slot cannot list it either.
    expect(
      availableForAuth(listModelCatalog(), {
        byProvider: oauthProvider,
        byModel: {
          [CHATGPT_OAUTH_PROVIDER]: { [spark]: "api_key" },
        },
      }).some((entry) => entry.provider === CHATGPT_OAUTH_PROVIDER && entry.id === spark),
    ).toBe(false);
    expect(
      availableForAuth(listModelCatalog(), {
        byProvider: { [CHATGPT_OAUTH_PROVIDER]: "api_key" },
        byModel: { [CHATGPT_OAUTH_PROVIDER]: { [spark]: "disconnected" } },
      }).some((entry) => entry.provider === CHATGPT_OAUTH_PROVIDER && entry.id === spark),
    ).toBe(false);
  });

  it("allows Codex Spark for an API key, though the bundled catalog no longer lists it for Codex", () => {
    expect(catalogModelAvailableForAuth(CHATGPT_OAUTH_PROVIDER, spark, "api_key", "oauth")).toBe(
      true,
    );
    const apiKeyCatalog = availableForAuth(listModelCatalog(), {
      byProvider: { [CHATGPT_OAUTH_PROVIDER]: "api_key" },
    });
    expect(
      apiKeyCatalog.some(
        (entry) => entry.provider === CHATGPT_OAUTH_PROVIDER && entry.id === spark,
      ),
    ).toBe(false);
  });

  it("hides Spark while openai-codex is disconnected because only subscription sign-in is offered", () => {
    const disconnected = availableForAuth(listModelCatalog());
    expect(
      disconnected.some((entry) => entry.provider === CHATGPT_OAUTH_PROVIDER && entry.id === spark),
    ).toBe(false);
  });

  it("detects oauth credentials from stored JSON", () => {
    const oauth = JSON.stringify({
      type: "oauth",
      access: "access-token",
      refresh: "refresh-token",
      expires: Date.now() + 60_000,
    });
    expect(modelCredentialAuthKindFromPlaintext(oauth)).toBe("oauth");
    expect(modelCredentialAuthKindFromPlaintext("sk-test-api-key-12345678")).toBe("api_key");
  });

  it("does not treat corrupt stored credential JSON as an API key", () => {
    const corrupt = JSON.stringify({ kind: "oauth", credential: { type: "oauth" } });
    expect(() => modelCredentialAuthKindFromPlaintext(corrupt)).toThrow(/corrupt/);
  });
});
