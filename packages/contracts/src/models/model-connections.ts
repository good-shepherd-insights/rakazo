import * as z from "zod";
import { Id, ThinkingLevelSchema } from "../ids.js";
import { SettingsScopeSchema } from "../settings-scope.js";

/** The context window every run uses; nothing about a connection or model changes it. */
export const DEFAULT_MODEL_CONTEXT_WINDOW = 262_144;

/**
 * JS null/undefined stringifies to the literals "null" / "undefined". Those
 * are not catalog ids; treat them (and blank values) as unset.
 */
export function usableModelId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "null" || trimmed === "undefined") return null;
  return trimmed;
}

export const ModelCredentialSchema = z.object({
  preserveModelOrder: z.boolean().optional(),
  /** Computed space preference order; credentials themselves remain newest first. */
  preferenceRank: z.number().int().nonnegative().optional(),
  id: Id,
  provider: z.string(),
  label: z.string(),
  hasKey: z.boolean(),
  isDefault: z.boolean(),
  modelId: z.string().optional(),
  /** Stored secret kind. Absent when the secret could not be read. */
  authKind: z.enum(["api_key"]).optional(),
  /** The provider was retired; the owner has to connect again. Model choices are kept. */
  reconnectRequired: z.boolean().optional(),
});
export type ModelCredential = z.infer<typeof ModelCredentialSchema>;

export const MAX_MODEL_BACKUPS = 10;
export const ModelBackupChoiceSchema = z.object({
  provider: z.string().trim().min(1).max(128),
  modelId: z.string().trim().min(1).max(512),
});
export type ModelBackupChoice = z.infer<typeof ModelBackupChoiceSchema>;
/** At most MAX_MODEL_BACKUPS choices, each model once. */
export function modelChoiceListSchema<T extends z.ZodType<ModelBackupChoice>>(choice: T) {
  return z
    .array(choice)
    .max(MAX_MODEL_BACKUPS)
    .superRefine((choices, ctx) => {
      const seen = new Set<string>();
      for (const [index, choice] of choices.entries()) {
        // The same model may run on two connections, so a pinned connection is part of it.
        const credentialId = (choice as { credentialId?: string | null }).credentialId ?? null;
        const key = JSON.stringify([choice.provider, choice.modelId, credentialId]);
        if (seen.has(key)) {
          ctx.addIssue({
            code: "custom",
            message: "Backup models must be unique",
            path: [index],
          });
        }
        seen.add(key);
      }
    });
}
/** An existing connection's id, null for a new one, or omitted for the provider's newest. */
const ModelConnectionTargetSchema = Id.nullable().optional();

/** Maximum number of affected bots and routines shown in a disconnect confirmation. */
export const MAX_MODEL_DISCONNECT_NAMES = 3;
/** What disconnecting one connection takes with it. */
export const ModelDisconnectPreviewSchema = z.object({
  /** It runs the main model, in the account's models or a Space's own. */
  mainModel: z.boolean(),
  /** It serves another choice: a backup, or another purpose's model. */
  otherChoice: z.boolean(),
  /** Names of the member's bots and active routines pinned to the provider, only on its last connection. */
  usedBy: z.array(z.string()).max(MAX_MODEL_DISCONNECT_NAMES),
  /** Total number of those provider pins, whether or not the preview can name them. */
  usedByTotal: z.number().int().nonnegative(),
});
export type ModelDisconnectPreview = z.infer<typeof ModelDisconnectPreviewSchema>;

export const MAX_MODEL_CONNECTION_LABEL = 80;
export const ModelConnectionLabelSchema = z.string().trim().min(1).max(MAX_MODEL_CONNECTION_LABEL);

export const ModelConnectInputSchema = z
  .object({
    provider: z.string(),
    apiKey: z.string().optional(),
    label: z.string().optional(),
    /**
     * The connection this save updates; null adds another connection for the provider.
     * Older apps omit it and update the provider's newest connection.
     */
    credentialId: ModelConnectionTargetSchema,
    modelId: z.string().optional(),
    /** False keeps the current main model; omitted means true. */
    makeDefault: z.boolean().optional(),
    /** Where makeDefault sets the main model; omitted means whichever applies in the Space. */
    scope: SettingsScopeSchema.optional(),
  })
  .superRefine((value, ctx) => {
    const apiKey = value.apiKey?.trim() ?? "";
    if (apiKey.length > 0 && apiKey.length < 8) {
      ctx.addIssue({
        code: "custom",
        message: "API key must contain at least 8 characters",
        path: ["apiKey"],
      });
    }
    // An existing connection keeps its key when a save sends none.
    if (!apiKey && !value.credentialId) {
      ctx.addIssue({
        code: "custom",
        message: "API key must contain at least 8 characters",
        path: ["apiKey"],
      });
    }
  });
export type ModelConnectInput = z.infer<typeof ModelConnectInputSchema>;

export const ORGANIZATION_MODEL_API_KEY_MIN_LENGTH = 8;

export const OrganizationModelConnectInputSchema = ModelConnectInputSchema.safeExtend({
  apiKey: z.string().trim().min(ORGANIZATION_MODEL_API_KEY_MIN_LENGTH),
  modelId: z.string().trim().min(1).max(512),
  label: ModelConnectionLabelSchema,
  credentialId: z.never().optional(),
});

export type OrganizationModelConnectInput = z.input<typeof OrganizationModelConnectInputSchema>;

export const ModelCatalogEntrySchema = z.object({
  /** Omitted by older servers and ordinary chat connections. */
  protocol: z.enum(["chat", "decisions"]).optional(),
  /** Preselected for a new connection when there is no saved model choice. */
  recommended: z.boolean().optional(),
  /** The provider's connections that can run it, when not all of them can. */
  credentialIds: z.array(z.string()).optional(),
  /** Available through the deployment without a personal credential. */
  managed: z.boolean().optional(),
  provider: z.string(),
  providerName: z.string().optional(),
  id: z.string(),
  label: z.string(),
  reasoning: z.boolean().optional(),
  thinkingLevels: z.array(ThinkingLevelSchema).optional(),
  /** The model reads images, as Mastra's registry says. */
  images: z.boolean().optional(),
  /** Catalog stand-in so a provider appears before the user enters a real model id. */
  placeholder: z.boolean().optional(),
});
export type ModelCatalogEntry = z.infer<typeof ModelCatalogEntrySchema>;
