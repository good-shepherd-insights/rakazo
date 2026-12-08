import { aiRecipient } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { AI_DISCLOSURE_VERSION } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import type { DeploymentVoice } from "./deployment-config.js";

/** Shared disclosure identity for the deployment's voice provider. */
export function deploymentVoiceRecipients(
  deployment: DeploymentVoice,
  operations: { synthesize: boolean; transcribe: boolean },
) {
  if (!operations.synthesize && !operations.transcribe) return [];
  const recipient = aiRecipient({ provider: deployment.provider, use: "voice" });
  return recipient ? [recipient] : [];
}

/** Deployment speech may share data only with the recipients the owner already approved. */
export async function hasDeploymentVoiceConsent(
  prisma: Pick<PrismaClient, "aiDataConsent">,
  owner: Pick<Actor, "userId" | "spaceId">,
  deployment: DeploymentVoice,
  operations: { synthesize: boolean; transcribe: boolean },
): Promise<boolean> {
  const recipients = deploymentVoiceRecipients(deployment, operations);
  if (!recipients.length) return true;
  const consents = await prisma.aiDataConsent.findMany({
    where: {
      userId: owner.userId,
      spaceId: owner.spaceId,
      version: AI_DISCLOSURE_VERSION,
      recipientKey: { in: recipients.map((recipient) => recipient.key) },
    },
    select: { recipientKey: true },
  });
  const allowed = new Set(consents.map((consent) => consent.recipientKey));
  return recipients.every((recipient) => allowed.has(recipient.key));
}

export async function requireDeploymentVoiceConsent(
  prisma: Pick<PrismaClient, "aiDataConsent">,
  owner: Pick<Actor, "userId" | "spaceId">,
  deployment: DeploymentVoice,
  operation: "synthesize" | "transcribe",
): Promise<void> {
  if (
    !(await hasDeploymentVoiceConsent(prisma, owner, deployment, {
      synthesize: operation === "synthesize",
      transcribe: operation === "transcribe",
    }))
  )
    throw new ClientError(
      "FORBIDDEN",
      "Review voice data sharing before continuing.",
      "AI_CONSENT_REQUIRED",
    );
}
