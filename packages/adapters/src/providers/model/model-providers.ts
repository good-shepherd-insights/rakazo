import { createAnthropic } from "@ai-sdk/anthropic";
import { createCerebras } from "@ai-sdk/cerebras";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createMistral } from "@ai-sdk/mistral";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createTogetherAI } from "@ai-sdk/togetherai";
import { createXai } from "@ai-sdk/xai";
import { getGitHubCopilotBaseUrl } from "@mastra/code-sdk/auth/providers/github-copilot";
import { getOAuthProvider } from "@mastra/code-sdk/auth/storage";
import type {
  CredentialStore,
  OAuthCredentials,
  OAuthProviderInterface,
} from "@mastra/code-sdk/auth/types";
import type { LanguageModelMiddleware } from "ai";
import { createGateway } from "ai";
import type { LanguageModelV4 } from "../../runtime/runtime-model.js";

/** What every provider factory is given: the catalog's host, the run's key, headers and fetch. */
interface ProviderSettings {
  baseURL?: string;
  apiKey?: string;
  headers: Record<string, string>;
  fetch?: typeof globalThis.fetch;
}

type ProviderFactory = (
  settings: ProviderSettings,
  modelId: string,
  provider: string,
) => LanguageModelV4;

/** What an AI SDK package's provider gives for a model id, made from a run's settings. */
type Sdk = (settings: ProviderSettings) => (modelId: string) => LanguageModelV4;

/**
 * How Rakazo calls a provider or AI SDK package: its factory, loaded on first use; or for a
 * provider, another row's factory (`api`) at its own host. `vendor` is the provider whose Mastra
 * data describes the models of one Mastra does not list.
 */
interface ProviderRow {
  load?: () => Promise<ProviderFactory>;
  api?: string;
  baseUrl?: string;
  vendor?: string;
}

// hand-rolled: HR-79 UNAPPROVED (awaiting owner approval)
/** A package's factory at the run's host; `ownHost` keeps the one the SDK builds itself. */
const atHost =
  (sdk: Sdk): ProviderFactory =>
  (settings, modelId) =>
    sdk(settings)(modelId);
const ownHost =
  (sdk: Sdk): ProviderFactory =>
  ({ baseURL: _, ...settings }, modelId) =>
    sdk(settings)(modelId);

/**
 * The AI SDK packages Rakazo calls the providers in Mastra's registry with, by the package the
 * registry names (one it names no package for is called over OpenAI-compatible chat at its
 * host), and the providers Mastra does not list or lists without a package or host, by id.
 */
export const PROVIDER_FACTORIES: Readonly<Record<string, ProviderRow>> = {
  "@ai-sdk/openai-compatible": {
    load: async () => (settings, modelId, name) =>
      createOpenAICompatible({
        ...settings,
        baseURL: settings.baseURL ?? "",
        name,
        includeUsage: true,
      }).chatModel(modelId),
  },
  "@ai-sdk/openai": { load: async () => atHost((settings) => createOpenAI(settings).responses) },
  // A host may be listed without the `/v1` the SDK's base URL ends in.
  "@ai-sdk/anthropic": {
    load: async () =>
      atHost(({ baseURL, ...settings }) =>
        createAnthropic({
          ...settings,
          baseURL: baseURL && `${baseURL.replace(/\/+$/, "").replace(/\/v1$/, "")}/v1`,
        }),
      ),
  },
  "@ai-sdk/google": { load: async () => atHost(createGoogleGenerativeAI) },
  "@ai-sdk/mistral": { load: async () => atHost(createMistral) },
  "@ai-sdk/xai": { load: async () => atHost((settings) => createXai(settings).responses) },
  "@ai-sdk/cerebras": { load: async () => atHost(createCerebras) },
  "@ai-sdk/togetherai": { load: async () => atHost(createTogetherAI) },
  // Mastra's registry lists Vercel's gateway without a host: Mastra calls it with the AI SDK's own.
  vercel: { load: async () => ownHost(createGateway) },
  // Codex keeps OpenAI's host, which its signing rewrites.
  "openai-codex": {
    load: async () => ownHost((settings) => createOpenAI(settings).responses),
    vendor: "openai",
  },
  azure: {
    load: () =>
      import("@ai-sdk/azure").then(({ createAzure }) =>
        ownHost((settings) => createAzure(settings).responses),
      ),
    vendor: "openai",
  },
  "google-vertex": {
    load: () => import("@ai-sdk/google-vertex").then(({ createVertex }) => ownHost(createVertex)),
    vendor: "google",
  },
  "amazon-bedrock": {
    load: () =>
      import("@ai-sdk/amazon-bedrock").then(({ createAmazonBedrock }) =>
        ownHost(createAmazonBedrock),
      ),
  },
  // As code-sdk's `githubCopilotProvider` calls every Copilot model.
  "github-copilot": { api: "@ai-sdk/openai-compatible", baseUrl: getGitHubCopilotBaseUrl() },
  // The gateway's unified endpoint, which takes `provider/model` ids.
  "cloudflare-ai-gateway": {
    api: "@ai-sdk/openai-compatible",
    baseUrl:
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Mastra's host placeholders, filled per connection.
      "https://gateway.ai.cloudflare.com/v1/${CLOUDFLARE_ACCOUNT_ID}/${CLOUDFLARE_GATEWAY_ID}/compat",
  },
};

/** How a signed-in run's requests go out: code-sdk's signing fetch, and what else they need. */
interface SignedRequests {
  fetch: typeof globalThis.fetch;
  middleware?: LanguageModelMiddleware;
}

