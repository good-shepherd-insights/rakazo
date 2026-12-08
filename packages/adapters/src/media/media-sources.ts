import type { MediaGenerationProvider, SecretStore } from "@rakazo/adapter-kit";
import type { MediaModelRole, ModelRoleSettings } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  appliedModelRole,
  JsonColumnMismatchError,
  newestModelCredentialOrder,
  readJsonColumn,
  reportJsonColumnOnce,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";
import {
  modelProviderAllowed,
  modelProviderAllowlist,
} from "../models/model-provider-allowlist.js";
import { loadStoredModelSecret } from "../models/model-selection.js";
import {
  OPENAI_IMAGE_MODELS,
  OpenAIMediaGenerationProvider,
} from "../providers/media/openai/openai-media.js";
import { OpenRouterMediaGenerationProvider } from "../providers/media/openrouter/openrouter-media.js";
import { openRouterMediaModels } from "../providers/media/openrouter/openrouter-media-models.js";
import type { MediaKind, MediaModelList } from "./media-models.js";

/**
 * What made a generation, saved on its job: the run owner's own model connection, which costs
 * them nothing on Rakazo's side, or the deployment's hosted provider, which metering charges.
 */
export const mediaSourceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("connection"),
    connectionId: z.string().min(1),
    model: z.string().min(1),
  }),
  z.object({ kind: z.literal("hosted") }),
]);
export type MediaSourceRecord = z.infer<typeof mediaSourceSchema>;

const HOSTED: MediaSourceRecord = { kind: "hosted" };

const mediaJobRequestSchema = z.object({ mediaSource: mediaSourceSchema });

/** Where a media job was made; undefined when its saved request is unreadable. */
export function readMediaJobSource(job: { id: string; request: unknown }) {
  try {
    return readJsonColumn(
      mediaJobRequestSchema,
      job.request,
      { table: "external_effects", column: "request", id: job.id },
      "reject",
    ).mediaSource;
  } catch (error) {
    if (!(error instanceof JsonColumnMismatchError)) throw error;
    reportJsonColumnOnce("Unreadable media job request", error.row);
    return undefined;
  }
}

export interface ResolvedMediaSource {
  record: MediaSourceRecord;
  provider: MediaGenerationProvider;
}

/** Where a run's media of one kind comes from, settled only when a tool first uses it. */
export type MediaSource = () => Promise<ResolvedMediaSource | undefined>;

export interface RunMediaSources {
  image?: MediaSource;
  video?: MediaSource;
}

export interface MediaSourceDeps {
  prisma: Pick<
    PrismaClient,
    | "userModelCredential"
    | "secret"
    | "spaceSettingOverride"
    | "userModelRoleChoice"
    | "spaceModelRoleChoice"
  >;
  secretStore: Pick<SecretStore, "load">;
  /** The deployment-wide provider, used when the owner has no connection that makes the media. */
  mediaGeneration?: MediaGenerationProvider;
}

/** What an API key connection to a provider can also generate, which bots then use instead of the hosted provider. */
interface ConnectionMedia {
  images?: MediaModelList;
  video?: MediaModelList;
  /** A model left out is the list's default. */
  create(connection: {
    apiKey: string;
    imageModel?: string;
    videoModel?: string;
  }): MediaGenerationProvider;
}

const openAIImages: MediaModelList = {
  defaultModel: OPENAI_IMAGE_MODELS[0]!,
  models: async () => OPENAI_IMAGE_MODELS.map(({ id, label }) => ({ id, label })),
};
const openRouterImages: MediaModelList = {
  defaultModel: { id: "openai/gpt-image-2", label: "OpenAI: GPT Image 2" },
  models: () => openRouterMediaModels("images"),
};
const openRouterVideo: MediaModelList = {
  defaultModel: { id: "google/veo-3.1-lite", label: "Google: Veo 3.1 Lite" },
  models: () => openRouterMediaModels("video"),
};

/** The model providers whose connections also make media, by provider id. */
const connectionMediaProviders: Record<string, ConnectionMedia> = {
  openai: {
    images: openAIImages,
    create: ({ apiKey, imageModel }) =>
      new OpenAIMediaGenerationProvider({
        apiKey,
        imageModel: imageModel ?? openAIImages.defaultModel.id,
      }),
  },
  openrouter: {
    images: openRouterImages,
    video: openRouterVideo,
    create: ({ apiKey, imageModel, videoModel }) =>
      new OpenRouterMediaGenerationProvider({
        apiKey,
        imageModel: imageModel ?? openRouterImages.defaultModel.id,
        videoModel: videoModel ?? openRouterVideo.defaultModel.id,
      }),
  },
};

export function connectionMedia(provider: string): ConnectionMedia | undefined {
  if (!modelProviderAllowed(modelProviderAllowlist(), provider)) return undefined;
  return Object.hasOwn(connectionMediaProviders, provider)
    ? connectionMediaProviders[provider]
    : undefined;
}

