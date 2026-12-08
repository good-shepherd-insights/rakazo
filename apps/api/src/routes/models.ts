import { ORPCError } from "@orpc/server";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import {
  assertModelProviderAllowed,
  listModelCredentials,
  mediaModelsView,
  prepareAllowedThinkingLevels,
  prepareStoredModelAuth,
  selectDefaultCredentialId,
  setMediaModel,
  UNAVAILABLE_MODEL_FOR_AUTH_MESSAGE,
} from "@rakazo/adapters";
import type { ThinkingLevel } from "@rakazo/contracts";
import { backupChoiceKey, usableModelId } from "@rakazo/contracts";
import { ClientError, clampCatalogThinkingLevel } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  accountPreferencesChangesScope,
  appliedModelRole,
  defaultModelCredentialCandidates,
  deleteUnreferencedCredentialSecret,
  deploymentModelChangesScope,
  getModelRole,
  modelCredentialProviderFilter,
  modelRoleTarget,
  Prisma,
  runAsSystemInTransaction,
  saveModelPreference,
  updateModelRole,
  withTransactionRetry,
  writeModelRole,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { disconnectedModelChoices, modelDisconnectPreview } from "../bots/model-pins.js";
import {
  getDeploymentModelSettings,
  updateDeploymentModelSettings,
} from "../models/deployment-model-settings.js";
import { startModelConnect } from "../models/model-connect-analytics.js";
import type { RouterContext } from "./context.js";
import { organizationModelConnectionRoutes } from "./organization-model-connections.js";

/** A secret store outage is answered as one the member waits out; any other failure is unchanged. */
function secretStoreOutage(error: unknown): unknown {
  return error instanceof SecretStoreUnavailableError
    ? new ClientError("SERVICE_UNAVAILABLE", "Service Unavailable", undefined, { cause: error })
    : error;
}

