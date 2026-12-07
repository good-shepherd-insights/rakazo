import { openaiCodexOAuthProvider } from "@mastra/code-sdk/auth/providers/openai-codex";

/** Reads the ChatGPT account id code-sdk's Codex login and refresh put on the credential. */
type AccountIdOf = (credential: { access: string; accountId?: unknown }) => string | undefined;

// primitive: openaiCodexOAuthProvider
export const oauthCredentialAccountId = openaiCodexOAuthProvider.getAccountIdentity as AccountIdOf;
