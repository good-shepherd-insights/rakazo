import type { Actor } from "@rakazo/contracts";
import { ModelConnectInputSchema } from "@rakazo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createModelConnector, prepareModelCredential } from "./model-credentials.js";

describe("connection checks", () => {
  it.each([
    { name: "new key", input: { apiKey: "replacement-fixture-key" }, checked: true },
    {
      name: "corrupt saved material",
      input: { apiKey: "replacement-fixture-key" },
      checked: true,
      stored: '{"kind":"api_key","key":17}',
    },
    {
      name: "empty saved key",
      input: { apiKey: "replacement-fixture-key" },
      checked: true,
      stored: '{"kind":"api_key","key":""}',
    },
    { name: "saved key kept", input: {}, checked: false },
  ])("checks only connection changes: $name", async (scenario) => {
    const { input, checked } = scenario;
    const check = vi.fn(async () => undefined);
    const saved = {
      id: "credential-fixture",
      userId: "user-fixture",
      provider: "google-vertex",
      secretId: "secret-fixture",
    };
    const deps = {
      env: {},
      prisma: {
        userModelCredential: { findFirst: vi.fn(async () => saved) },
        secret: { findFirst: vi.fn(async () => ({ ciphertext: "fixture-ciphertext" })) },
      },
      secrets: {
        load: vi.fn(async () => ("stored" in scenario ? scenario.stored : "fixture-model-key")),
      },
      modelConnectionCheck: check,
    } as unknown as RouterDeps;
    const connector = createModelConnector(deps);
    await connector.verifyModelConnection(
      { userId: "user-fixture", spaceId: "space-fixture" } as Actor,
      ModelConnectInputSchema.parse({
        provider: saved.provider,
        credentialId: saved.id,
        modelId: "gemini-4-hydrogen",
        ...input,
      }),
      undefined,
    );
    expect(check).toHaveBeenCalledTimes(checked ? 1 : 0);
    if (checked)
      expect(check).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: saved.provider,
          id: "gemini-4-hydrogen",
          ...input,
        }),
        expect.any(Object),
      );
  });
});

describe("failed connection messages", () => {
  function connector(check: () => Promise<void>) {
    const saved = {
      id: "credential-fixture",
      userId: "user-fixture",
      provider: "google-vertex",
      secretId: "secret-fixture",
    };
    const deps = {
      env: {},
      prisma: {
        userModelCredential: { findFirst: vi.fn(async () => saved) },
        secret: { findFirst: vi.fn(async () => ({ ciphertext: "fixture-ciphertext" })) },
      },
      secrets: {
        load: vi.fn(async () => "fixture-saved-key"),
      },
      modelConnectionCheck: check,
    } as unknown as RouterDeps;
    const { verifyModelConnection } = createModelConnector(deps);
    return (input: Record<string, unknown>) =>
      verifyModelConnection(
        { userId: "user-fixture", spaceId: "space-fixture" } as Actor,
        ModelConnectInputSchema.parse({
          provider: saved.provider,
          credentialId: saved.id,
          modelId: "gemini-4-hydrogen",
          ...input,
        }),
        undefined,
      );
  }

  it("hides the key the request carries", async () => {
    const verify = connector(async () => {
      throw new Error("The provider did not accept replacement-fixture-key for this project.");
    });
    await expect(verify({ apiKey: "replacement-fixture-key" })).rejects.toThrow(
      "The provider did not accept ••• for this project.",
    );
  });

  it("hides a credential it was not given, by its shape", async () => {
    const verify = connector(async () => {
      throw new Error("Incorrect API key provided: other-fixture-1234. Check the key.");
    });
    await expect(verify({ apiKey: "replacement-fixture-key" })).rejects.toThrow(
      "Incorrect API key provided: •••. Check the key.",
    );
  });
});

describe("model provider allowlist", () => {
  const savedAllowlist = process.env.RAKAZO_MODEL_PROVIDER_ALLOWLIST;

  afterEach(() => {
    if (savedAllowlist === undefined) delete process.env.RAKAZO_MODEL_PROVIDER_ALLOWLIST;
    else process.env.RAKAZO_MODEL_PROVIDER_ALLOWLIST = savedAllowlist;
  });

  it("refuses a key for a provider the deployment allowlist leaves out", async () => {
    process.env.RAKAZO_MODEL_PROVIDER_ALLOWLIST = "openrouter";
    await expect(
      prepareModelCredential(
        {} as unknown as RouterDeps,
        { userId: "fixture-user", spaceId: "fixture-space" } as Actor,
        {
          provider: "anthropic",
          credentialId: null,
          plaintext: "fixture-key",
          signal: undefined,
        },
      ),
    ).rejects.toThrow("This model provider is not allowed on this server.");
  });
});
