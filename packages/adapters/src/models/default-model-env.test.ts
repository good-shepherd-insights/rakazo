// compat-shim(after v0.19.0): checks the names older releases read still work.
import { describe, expect, it } from "vitest";
import {
  defaultModelCredentials,
  defaultModelId,
  defaultModelProvider,
} from "./default-model-env.js";

describe("the deployment's default model settings", () => {
  it("reads the names older releases used when the neutral ones are unset", () => {
    const env = {
      PI_DEFAULT_PROVIDER: "anthropic",
      PI_DEFAULT_MODEL: "fixture-model",
      PI_DEFAULT_CREDENTIALS: "host",
    };
    expect(defaultModelProvider(env)).toBe("anthropic");
    expect(defaultModelId(env)).toBe("fixture-model");
    expect(defaultModelCredentials(env)).toBe("host");
  });

  it("prefers the neutral names when both are set", () => {
    const env = {
      DEFAULT_MODEL_PROVIDER: "openai",
      DEFAULT_MODEL: "neutral-model",
      DEFAULT_MODEL_CREDENTIALS: "key",
      PI_DEFAULT_PROVIDER: "anthropic",
      PI_DEFAULT_MODEL: "fixture-model",
      PI_DEFAULT_CREDENTIALS: "host",
    };
    expect(defaultModelProvider(env)).toBe("openai");
    expect(defaultModelId(env)).toBe("neutral-model");
    expect(defaultModelCredentials(env)).toBe("key");
  });

  it("falls back to OpenRouter and no model when nothing is set", () => {
    expect(defaultModelProvider({})).toBe("openrouter");
    expect(defaultModelId({})).toBeUndefined();
  });
});
