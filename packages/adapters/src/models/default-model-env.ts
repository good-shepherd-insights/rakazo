// compat-shim(after v0.19.0): PI_DEFAULT_PROVIDER, PI_DEFAULT_MODEL and PI_DEFAULT_CREDENTIALS are
// the names older releases read the deployment's default model from. They still work, and the
// neutral name wins when both are set.

/** DEFAULT_MODEL_PROVIDER: the provider of the deployment's default model; OpenRouter if unset. */
export function defaultModelProvider(env: NodeJS.ProcessEnv = process.env): string {
  return env.DEFAULT_MODEL_PROVIDER?.trim() || env.PI_DEFAULT_PROVIDER?.trim() || "openrouter";
}

/** DEFAULT_MODEL: the id of the deployment's default model, if the operator set one. */
export function defaultModelId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.DEFAULT_MODEL?.trim() || env.PI_DEFAULT_MODEL?.trim() || undefined;
}

/** DEFAULT_MODEL_CREDENTIALS: `host` lets the default model use the host's own credentials. */
export function defaultModelCredentials(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.DEFAULT_MODEL_CREDENTIALS?.trim() || env.PI_DEFAULT_CREDENTIALS?.trim() || undefined;
}
