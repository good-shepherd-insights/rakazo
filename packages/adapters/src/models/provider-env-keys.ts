import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** Whether Application Default Credentials exist: the named file, or gcloud's default one. */
function vertexAdcCredentialsExist(env: NodeJS.ProcessEnv): boolean {
  const named = env.GOOGLE_APPLICATION_CREDENTIALS;
  return existsSync(
    named || path.join(homedir(), ".config", "gcloud", "application_default_credentials.json"),
  );
}

/**
 * Whether the host signs the provider's requests with its own cloud credentials rather than a
 * key: Vertex AI through Application Default Credentials with the project and location the
 * AI SDK's Vertex provider reads, Bedrock through any source the AWS SDK reads.
 */
export function hostCredentialsAvailable(
  provider: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (provider === "google-vertex") {
    return (
      Boolean(env.GOOGLE_VERTEX_PROJECT) &&
      Boolean(env.GOOGLE_VERTEX_LOCATION) &&
      vertexAdcCredentialsExist(env)
    );
  }
  if (provider === "amazon-bedrock") {
    return Boolean(
      env.AWS_PROFILE ||
        (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) ||
        env.AWS_BEARER_TOKEN_BEDROCK ||
        env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ||
        env.AWS_CONTAINER_CREDENTIALS_FULL_URI ||
        env.AWS_WEB_IDENTITY_TOKEN_FILE,
    );
  }
  return false;
}
