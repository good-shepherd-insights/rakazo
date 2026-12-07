import { describe, expect, it } from "vitest";
import { resolvedModelRunFields } from "../../runs/turn/run-model.js";
import { listModelCatalog } from "../catalog/catalog-listing.js";
import { buildModelConnectPlaintext, modelCredentialDto } from "../model-connect.js";
import { parseModelSecret, serializeModelSecret } from "../model-secret.js";

const CHAT_MODEL = "~deepseek/deepseek-flash-latest";
const apiKey = "fake-gateway-key";

describe("zero data retention in the stored connection", () => {
  const input = { provider: "openrouter", apiKey, modelId: CHAT_MODEL };

  it("round trips, and survives an edit that does not mention it or a key rotation", () => {
    const saved = buildModelConnectPlaintext({ ...input, zeroDataRetention: true });
    expect(parseModelSecret(saved)).toMatchObject({ key: apiKey, zeroDataRetention: true });
    const edited = buildModelConnectPlaintext({ provider: "openrouter" }, saved);
    expect(parseModelSecret(edited)).toMatchObject({ key: apiKey, zeroDataRetention: true });
    const rotated = buildModelConnectPlaintext(
      { provider: "openrouter", apiKey: "new-fake-key" },
      saved,
    );
    expect(parseModelSecret(rotated)).toMatchObject({
      key: "new-fake-key",
      zeroDataRetention: true,
    });
  });

  it("clears on an explicit false and goes back to the bare key shape", () => {
    const saved = buildModelConnectPlaintext({ ...input, zeroDataRetention: true });
    const cleared = buildModelConnectPlaintext(
      { provider: "openrouter", zeroDataRetention: false },
      saved,
    );
    expect(parseModelSecret(cleared)).toEqual({ kind: "api_key", key: apiKey });
    expect(buildModelConnectPlaintext(input)).toBe(
      buildModelConnectPlaintext({ ...input, zeroDataRetention: false }),
    );
  });

  it("is never written for a provider without the control", () => {
    expect(
      parseModelSecret(
        buildModelConnectPlaintext({ provider: "anthropic", apiKey, zeroDataRetention: true }),
      ),
    ).not.toHaveProperty("zeroDataRetention");
  });

  it("counts a stored value that is not true as off", () => {
    for (const stored of ["yes", 1, "true", null, false]) {
      const parsed = parseModelSecret(JSON.stringify({ key: apiKey, zeroDataRetention: stored }));
      expect(parsed).not.toHaveProperty("zeroDataRetention");
    }
    expect(parseModelSecret(serializeModelSecret({ kind: "api_key", key: apiKey }))).toEqual({
      kind: "api_key",
      key: apiKey,
    });
  });

  it("is reported on the credential only while on", () => {
    const row = { id: "credential-fixture", provider: "openrouter", label: "Gateway" };
    const on = buildModelConnectPlaintext({ ...input, zeroDataRetention: true });
    expect(modelCredentialDto(row, on).zeroDataRetention).toBe(true);
    expect(modelCredentialDto(row, buildModelConnectPlaintext(input))).not.toHaveProperty(
      "zeroDataRetention",
    );
    expect(modelCredentialDto(row)).not.toHaveProperty("zeroDataRetention");
  });
});

describe("the catalog", () => {
  it("advertises it on the model named by the deployment's default setting too", () => {
    const previous = process.env.DEFAULT_MODEL;
    process.env.DEFAULT_MODEL = "example/not-in-the-catalog";
    try {
      const entry = listModelCatalog().find((model) => model.id === "example/not-in-the-catalog");
      expect(entry?.dataRetentionControl).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.DEFAULT_MODEL;
      else process.env.DEFAULT_MODEL = previous;
    }
  });

  it("advertises the control only for providers that declare it", () => {
    const entries = listModelCatalog();
    const control = new Set(
      entries.filter((entry) => entry.dataRetentionControl).map((entry) => entry.provider),
    );
    expect([...control]).toEqual(["openrouter"]);
  });
});

describe("the run", () => {
  it("carries the flag only for a connection that has it on", () => {
    const resolved = {
      apiKey,
      connectionId: undefined,
      redact: [] as string[],
      callObserver: undefined,
    };
    expect(resolvedModelRunFields({ ...resolved, zeroDataRetention: true })).toMatchObject({
      zeroDataRetention: true,
    });
    expect(resolvedModelRunFields(resolved)).not.toHaveProperty("zeroDataRetention");
    expect(resolvedModelRunFields({ ...resolved, zeroDataRetention: false })).not.toHaveProperty(
      "zeroDataRetention",
    );
  });
});