/** A started sign-in: the link to open, the code to enter there, and what its next step needs. */
export interface SignInStart {
  url: string;
  userCode?: string;
  pending: unknown;
}

/** One poll of a device sign-in, as code-sdk's `poll*DeviceLogin` answers it. */
export type SignInPoll =
  | { status: "complete"; credentials: OAuthCredentials }
  | { status: "pending"; nextPollMs: number; pending?: unknown }
  | { status: "failed"; error: string };

/**
 * code-sdk's step-by-step login, for steps that span requests: a device sign-in polls until the
 * person approves; a pasted-code sign-in completes with the code they paste.
 */
export type SignInSteps = {
  start(): Promise<SignInStart>;
} & (
  | { poll(pending: unknown): Promise<SignInPoll>; complete?: never }
  | { complete(code: string, pending: unknown): Promise<OAuthCredentials>; poll?: never }
);

/** A subscription sign-in: code-sdk's login steps and refresh, and its request signing. */
interface SignIn {
  signIn: OAuthProviderInterface;
  steps: SignInSteps;
  sign(authStorage: CredentialStore): Promise<SignedRequests>;
}

// hand-rolled: HR-80 UNAPPROVED (awaiting owner approval)
/** The providers Rakazo offers a subscription sign-in for: code-sdk's request signing for each. */
const SIGNING: Readonly<Record<string, SignIn["sign"]>> = {
  // A Claude Pro/Max request goes out as Claude Code sends it.
  async anthropic(authStorage) {
    const { buildAnthropicOAuthFetch, claudeCodeMiddleware } = await import(
      "@mastra/code-sdk/providers/claude-max"
    );
    return { fetch: buildAnthropicOAuthFetch({ authStorage }), middleware: claudeCodeMiddleware };
  },
  // Each Copilot model is called over its catalog API at the catalog's host.
  async "github-copilot"(authStorage) {
    const { buildGitHubCopilotOAuthFetch } = await import(
      "@mastra/code-sdk/providers/github-copilot"
    );
    return { fetch: buildGitHubCopilotOAuthFetch({ authStorage, rewriteUrl: false }) };
  },
  async "openai-codex"(authStorage) {
    const { buildOpenAICodexOAuthFetch } = await import("@mastra/code-sdk/providers/openai-codex");
    return { fetch: buildOpenAICodexOAuthFetch({ authStorage }) };
  },
  async xai(authStorage) {
    const { buildXAIOAuthFetch } = await import("@mastra/code-sdk/providers/xai");
    return { fetch: buildXAIOAuthFetch({ authStorage }) };
  },
};

/** Each sign-in's code-sdk login steps. */
const STEPS: Readonly<Record<string, SignInSteps>> = {
  // Claude's link shows a code the person pastes back; the verifier made with the link completes it.
  anthropic: {
    async start() {
      const { startAnthropicLogin } = await import("@mastra/code-sdk/auth/providers/anthropic");
      const { url, verifier } = await startAnthropicLogin();
      return { url, pending: verifier };
    },
    async complete(code, verifier) {
      const { completeAnthropicLogin } = await import("@mastra/code-sdk/auth/providers/anthropic");
      return completeAnthropicLogin(code, verifier as string);
    },
  },
  // ChatGPT's device flow; its browser flow waits on a local port.
  "openai-codex": {
    async start() {
      const { startCodexDeviceLogin } = await import(
        "@mastra/code-sdk/auth/providers/openai-codex"
      );
      const pending = await startCodexDeviceLogin();
      return { url: pending.url, userCode: pending.userCode, pending };
    },
    async poll(pending) {
      const { pollCodexDeviceLogin } = await import("@mastra/code-sdk/auth/providers/openai-codex");
      return pollCodexDeviceLogin(pending as Parameters<typeof pollCodexDeviceLogin>[0]);
    },
  },
  // github.com's own Copilot; an Enterprise host is never asked for.
  "github-copilot": {
    async start() {
      const { startGitHubCopilotDeviceLogin } = await import(
        "@mastra/code-sdk/auth/providers/github-copilot"
      );
      const pending = await startGitHubCopilotDeviceLogin();
      return { url: pending.url, userCode: pending.userCode, pending };
    },
    async poll(pending) {
      const { pollGitHubCopilotDeviceLogin } = await import(
        "@mastra/code-sdk/auth/providers/github-copilot"
      );
      return pollGitHubCopilotDeviceLogin(
        pending as Parameters<typeof pollGitHubCopilotDeviceLogin>[0],
      );
    },
  },
  xai: {
    async start() {
      const { startXAIDeviceLogin } = await import("@mastra/code-sdk/auth/providers/xai");
      const pending = await startXAIDeviceLogin();
      return { url: pending.url, userCode: pending.userCode, pending };
    },
    async poll(pending) {
      const { pollXAIDeviceLogin } = await import("@mastra/code-sdk/auth/providers/xai");
      return pollXAIDeviceLogin(pending as Parameters<typeof pollXAIDeviceLogin>[0]);
    },
  },
};

/** The provider's subscription sign-in, when Rakazo offers one: code-sdk's login steps and signing. */
export function providerSignIn(provider: string): SignIn | undefined {
  const signIn = getOAuthProvider(provider);
  const sign = Object.hasOwn(SIGNING, provider) ? SIGNING[provider] : undefined;
  const steps = Object.hasOwn(STEPS, provider) ? STEPS[provider] : undefined;
  return signIn && sign && steps ? { signIn, steps, sign } : undefined;
}
