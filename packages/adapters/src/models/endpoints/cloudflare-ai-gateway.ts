import type { AgentRunModel } from "@rakazo/adapter-kit";
import type { ModelRoutingField } from "@rakazo/contracts";
import { modelRoutingId } from "@rakazo/contracts";

// hand-rolled: HR-78 UNAPPROVED (awaiting owner approval)
export const CLOUDFLARE_AI_GATEWAY_PROVIDER_ID = "cloudflare-ai-gateway";

/** Workers AI routes directly to an account rather than through an AI Gateway. */
export const CLOUDFLARE_WORKERS_AI_PROVIDER_ID = "cloudflare-workers-ai";

/** A key alone cannot route an AI Gateway: it also needs the account and gateway ids. */
export const CLOUDFLARE_AI_GATEWAY_CONFIG_MESSAGE =
  "Cloudflare AI Gateway needs an account ID and a gateway ID.";

export const isCloudflareModelProvider = (provider: string) =>
  provider === CLOUDFLARE_AI_GATEWAY_PROVIDER_ID || provider === CLOUDFLARE_WORKERS_AI_PROVIDER_ID;

/** The ids each provider's catalog entries ask for. */
export function cloudflareRoutingFields(provider: string): ModelRoutingField[] | undefined {
  if (provider === CLOUDFLARE_AI_GATEWAY_PROVIDER_ID) return ["accountId", "gatewayId"];
  return provider === CLOUDFLARE_WORKERS_AI_PROVIDER_ID ? ["accountId"] : undefined;
}

export function cloudflareModelConfigMessage(provider: string): string {
  return provider === CLOUDFLARE_WORKERS_AI_PROVIDER_ID
    ? "Cloudflare Workers AI needs an account ID."
    : CLOUDFLARE_AI_GATEWAY_CONFIG_MESSAGE;
}

/** The saved routing ids a Cloudflare connection needs, when they are all there and path-safe. */
export function cloudflareModelRouting(input: {
  provider: string;
  accountId?: string | null;
  gatewayId?: string | null;
}): { accountId: string; gatewayId?: string } | undefined {
  if (!isCloudflareModelProvider(input.provider)) return undefined;
  const accountId = modelRoutingId(input.accountId);
  if (input.provider === CLOUDFLARE_WORKERS_AI_PROVIDER_ID)
    return accountId ? { accountId } : undefined;
  const gatewayId = modelRoutingId(input.gatewayId);
  return accountId && gatewayId ? { accountId, gatewayId } : undefined;
}

/**
 * The ids the catalog's templated Cloudflare host takes: Workers AI needs an account, AI Gateway
 * a gateway too; a connection without them is refused.
 */
export function cloudflareProviderEnv(
  model: Pick<AgentRunModel, "provider" | "accountId" | "gatewayId">,
): Record<string, string> | undefined {
  if (!isCloudflareModelProvider(model.provider)) return undefined;
  const routing = cloudflareModelRouting(model);
  if (!routing) throw new Error(cloudflareModelConfigMessage(model.provider));
  return {
    CLOUDFLARE_ACCOUNT_ID: routing.accountId,
    ...(routing.gatewayId ? { CLOUDFLARE_GATEWAY_ID: routing.gatewayId } : {}),
  };
}
