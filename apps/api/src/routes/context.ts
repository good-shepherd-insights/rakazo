import { implement, ORPCError } from "@orpc/server";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import {
  adminDeploymentModel,
  assertModelProviderAllowed,
  createFaviconResolver,
  decisionModelCatalog,
  deploymentModelRole,
  findConnectedModelCredential,
  getAvailableThinkingLevelsForModel,
  getModelReasoningOptions,
  hasReadyModelCredential,
  isAutoReviewCheckerConfigured,
  MastraGatewayRegistry,
  McpOAuthBroker,
  McpOAuthDefaultClientSettings,
  modelAcceptsImageInput,
  modelSupportsAttachments,
  prepareAllowedThinkingLevels,
  validateConnectedModelChoice,
} from "@rakazo/adapters";
import type {
  Actor,
  ModelCatalogEntry,
  ModelRole,
  ModelRoleChoice,
  ModelRoleView,
} from "@rakazo/contracts";
import { appContract, canonicalProviderId, hasLab, modelSupportsRole } from "@rakazo/contracts";
import {
  assertSpaceNotPaused,
  createGroupRepos,
  createRepos,
  recordSecurityEvent,
  runAsTenant,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { procedureSecurityEvent } from "../auth/security-audit.js";
import { createAgentImportServices } from "../bots/agent-import-services.js";
import { createAgentSkillsService } from "../bots/agent-skills.js";
import { createBotRemoval } from "../bots/bot-removal.js";
import { rosterChangeFor } from "../bots/roster-procedures.js";
import { createTaughtSkillsService } from "../bots/taught-skills.js";
import { createMcpServers } from "../integrations/mcp-servers.js";
import { createModelConnector } from "../models/model-credentials.js";
import type { RouterDeps } from "../router.js";
import { createRoutineAnnouncer } from "../routines/routines.js";
import { spaceChangesFor } from "../spaces/space-change-procedures.js";
import { meDto } from "./shared.js";

/**
 * Runs an authenticated procedure with row-level security scoped to the actor's
 * Space. A streamed result is read after the procedure returns, so each step of
 * its iterator re-enters the same scope.
 */
export async function asTenant<T extends { output: unknown }>(
  actor: Actor,
  next: () => T | PromiseLike<T>,
): Promise<T> {
  const result = await runAsTenant(actor, next);
  const output = result.output;
  if (!output || typeof output !== "object" || !(Symbol.asyncIterator in output)) return result;
  const iterator = output as AsyncIterator<unknown> & AsyncIterable<unknown>;
  const scoped: AsyncIterableIterator<unknown> = {
    next: (...args) => runAsTenant(actor, () => iterator.next(...args)),
    return: (value) =>
      runAsTenant(actor, () => iterator.return?.(value) ?? { done: true as const, value }),
    throw: (error) =>
      runAsTenant(actor, () => (iterator.throw ? iterator.throw(error) : Promise.reject(error))),
    [Symbol.asyncIterator]() {
      return scoped;
    },
  };
  return { ...result, output: scoped };
}

export function createRouterContext(deps: RouterDeps) {
  const os = implement(appContract).$context<{
    actor: Actor | null;
    /** The signed-in session, so a push token ends with the session that registered it. */
    sessionId?: string;
    browserSessionCookie?: string;
    nativeSessionId?: string;
    signal?: AbortSignal;
    /** Re-runs the request's auth so a long-lived stream notices sign-out and revocation. */
    stillAuthorized?: () => Promise<boolean>;
  }>();
  const repos = createRepos(deps.prisma, {
    phoneCallsEnabled: deps.env?.phoneCallsEnabled,
    phoneCallRingSeconds: deps.env?.phoneCallRingSeconds,
  });
  const onboardingDeps = {
    prisma: deps.prisma,
    events: deps.events,
    connectors: deps.connectors,
    jobs: deps.jobs,
  };
  const mcpOAuth = deps.mcpOAuth ?? new McpOAuthBroker(deps.prisma, deps.secrets);
  const mcpOAuthDefaults =
    deps.mcpOAuthDefaults ?? new McpOAuthDefaultClientSettings(deps.prisma, deps.secrets);
  const {
    mcpAwaitsOAuth,
    probeMcpServer,
    beginMcpProbe,
    removeMcpServerInTransaction,
    prepareMcpServer,
    insertMcpServer,
    announceMcpServer,
  } = createMcpServers(deps, mcpOAuth);
  const announceRoutine = createRoutineAnnouncer(deps);
  const { verifyModelConnection, connectModelCredential } = createModelConnector(deps);
  const favicons = deps.favicons ?? createFaviconResolver();
  const botModelValidation = (actor: Actor) => ({
    prisma: deps.prisma,
    secretStore: deps.secrets,
    defaultModel: async () => {
      const me = await meDto(deps, actor);
      return { provider: me.defaultProvider, model: me.defaultModel };
    },
  });
  const removeBot = createBotRemoval(deps, repos);
  const agentImportServices = createAgentImportServices({
    deps,
    repos,
    verifyModelConnection,
    botModelValidation,
    prepareMcpServer,
    insertMcpServer,
    announceRoutine,
  });
  // The scripted fixture only exists to drive the scripted runtime; a real runtime
  // cannot execute it, so it stays out of the user-facing catalog otherwise.
  const chatCatalog = (role: ModelRole = "main"): ModelCatalogEntry[] => [
    // Mastra's registry as the pickers read it: each model's reasoning levels and image support.
    ...Object.entries(MastraGatewayRegistry.getInstance().getProviders()).flatMap(
      ([provider, config]) =>
        config.models.map((id): ModelCatalogEntry => {
          const options = getModelReasoningOptions(`${provider}/${id}`);
          return {
            provider,
            providerName: config.name,
            id,
            label: id,
            reasoning: Boolean(options?.length),
            thinkingLevels: getAvailableThinkingLevelsForModel(`${provider}/${id}`, options),
            images: modelSupportsAttachments(`${provider}/${id}`) ?? false,
          };
        }),
    ),
    ...(deps.env.agentRuntime === "scripted"
      ? [{ provider: "scripted", id: "scripted", label: "Scripted runtime (local verification)" }]
      : []),
    ...(role === "approval" ? decisionModelCatalog() : []),
  ];

  // Shown where a member chose no model, so the list names what actually runs.
  const deploymentDefault = async (
    actor: Actor,
    role: ModelRole,
  ): Promise<Pick<ModelRoleView, "deploymentPrimary">> => {
    if (role === "main") {
      const settings = await deps.prisma.deploymentSettings.findUnique({
        where: { id: "default" },
      });
      if (!deps.env.deploymentModelConfigured && !adminDeploymentModel(settings))
        return { deploymentPrimary: null };
      return {
        deploymentPrimary: deploymentModelRole(role, {
          settings,
          deployment: { provider: deps.env.defaultProvider, model: deps.env.defaultModel },
        }).primary,
      };
    }
    let deploymentPrimary = deploymentModelRole(role, {}).primary;
    if (
      role === "approval" &&
      deploymentPrimary &&
      !isAutoReviewCheckerConfigured({
        checker: { provider: deploymentPrimary.provider, model: deploymentPrimary.modelId },
      })
    ) {
      try {
        const ready = await hasReadyModelCredential(
          deps.prisma,
          deps.secrets,
          actor,
          deploymentPrimary.provider,
          deploymentPrimary.modelId,
        );
        if (!ready) deploymentPrimary = null;
      } catch (error) {
        if (!(error instanceof SecretStoreUnavailableError)) throw error;
        await bestEffort("read approval model default", Promise.reject(error));
        // Approval availability is advisory, so a temporary outage can omit the default.
        deploymentPrimary = null;
      }
    }
    return { deploymentPrimary };
  };
  /**
   * The main role also says whether its model reads images, as Mastra's registry says, so
   * settings offer a computer-use model when screen work needs one.
   */
  const withImageInput = async (
    _actor: Actor,
    role: ModelRole,
    view: ModelRoleView,
  ): Promise<ModelRoleView> => {
    const choice = role === "main" ? (view.primary ?? view.deploymentPrimary) : null;
    if (!choice) return view;
    return { ...view, seesImages: modelAcceptsImageInput(choice.provider, choice.modelId) };
  };
  const modelRoleCatalog = (role: ModelRole): ModelCatalogEntry[] =>
    chatCatalog(role).filter((entry) => modelSupportsRole(entry, role));
  /** Each choice must be served by a connection the member holds, the one runs use. */
  const validateRoleChoices = async (
    actor: Actor,
    role: ModelRole,
    choices: ModelRoleChoice[],
  ): Promise<void> => {
    if (choices.length === 0) return;
    const catalog = modelRoleCatalog(role);
    for (const choice of choices) {
      assertModelProviderAllowed(choice.provider);
      const entry = catalog.find(
        (entry) =>
          entry.provider === canonicalProviderId(choice.provider) && entry.id === choice.modelId,
      );
      // A row pinned to a connection runs only there, never on the deployment's.
      const resolution = { credentialId: choice.credentialId };
      const credential = await findConnectedModelCredential(
        deps.prisma,
        deps.secrets,
        actor,
        choice.provider,
        choice.modelId,
        resolution,
      );
      // Every choice runs on one of the member's own connections.
      if (!credential)
        throw new ORPCError("BAD_REQUEST", { message: "Connect that model provider first" });
      if (role === "computer" && !modelAcceptsImageInput(choice.provider, choice.modelId))
        throw new ORPCError("BAD_REQUEST", { message: "Choose a model that can see images" });
      if (choice.thinkingLevel) {
        const { allowed } = prepareAllowedThinkingLevels(choice.provider, choice.modelId);
        if (allowed && !allowed.includes(choice.thinkingLevel))
          throw new ORPCError("BAD_REQUEST", {
            message: `Thinking level must be one of: ${allowed.join(", ")}`,
          });
      }
      if (entry) continue;
      const error = await validateConnectedModelChoice(
        deps.prisma,
        deps.secrets,
        actor,
        choice.provider,
        choice.modelId,
        resolution,
      );
      throw new ORPCError("BAD_REQUEST", {
        message: error ?? "That model is not available for this connection",
      });
    }
  };
  const groupRepos = createGroupRepos(deps.prisma);
  const taughtSkills = createTaughtSkillsService({
    prisma: deps.prisma,
    events: deps.events,
    jobs: deps.jobs,
    sandbox: deps.sandbox,
    home: deps.home,
    dataDir: deps.dataDir,
  });
  const agentSkills = createAgentSkillsService(deps.prisma, deps.events);

  const signedIn = os.middleware(async ({ context, next, path }) => {
    const actor = context.actor;
    if (!actor) throw new ORPCError("UNAUTHORIZED");
    // Listing their Spaces stays open, so a member can switch out of a paused one.
    if (path.join(".") !== "spaces.list") await assertSpaceNotPaused(deps.prisma, actor.spaceId);
    return asTenant(actor, () => next({ context: { ...context, actor } }));
  });

  const authed = os.use(signedIn).use(async ({ context, next, path }, input) => {
    const result = await next();
    const event = procedureSecurityEvent(path, input, context.actor, result.output);
    if (event) await recordSecurityEvent(event);
    const rosterChange = rosterChangeFor(path, context.actor, input, result.output);
    if (rosterChange) void deps.events?.publishRosterChange?.(rosterChange);
    for (const kind of spaceChangesFor(path))
      void deps.events?.publishSpaceChange?.(context.actor.spaceId, kind);
    return result;
  });

  const callsEnabled = authed.use(async ({ next }) => {
    if (!deps.env?.phoneCallsEnabled) throw new ORPCError("NOT_FOUND");
    return next();
  });

  const boardEnabled = authed.use(async ({ context, next }) => {
    if (deps.env?.deploymentLabs?.includes("board")) return next();
    const user = await deps.prisma.user.findUnique({
      where: { id: context.actor.userId },
      select: { labs: true },
    });
    if (!hasLab(user?.labs, "board")) throw new ORPCError("NOT_FOUND");
    return next();
  });
  const ticketDeps = {
    prisma: deps.prisma,
    onTicketChange: deps.ticketChanges,
  };

  return {
    deps,
    os,
    repos,
    onboardingDeps,
    mcpOAuth,
    mcpOAuthDefaults,
    mcpAwaitsOAuth,
    probeMcpServer,
    beginMcpProbe,
    removeMcpServerInTransaction,
    prepareMcpServer,
    insertMcpServer,
    announceMcpServer,
    announceRoutine,
    connectModelCredential,
    favicons,
    botModelValidation,
    removeBot,
    agentImportServices,
    chatCatalog,
    deploymentDefault,
    withImageInput,
    modelRoleCatalog,
    validateRoleChoices,
    groupRepos,
    taughtSkills,
    agentSkills,
    authed,
    callsEnabled,
    boardEnabled,
    ticketDeps,
  };
}

export type RouterContext = ReturnType<typeof createRouterContext>;
