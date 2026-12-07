import { implement, ORPCError } from "@orpc/server";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import {
  adminDeploymentModel,
  assertModelProviderAllowed,
  availableForAuth,
  CHATGPT_OAUTH_PROVIDER,
  connectedModelSeesImages,
  connectionServesModel,
  createFaviconResolver,
  decisionModelCatalog,
  deploymentModelRole,
  findConnectedModelCredential,
  hasReadyModelCredential,
  isAutoReviewCheckerConfigured,
  listModelCatalog,
  McpOAuthBroker,
  McpOAuthDefaultClientSettings,
  modelCredentialAuthKindsForSpace,
  modelProviderAllowed,
  modelProviderAllowlist,
  offeredListing,
  scriptedCatalogEntry,
  validateConnectedModelChoice,
  withCodexAccountModels,
  withLiveModelSettings,
} from "@rakazo/adapters";
import type {
  Actor,
  ModelCatalogEntry,
  ModelRole,
  ModelRoleChoice,
  ModelRoleView,
} from "@rakazo/contracts";
import {
  appContract,
  canonicalProviderId,
  hasLab,
  modelSupportsRole,
  OPENAI_COMPATIBLE_PROVIDER_ID,
} from "@rakazo/contracts";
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
import { createModelConnector, prepareAllowedThinkingLevels } from "../models/model-credentials.js";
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
  const chatCatalog = async (actor: Actor, role: ModelRole = "main") => {
    const catalog = await catalogForSpace(actor, role);
    return deps.env.agentRuntime === "scripted" ? [...catalog, scriptedCatalogEntry] : catalog;
  };
  const catalogForSpace = async (actor: Actor, role: ModelRole = "main") => {
    const auth = await modelCredentialAuthKindsForSpace(deps.prisma, deps.secrets, actor);
    // A ChatGPT sign-in lists what its own account can call, Spark included.
    const listed = await withCodexAccountModels(
      { prisma: deps.prisma, secretStore: deps.secrets },
      actor.userId,
      auth,
      availableForAuth(listModelCatalog(), auth),
    );
    return offeredListing([
      ...withLiveModelSettings(auth, listed),
      ...(role === "approval"
        ? decisionModelCatalog().filter((entry) =>
            modelProviderAllowed(modelProviderAllowlist(), entry.provider),
          )
        : []),
    ]);
  };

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
          { allowPrivateEndpoint: deps.env.mcpAllowPrivateEndpoint },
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
   * The main role also says whether its model reads images where runs use it, so settings
   * offer a computer-use model when screen work needs one. Left out when it cannot be told.
   */
  const withImageInput = async (
    actor: Actor,
    role: ModelRole,
    view: ModelRoleView,
  ): Promise<ModelRoleView> => {
    const choice = role === "main" ? (view.primary ?? view.deploymentPrimary) : null;
    if (!choice) return view;
    try {
      const [credential, catalog] = await Promise.all([
        // The deployment's model runs on the deployment's key, never a member's connection.
        view.primary
          ? findConnectedModelCredential(
              deps.prisma,
              deps.secrets,
              actor,
              choice.provider,
              choice.modelId,
              { credentialId: choice.credentialId },
            )
          : null,
        // Only an account-listed model needs the live catalog; the rest are known offline.
        canonicalProviderId(choice.provider) === CHATGPT_OAUTH_PROVIDER ? chatCatalog(actor) : [],
      ]);
      const entry = catalog.find(
        (entry) =>
          entry.provider === canonicalProviderId(choice.provider) && entry.id === choice.modelId,
      );
      const seesImages = await connectedModelSeesImages(
        { prisma: deps.prisma, secretStore: deps.secrets },
        actor.userId,
        choice.provider,
        choice.modelId,
        credential,
        entry?.images,
      );
      return { ...view, seesImages };
    } catch {
      return view;
    }
  };
  const modelRoleCatalog = async (actor: Actor, role: ModelRole): Promise<ModelCatalogEntry[]> => {
    const catalog = await chatCatalog(actor, role);
    return withServingConnections(
      actor,
      catalog.filter((entry) => modelSupportsRole(entry, role)),
    );
  };
  /**
   * The space's catalog merges what any of a provider's connections can run. Where two
   * accounts differ (one ChatGPT plan lists a model the other does not), each entry names
   * the connections that can run it.
   */
  const withServingConnections = async (
    actor: Actor,
    catalog: ModelCatalogEntry[],
  ): Promise<ModelCatalogEntry[]> => {
    const connections = await deps.prisma.userModelCredential.findMany({
      where: { userId: actor.userId },
      select: { id: true, provider: true, secretId: true },
    });
    // Every entry checks the same connections, so their rows are read once for the whole list.
    const requestServingDeps = { ...servingDeps, reads: new Map() };
    const byProvider = new Map<string, typeof connections>();
    for (const connection of connections) {
      const provider = canonicalProviderId(connection.provider);
      byProvider.set(provider, [...(byProvider.get(provider) ?? []), connection]);
    }
    return Promise.all(
      catalog.map(async (entry) => {
        const owners = byProvider.get(canonicalProviderId(entry.provider)) ?? [];
        // Decision protocols share provider-level access.
        if (owners.length < 2 || entry.placeholder || entry.protocol === "decisions") return entry;
        const serving: string[] = [];
        for (const owner of owners)
          if (
            await connectionServesModel(
              requestServingDeps,
              actor.userId,
              owner,
              entry.provider,
              entry.id,
            )
          )
            serving.push(owner.id);
        return serving.length === owners.length ? entry : { ...entry, credentialIds: serving };
      }),
    );
  };
  const servingDeps = { prisma: deps.prisma, secretStore: deps.secrets };
  /** Each choice must be served by a connection the member holds, the one runs use. */
  const validateRoleChoices = async (
    actor: Actor,
    role: ModelRole,
    choices: ModelRoleChoice[],
  ): Promise<void> => {
    if (choices.length === 0) return;
    const catalog = await modelRoleCatalog(actor, role);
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
      // Another account of the provider listing the model does not make it run on this one;
      // the catalog names the connections that can, as the picker shows.
      if (
        credential &&
        choice.credentialId &&
        entry?.credentialIds &&
        !entry.credentialIds.includes(choice.credentialId)
      )
        throw new ORPCError("BAD_REQUEST", {
          message: "That model is not available for this connection",
        });
      if (
        role === "computer" &&
        !(await connectedModelSeesImages(
          { prisma: deps.prisma, secretStore: deps.secrets },
          actor.userId,
          choice.provider,
          choice.modelId,
          credential,
          entry?.images,
        ))
      )
        throw new ORPCError("BAD_REQUEST", { message: "Choose a model that can see images" });
      if (choice.thinkingLevel) {
        const { allowed } = await prepareAllowedThinkingLevels(
          deps,
          actor,
          choice.provider,
          choice.modelId,
          resolution,
        );
        if (allowed && !allowed.includes(choice.thinkingLevel))
          throw new ORPCError("BAD_REQUEST", {
            message: `Thinking level must be one of: ${allowed.join(", ")}`,
          });
      }
      if (entry && !entry.placeholder && choice.provider !== OPENAI_COMPATIBLE_PROVIDER_ID)
        continue;
      const error = await validateConnectedModelChoice(
        deps.prisma,
        deps.secrets,
        actor,
        choice.provider,
        choice.modelId,
        resolution,
      );
      if (error || choice.provider !== OPENAI_COMPATIBLE_PROVIDER_ID)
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
    withServingConnections,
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
