import { getOAuthProvider } from "@mastra/code-sdk/auth/storage";
import type {
  CredentialStore,
  OAuthCredentials,
  OAuthProviderInterface,
} from "@mastra/code-sdk/auth/types";

// hand-rolled: HR-80 UNAPPROVED (awaiting owner approval)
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

/** A subscription sign-in: code-sdk's login steps and refresh. */
interface SignIn {
  signIn: OAuthProviderInterface;
  steps: SignInSteps;
}

/**
 * The model each subscription sign-in runs on: code-sdk's provider for it, which signs its
 * requests with the stored sign-in and renews it when due.
 */
const SIGNED_MODELS: Readonly<
  Record<string, (modelId: string, authStorage: CredentialStore) => Promise<unknown>>
> = {
  anthropic: async (modelId, authStorage) =>
    (await import("@mastra/code-sdk/providers/claude-max")).opencodeClaudeMaxProvider(modelId, {
      authStorage,
    }),
  "github-copilot": async (modelId, authStorage) =>
    (await import("@mastra/code-sdk/providers/github-copilot")).githubCopilotProvider(modelId, {
      authStorage,
    }),
  "openai-codex": async (modelId, authStorage) =>
    (await import("@mastra/code-sdk/providers/openai-codex")).openaiCodexProvider(modelId, {
      authStorage,
    }),
  xai: async (modelId, authStorage) =>
    (await import("@mastra/code-sdk/providers/xai")).xaiProvider(modelId, { authStorage }),
};

/** The providers a subscription sign-in runs on. */
export const SIGNED_IN_PROVIDERS = Object.keys(SIGNED_MODELS);

/** code-sdk's model for a run on the provider's subscription sign-in. */
export function signedModel(provider: string, modelId: string, authStorage: CredentialStore) {
  const model = Object.hasOwn(SIGNED_MODELS, provider) ? SIGNED_MODELS[provider] : undefined;
  if (!model) throw new Error(`Rakazo offers no subscription sign-in for ${provider}`);
  return model(modelId, authStorage);
}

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

/** The provider's subscription sign-in, when Rakazo offers one: code-sdk's login steps. */
export function providerSignIn(provider: string): SignIn | undefined {
  const signIn = getOAuthProvider(provider);
  const steps = Object.hasOwn(STEPS, provider) ? STEPS[provider] : undefined;
  return signIn && steps ? { signIn, steps } : undefined;
}