export const ROLE_KIND = { image: "images", video: "video" } as const satisfies Record<
  MediaModelRole,
  MediaKind
>;

/** The owner's connections whose provider makes some media, newest first. */
export async function mediaConnections(
  prisma: Pick<PrismaClient, "userModelCredential">,
  userId: string,
) {
  const connections = await prisma.userModelCredential.findMany({
    where: {
      userId,
      provider: { in: Object.keys(connectionMediaProviders).filter(connectionMedia) },
    },
    orderBy: newestModelCredentialOrder,
    select: { id: true, provider: true, label: true },
  });
  return connections.flatMap((connection) => {
    const media = connectionMedia(connection.provider);
    return media ? [{ ...connection, media }] : [];
  });
}
export type MediaConnection = Awaited<ReturnType<typeof mediaConnections>>[number];

/**
 * The connection and model a kind of media runs on: the member's choice while its connection
 * remains and makes that media, otherwise the newest connection that does, with its default.
 */
export function mediaChoice(
  role: MediaModelRole,
  connections: MediaConnection[],
  chosen: { credentialId?: string; modelId: string } | null,
): { connection: MediaConnection; model: string } | undefined {
  const kind = ROLE_KIND[role];
  const pinned = connections.find((item) => item.id === chosen?.credentialId);
  if (chosen && pinned?.media[kind]) return { connection: pinned, model: chosen.modelId };
  const newest = connections.find((item) => item.media[kind]);
  return newest && { connection: newest, model: newest.media[kind]!.defaultModel.id };
}

/** Builds the connection's media provider from its stored key; undefined once it is gone. */
async function connectionProvider(
  deps: MediaSourceDeps,
  userId: string,
  connectionId: string,
  models: { imageModel?: string; videoModel?: string },
): Promise<MediaGenerationProvider | undefined> {
  const connection = await deps.prisma.userModelCredential.findFirst({
    where: { id: connectionId, userId },
    select: { provider: true, secretId: true },
  });
  const media = connection && connectionMedia(connection.provider);
  if (!media) return undefined;
  const secret = await loadStoredModelSecret(
    deps.prisma,
    deps.secretStore,
    userId,
    connection.secretId,
  );
  if (secret.status === "missing") return undefined;
  if (secret.status === "unreadable") {
    getLogger().warn("media.connection_secret_unreadable", { "media.connection_id": connectionId });
    return undefined;
  }
  return media.create({ apiKey: secret.plaintext, ...models });
}

/** The provider that made, or will keep checking, a video job saved with this source. */
export function mediaVideoProviderForSource(
  deps: MediaSourceDeps,
  userId: string,
  source: MediaSourceRecord,
): Promise<MediaGenerationProvider | undefined> {
  return source.kind === "hosted"
    ? Promise.resolve(deps.mediaGeneration)
    : connectionProvider(deps, userId, source.connectionId, { videoModel: source.model });
}

/**
 * Where a run's images and videos come from: the model the owner chose for each, else the
 * newest connection that makes it, else the deployment's provider.
 */
export async function resolveRunMediaSources(
  deps: MediaSourceDeps,
  scope: { userId: string; spaceId: string },
): Promise<RunMediaSources> {
  const connections = await mediaConnections(deps.prisma, scope.userId);
  // A choice can only name a connection, so without one there is nothing to read.
  const [image, video] = connections.length
    ? await Promise.all([
        appliedModelRole(deps.prisma, scope, "image"),
        appliedModelRole(deps.prisma, scope, "video"),
      ])
    : [null, null];
  const hosted = deps.mediaGeneration;
  const source = (
    role: MediaModelRole,
    chosen: ModelRoleSettings | null,
  ): MediaSource | undefined => {
    const kind = ROLE_KIND[role];
    const fallback = hosted?.capabilities[kind] ? { record: HOSTED, provider: hosted } : undefined;
    const choice = mediaChoice(role, connections, chosen?.primary ?? null);
    if (!choice) return fallback && (() => Promise.resolve(fallback));
    const { connection, model } = choice;
    let own: Promise<MediaGenerationProvider | undefined> | undefined;
    return async () => {
      // A failed key lookup is not kept, so a later call in the same turn tries it again.
      own ??= connectionProvider(
        deps,
        scope.userId,
        connection.id,
        role === "image" ? { imageModel: model } : { videoModel: model },
      ).catch((error: unknown) => {
        own = undefined;
        throw error;
      });
      const provider = await own;
      // A connection removed or left unreadable since leaves the media to the deployment.
      return provider
        ? { record: { kind: "connection", connectionId: connection.id, model }, provider }
        : fallback;
    };
  };
  return { image: source("image", image), video: source("video", video) };
}

/** Whether this member's bots can make images, as a run would resolve them. */
export async function imageGenerationAvailable(
  deps: MediaSourceDeps,
  scope: { userId: string; spaceId: string },
): Promise<boolean> {
  const image = (await resolveRunMediaSources(deps, scope)).image;
  return Boolean(await image?.());
}
