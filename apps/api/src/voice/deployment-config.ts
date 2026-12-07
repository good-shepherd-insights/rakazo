import {
  isVoiceProviderId,
  voiceDeploymentConnectionSupported,
  voiceDeploymentModelSupported,
} from "@rakazo/adapters";
import { z } from "zod";

const httpEndpoint = z.url({ protocol: /^https?$/ });

const deploymentVoiceSchema = z
  .object({
    provider: z.string().min(1),
    connection: z
      .object({
        plaintext: z.string().trim().min(1),
        baseUrl: httpEndpoint.optional(),
        sttBaseUrl: httpEndpoint.optional(),
        sttApiKey: z.string().optional(),
        ttsModel: z.string().trim().min(1),
        sttModel: z.string().trim().min(1),
      })
      .strict(),
    voiceId: z.string().min(1),
  })
  .strict();

export type DeploymentVoice = z.infer<typeof deploymentVoiceSchema>;

/** Deliberately omit validation details: they can contain secret input values. */
export function deploymentVoiceFromEnv(
  value: string | undefined,
  allowPrivateEndpoint = false,
): DeploymentVoice | undefined {
  if (!value) return undefined;
  try {
    const config = deploymentVoiceSchema.parse(JSON.parse(value));
    const { connection } = config;
    if (
      !isVoiceProviderId(config.provider) ||
      !voiceDeploymentConnectionSupported(config.provider, connection, { allowPrivateEndpoint }) ||
      !voiceDeploymentModelSupported(config.provider, connection.ttsModel) ||
      !voiceDeploymentModelSupported(config.provider, connection.sttModel, "transcribe")
    ) {
      throw new Error("Invalid deployment speech configuration");
    }
    return config;
  } catch {
    throw new Error("Invalid DEPLOYMENT_VOICE connection");
  }
}
