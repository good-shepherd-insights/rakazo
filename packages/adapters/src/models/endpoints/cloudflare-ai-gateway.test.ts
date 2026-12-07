import { describe, expect, it } from "vitest";
import {
  CLOUDFLARE_AI_GATEWAY_CONFIG_MESSAGE,
  CLOUDFLARE_AI_GATEWAY_PROVIDER_ID,
  cloudflareProviderEnv,
} from "./cloudflare-ai-gateway.js";

const ACCOUNT_ID = "acct1234";
const GATEWAY_ID = "gateway-1";

describe("Cloudflare AI Gateway routing", () => {
  it("classifies a gateway credential that cannot be routed", () => {
    expect(() => cloudflareProviderEnv({ provider: CLOUDFLARE_AI_GATEWAY_PROVIDER_ID })).toThrow(
      CLOUDFLARE_AI_GATEWAY_CONFIG_MESSAGE,
    );
    expect(() =>
      cloudflareProviderEnv({
        provider: CLOUDFLARE_AI_GATEWAY_PROVIDER_ID,
        accountId: "acct/secret",
        gatewayId: GATEWAY_ID,
      }),
    ).toThrow(CLOUDFLARE_AI_GATEWAY_CONFIG_MESSAGE);
    expect(CLOUDFLARE_AI_GATEWAY_CONFIG_MESSAGE).not.toContain("Provider is not configured");
  });

  it("names the saved account and gateway, and nothing for other providers", () => {
    expect(
      cloudflareProviderEnv({
        provider: CLOUDFLARE_AI_GATEWAY_PROVIDER_ID,
        accountId: ACCOUNT_ID,
        gatewayId: GATEWAY_ID,
      }),
    ).toEqual({ CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID, CLOUDFLARE_GATEWAY_ID: GATEWAY_ID });
    expect(cloudflareProviderEnv({ provider: "openai" })).toBeUndefined();
  });
});
