import type { SecretStore } from "@rakazo/adapter-kit";
import type { AiRecipient } from "@rakazo/contracts";
import { AI_DISCLOSURE_VERSION, modelRoleConnectionId } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { aiRecipient } from "./ai-consent.js";
import {
  ORGANIZATION_MODEL_CONNECTION_PREFIX,
  selectedOrganizationModelConnection,
} from "./model-roles.js";

type Deps = { prisma: PrismaClient; secretStore: Pick<SecretStore, "load"> };
type Scope = { userId: string; spaceId: string };

/**
 * Who receives a model's requests, keyed as the consent check keys it: its provider. Null when the
 * organization connection it names is no longer this member's.
 */
export async function modelAiRecipient(
  deps: Deps,
  scope: Scope,
  model: {
    provider: string;
    id: string | null;
    connectionId?: string | null;
  },
): Promise<Omit<AiRecipient, "allowed"> | null> {
  if (model.id && model.connectionId?.startsWith(ORGANIZATION_MODEL_CONNECTION_PREFIX)) {
    const row = await selectedOrganizationModelConnection(
      deps.prisma,
      scope,
      model.connectionId,
      model.provider,
      model.id,
    );
    if (!row) return null;
  }
  return aiRecipient({ provider: model.provider, use: "model" });
}

/** The recipients this member declined in the Space; helpers and backups never use them. */
export async function declinedAiRecipientKeys(prisma: PrismaClient, scope: Scope) {
  const rows = await prisma.aiDataDecline.findMany({
    where: { userId: scope.userId, spaceId: scope.spaceId, version: AI_DISCLOSURE_VERSION },
    select: { recipientKey: true },
  });
  return new Set(rows.map((row) => row.recipientKey));
}

type RestoredModel = { provider: string; connectionId?: string };

/** Either saved personal model can receive this turn after a computer-mode transition. */
export async function restoredModelsIncludeDeclinedRecipient(
  prisma: PrismaClient,
  scope: Scope,
  restored: { main: RestoredModel; computer: RestoredModel },
): Promise<boolean> {
  const namedModels = [restored.main, restored.computer].filter(
    ({ connectionId }) =>
      connectionId && !connectionId.startsWith(ORGANIZATION_MODEL_CONNECTION_PREFIX),
  );
  if (!namedModels.length) return false;

  const declined = await declinedAiRecipientKeys(prisma, scope);
  return namedModels.some(({ provider }) => {
    const recipient = aiRecipient({ provider, use: "model" });
    return recipient !== null && declined.has(recipient.key);
  });
}

/** Leaves out the models whose recipient this member declined in the Space. */
export async function withoutDeclinedModels<
  T extends {
    provider: string;
    modelId: string;
    credentialId?: string | null;
  },
>(deps: Deps, scope: Scope, choices: T[]): Promise<T[]> {
  if (!choices.length) return choices;
  const declined = await declinedAiRecipientKeys(deps.prisma, scope);
  if (!declined.size) return choices;
  const kept = await Promise.all(
    choices.map(async (choice) => {
      const recipient = await modelAiRecipient(deps, scope, {
        provider: choice.provider,
        id: choice.modelId,
        connectionId: modelRoleConnectionId(choice),
      });
      if (recipient && declined.has(recipient.key)) return null;
      return choice;
    }),
  );
  return kept.filter((choice) => choice !== null);
}