export function modelsRoutes(ctx: RouterContext) {
  const {
    deps,
    connectModelCredential,
    chatCatalog,
    deploymentDefault,
    withImageInput,
    modelRoleCatalog,
    validateRoleChoices,
    authed,
  } = ctx;
  return {
    models: {
      organizationConnections: organizationModelConnectionRoutes(ctx),
      list: authed.models.list.handler(async () => chatCatalog()),
      credentials: authed.models.credentials.handler(async ({ context }) => {
        try {
          return await listModelCredentials(
            { prisma: deps.prisma, secretStore: deps.secrets },
            context.actor,
            { showMainModel: true },
          );
        } catch (error) {
          throw secretStoreOutage(error);
        }
      }),
      forRole: authed.models.forRole.handler(async ({ input }) => modelRoleCatalog(input.role)),
      role: authed.models.role.handler(async ({ context, input }) => {
        if (input.expectedUserId && input.expectedUserId !== context.actor.userId)
          throw new ORPCError("FORBIDDEN");
        const { actor } = context;
        const { role, scope } = input;
        const [settings, deployment] = await Promise.all([
          modelRoleTarget(deps.prisma, actor, scope).then((target) =>
            getModelRole(deps.prisma, target, role),
          ),
          deploymentDefault(actor, role),
        ]);
        return withImageInput(actor, role, { ...settings, ...deployment });
      }),
      setRole: authed.models.setRole.handler(async ({ context, input }) => {
        if (input.expectedUserId && input.expectedUserId !== context.actor.userId)
          throw new ORPCError("FORBIDDEN");
        const { role, primary, backups, scope } = input;
        await validateRoleChoices(context.actor, role, [
          ...(primary ? [primary] : []),
          ...(backups ?? []),
        ]);
        const deployment = await deploymentDefault(context.actor, role);
        const settings = await updateModelRole(
          deps.prisma,
          {
            userId: context.actor.userId,
            spaceId: context.actor.spaceId,
            scope,
            requireActiveOverride: input.requireActiveOverride,
          },
          role,
          { primary, backups },
        );
        // The save may have replaced this Space's organization model.
        if (role === "main" && primary !== undefined)
          await deps.events?.publishSpaceChange?.(
            accountPreferencesChangesScope(context.actor.userId),
            "preferences",
          );
        return withImageInput(context.actor, role, { ...settings, ...deployment });
      }),
      replaceFallback: authed.models.replaceFallback.handler(async ({ context, input }) => {
        const { actor } = context;
        if (input.expectedUserId && input.expectedUserId !== actor.userId)
          throw new ORPCError("FORBIDDEN");
        const { role, scope, key, choice } = input;
        await validateRoleChoices(actor, role, [choice]);
        await updateModelRole(
          deps.prisma,
          {
            userId: actor.userId,
            spaceId: actor.spaceId,
            scope,
            requireActiveOverride: input.requireActiveOverride,
          },
          role,
          { replaceFallback: { key, choice } },
        );
        await deps.events?.publishSpaceChange?.(
          accountPreferencesChangesScope(actor.userId),
          "preferences",
        );
        return { ok: true as const };
      }),
      media: authed.models.media.handler(async ({ context, input }) => {
        if (input.expectedUserId && input.expectedUserId !== context.actor.userId)
          throw new ORPCError("FORBIDDEN");
        const target = await modelRoleTarget(deps.prisma, context.actor, input.scope);
        return mediaModelsView(deps.prisma, target);
      }),
      setMedia: authed.models.setMedia.handler(async ({ context, input }) => {
        if (input.expectedUserId && input.expectedUserId !== context.actor.userId)
          throw new ORPCError("FORBIDDEN");
        const { actor } = context;
        const { role, credentialId, modelId, scope } = input;
        await setMediaModel(
          deps.prisma,
          {
            userId: actor.userId,
            spaceId: actor.spaceId,
            scope,
            requireActiveOverride: input.requireActiveOverride,
          },
          role,
          { credentialId, modelId },
        );
        return mediaModelsView(deps.prisma, await modelRoleTarget(deps.prisma, actor, scope));
      }),
      backups: authed.models.backups.handler(async ({ context }) =>
        (await appliedModelRole(deps.prisma, context.actor, "main")).backups.map(
          ({ provider, modelId, credentialId }) => ({
            provider,
            modelId,
            ...(credentialId ? { credentialId } : {}),
          }),
        ),
      ),
      setBackups: authed.models.setBackups.handler(async ({ context, input }) => {
        const previous = (await appliedModelRole(deps.prisma, context.actor, "main")).backups;
        const backups = input.map((choice) => {
          if (choice.credentialId) return choice;
          const matches = previous.filter(
            (saved) => backupChoiceKey(saved) === backupChoiceKey(choice),
          );
          if (matches.length > 1) throw new ClientError("CONFLICT", "Choose one connection");
          const saved = matches[0];
          return {
            ...choice,
            ...(saved?.credentialId ? { credentialId: saved.credentialId } : {}),
          };
        });
        await validateRoleChoices(context.actor, "main", backups);
        await updateModelRole(
          deps.prisma,
          { userId: context.actor.userId, spaceId: context.actor.spaceId },
          "main",
          { backups },
        );
        await deps.events?.publishSpaceChange?.(
          accountPreferencesChangesScope(context.actor.userId),
          "preferences",
        );
        return { ok: true as const };
      }),
      connect: authed.models.connect.handler(async ({ context, input }) => {
        const { record } = await startModelConnect(deps, context.actor, "api_key", input.provider, {
          surface: input.surface,
          appVersion: input.appVersion,
        });
        try {
          const saved = await connectModelCredential(context.actor, input, context.signal);
          record(input.provider, { name: "model_connected" });
          await bestEffort(
            "signal a saved model connection",
            deps.events?.publishSpaceChange?.(
              accountPreferencesChangesScope(context.actor.userId),
              "preferences",
            ),
          );
          return saved;
        } catch (error) {
          record(input.provider, { name: "model_connect_failed", error });
          throw error;
        }
      }),
      setDefault: authed.models.setDefault.handler(async ({ context, input }) => {
        assertModelProviderAllowed(input.provider);
        const modelId = usableModelId(input.modelId);
        if (!modelId) throw new ORPCError("BAD_REQUEST", { message: "Choose a model" });
        // An omitted level keeps the one this model already has in the main list: on the
        // chosen connection first, then on another, as writeModelRole does.
        const savedChoices = async (
          client: Pick<
            PrismaClient,
            "spaceModelRoleChoice" | "userModelRoleChoice" | "spaceSettingOverride"
          >,
        ) => {
          const main = await appliedModelRole(client, context.actor, "main");
          const key = backupChoiceKey({ provider: input.provider, modelId });
          return [...(main.primary ? [main.primary] : []), ...main.backups].filter(
            (choice) => backupChoiceKey(choice) === key,
          );
        };
        const loadModelState = async (
          client: Pick<PrismaClient, "userModelPreference" | "userModelCredential">,
        ) => {
          const [preferences, credentials] = await Promise.all([
            client.userModelPreference.findMany({
              where: {
                userId: context.actor.userId,
                credential: { provider: modelCredentialProviderFilter(input.provider) },
              },
              include: { credential: true },
            }),
            client.userModelCredential.findMany({
              where: {
                userId: context.actor.userId,
                provider: modelCredentialProviderFilter(input.provider),
              },
            }),
          ]);
          return {
            candidates: defaultModelCredentialCandidates({
              provider: input.provider,
              modelId: input.modelId,
              preferences,
              credentials,
            }),
          };
        };
        await withTransactionRetry(async () => {
          const preparedState = await loadModelState(deps.prisma);
          const preparedAuth = new Map(
            await Promise.all(
              preparedState.candidates.map(
                async (candidate) =>
                  [
                    candidate.secretId,
                    await prepareStoredModelAuth(
                      deps.prisma,
                      deps.secrets,
                      context.actor.userId,
                      candidate.secretId,
                    ),
                  ] as const,
              ),
            ),
          );
          const needsThinking =
            input.thinkingLevel === undefined
              ? (await savedChoices(deps.prisma)).some((choice) => Boolean(choice.thinkingLevel))
              : Boolean(input.thinkingLevel);
          const thinking = needsThinking
            ? prepareAllowedThinkingLevels(input.provider, input.modelId)
            : { allowed: undefined };
          return deps.prisma.$transaction(
            async (tx) => {
              const { candidates } = await loadModelState(tx);
              if (candidates.length === 0) {
                throw new ORPCError("NOT_FOUND", {
                  message: `No model credential is connected for ${input.provider}.`,
                });
              }
              const readyIds: string[] = [];
              let sawReadable = false;
              for (const candidate of candidates) {
                const prepared = preparedAuth.get(candidate.secretId);
                const current = await tx.secret.findFirst({
                  where: { id: candidate.secretId, userId: context.actor.userId, spaceId: null },
                  select: { id: true, ciphertext: true },
                });
                if (!prepared || (current?.ciphertext ?? null) !== prepared.ref) {
                  throw new ORPCError("CONFLICT", { message: "Model credentials changed; retry." });
                }
                const auth = prepared.auth;
                if (auth.status === "unreadable") continue;
                sawReadable = true;
                readyIds.push(candidate.id);
              }
              const chosenId = selectDefaultCredentialId({
                orderedIds: candidates.map((candidate) => candidate.id),
                readyIds,
              });
              const fallbackId = !sawReadable ? candidates[0]?.id : undefined;
              const credentialId = chosenId ?? fallbackId;
              if (!credentialId) {
                throw new ORPCError("BAD_REQUEST", {
                  message: UNAVAILABLE_MODEL_FOR_AUTH_MESSAGE,
                });
              }
              const saved = input.thinkingLevel === undefined ? await savedChoices(tx) : [];
              let thinkingLevel: string | null =
                input.thinkingLevel === undefined
                  ? ((saved.find((choice) => choice.credentialId === credentialId) ?? saved[0])
                      ?.thinkingLevel ?? null)
                  : input.thinkingLevel;
              if (thinkingLevel) {
                if (!needsThinking) {
                  throw new ORPCError("CONFLICT", { message: "Model preferences changed; retry." });
                }
                thinkingLevel = clampCatalogThinkingLevel(thinkingLevel, thinking.allowed);
              }
              await writeModelRole(tx, await modelRoleTarget(tx, context.actor), "main", {
                primary: {
                  provider: input.provider,
                  modelId,
                  thinkingLevel: thinkingLevel as ThinkingLevel | null,
                  credentialId,
                },
              });
              // Older apps edit one model per connection here, so it becomes the connection's own.
              await saveModelPreference(tx, context.actor, credentialId, modelId, thinkingLevel);
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          );
        }).catch((error: unknown) => {
          throw secretStoreOutage(error);
        });
        await deps.events?.publishSpaceChange?.(
          accountPreferencesChangesScope(context.actor.userId),
          "preferences",
        );
        return { ok: true as const };
      }),
      rename: authed.models.rename.handler(async ({ context, input }) => {
        const renamed = await deps.prisma.userModelCredential.updateMany({
          where: { id: input.credentialId, userId: context.actor.userId },
          data: { label: input.label },
        });
        if (renamed.count === 0)
          throw new ORPCError("NOT_FOUND", { message: "Connection not found" });
        await deps.events?.publishSpaceChange?.(
          accountPreferencesChangesScope(context.actor.userId),
          "preferences",
        );
        return { ok: true as const };
      }),
      disconnectPreview: authed.models.disconnectPreview.handler(async ({ context, input }) =>
        modelDisconnectPreview(deps, context.actor, input),
      ),
      disconnect: authed.models.disconnect.handler(async ({ context, input }) => {
        await withTransactionRetry(() =>
          deps.prisma.$transaction(
            async (tx) => {
              const provider = modelCredentialProviderFilter(input.provider);
              const connections = await tx.userModelCredential.findMany({
                where: { userId: context.actor.userId, provider },
              });
              // Older apps disconnect every connection of the provider.
              const existing = input.credentialId
                ? connections.filter((row) => row.id === input.credentialId)
                : connections;
              if (input.credentialId && existing.length === 0) return;
              const ids = existing.map((row) => row.id);
              const lastConnection = existing.length === connections.length;
              const roleRows = disconnectedModelChoices(
                context.actor.userId,
                provider,
                ids,
                lastConnection,
              );
              // Its models leave every purpose in the account's models and every Space's,
              // like the connection itself; the tenant scope would otherwise limit the
              // Space deletes to the active Space.
              await tx.userModelRoleChoice.deleteMany({ where: roleRows });
              await runAsSystemInTransaction(
                tx,
                "disconnect a model connection from every Space",
                async () => {
                  await tx.spaceModelRoleChoice.deleteMany({ where: roleRows });
                },
              );
              if (existing.length === 0) return;
              await tx.userModelCredential.deleteMany({
                where: { userId: context.actor.userId, id: { in: ids } },
              });
              for (const row of existing) {
                await deleteUnreferencedCredentialSecret(tx, {
                  credentialKind: "model",
                  credentialId: row.id,
                  secretId: row.secretId,
                });
              }
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          ),
        );
        await deps.events?.publishSpaceChange?.(
          accountPreferencesChangesScope(context.actor.userId),
          "preferences",
        );
        return { ok: true as const };
      }),
      deployment: {
        get: authed.models.deployment.get.handler(({ context }) =>
          getDeploymentModelSettings(deps, context.actor),
        ),
        update: authed.models.deployment.update.handler(async ({ context, input }) => {
          const saved = await updateDeploymentModelSettings(
            deps,
            context.actor,
            input,
            context.signal,
          );
          void deps.events?.publishSpaceChange?.(deploymentModelChangesScope, "deploymentModel");
          return saved;
        }),
      },
    },
  };
}
