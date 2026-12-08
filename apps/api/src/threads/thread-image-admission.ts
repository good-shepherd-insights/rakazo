import { ORPCError } from "@orpc/server";
import type { SecretStore } from "@rakazo/adapter-kit";
import {
  findConnectedModelCredential,
  knownModelImageInput,
  memberOrganizationMainModel,
  modelAcceptsImageInput,
  modelProviderAllowed,
  modelProviderAllowlist,
  ORGANIZATION_MODEL_CONNECTION_PREFIX,
  resolveMemberMainModel,
  runModelChoice,
  selectConfiguredModel,
  selectedOrganizationModelConnection,
} from "@rakazo/adapters";
import type { Actor, MessageBlock } from "@rakazo/contracts";
import { MODEL_IMAGE_INPUT_ERROR, MODEL_IMAGE_INPUT_UNKNOWN } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { appliedModelRole, findModelCredential, findModelCredentialById } from "@rakazo/db";

type ModelChoice = {
  modelProvider: string | null;
  modelId: string | null;
  thinkingLevel: string | null;
  modelCredentialId?: string | null;
};
export type ImageAdmissionRun = ModelChoice & {
  status: string;
  modelPinned?: boolean;
  trigger?: string | null;
};

/** Never refresh credentials while admitting a send. A supplied Codex catalog may answer image input. */
export async function assertThreadImageInput(
  prisma: PrismaClient,
  actor: Actor,
  botId: string,
  blocks: MessageBlock[],
  run?: ImageAdmissionRun,
  configuration?: {
    secrets: Pick<SecretStore, "load">;
    deployment: { provider: string; model: string } | null;
  },
) {
  if (!blocks.some((block) => block.kind === "image")) return;
  const bot = await prisma.bot.findFirst({
    where: { id: botId, spaceId: actor.spaceId },
    select: { modelProvider: true, modelId: true, modelCredentialId: true, thinkingLevel: true },
  });
  if (!bot) return;
  // A running turn has already selected its model, including any backup switch.
  const running = run?.status === "running" && run.modelProvider && run.modelId;
  const override = run ? runModelChoice(run, bot) : bot;
  const credentialFor = (choice: ModelChoice) =>
    choice.modelProvider && choice.modelId
      ? configuration
        ? findConnectedModelCredential(
            prisma,
            configuration.secrets,
            actor,
            choice.modelProvider,
            choice.modelId,
            { preferredCredentialId: choice.modelCredentialId },
          )
        : findModelCredential(prisma, actor, choice.modelProvider, choice.modelId)
      : null;
  const overrideCredential = await credentialFor(override);
  const selected = selectConfiguredModel({
    override,
    overrideCredential,
    main: configuration
      ? await resolveMemberMainModel({ prisma, secretStore: configuration.secrets }, actor)
      : await mainModelWithoutSecrets(prisma, actor),
    defaults: {
      settings: await prisma.deploymentSettings.findUnique({ where: { id: "default" } }),
      deployment: configuration?.deployment ?? null,
    },
  });
  const provider = running ? run.modelProvider : selected.provider;
  const id = running ? run.modelId : selected.id;
  if (!provider || !id) return;
  // A refused provider's run fails with the allowlist's own refusal, so it is not probed here.
  if (!modelProviderAllowed(modelProviderAllowlist(), provider)) return;
  const supportsImages = knownModelImageInput(provider, id);
  const organizationConnection =
    selected.provider === provider &&
    selected.id === id &&
    selected.connectionId?.startsWith(ORGANIZATION_MODEL_CONNECTION_PREFIX)
      ? await selectedOrganizationModelConnection(
          prisma,
          actor,
          selected.connectionId,
          provider,
          id,
        )
      : undefined;
  const unknownInput =
    organizationConnection === null ||
    (supportsImages === undefined && !modelAcceptsImageInput(provider, id));
  if (supportsImages === false || unknownInput)
    throw new ORPCError("CONFLICT", {
      message: unknownInput ? MODEL_IMAGE_INPUT_UNKNOWN : MODEL_IMAGE_INPUT_ERROR,
      data: { reason: "model_image_input_unsupported" },
    });
}

/** The main model as resolveMemberMainModel picks it, without reading secrets. */
async function mainModelWithoutSecrets(prisma: PrismaClient, actor: Actor) {
  const organization = await memberOrganizationMainModel(prisma, actor);
  if (organization) return organization;
  const { primary } = await appliedModelRole(prisma, actor, "main");
  if (!primary) return null;
  return {
    ...primary,
    credential: primary.credentialId
      ? await findModelCredentialById(prisma, actor, primary.credentialId, primary.provider)
      : await findModelCredential(prisma, actor, primary.provider, primary.modelId),
  };
}
