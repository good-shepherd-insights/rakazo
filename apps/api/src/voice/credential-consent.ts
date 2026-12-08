import { aiRecipient } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { AI_DISCLOSURE_VERSION } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";

export async function hasCredentialVoiceConsent(
  prisma: Pick<PrismaClient, "aiDataConsent">,
  actor: Pick<Actor, "userId" | "spaceId">,
  provider: string,
): Promise<boolean> {
  const recipient = aiRecipient({ provider, use: "voice" });
  if (!recipient) return true;
  const allowed = await prisma.aiDataConsent.findFirst({
    where: {
      userId: actor.userId,
      spaceId: actor.spaceId,
      version: AI_DISCLOSURE_VERSION,
      recipientKey: recipient.key,
    },
    select: { recipientKey: true },
  });
  return Boolean(allowed);
}
