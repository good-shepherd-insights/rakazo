import { oc } from "@orpc/contract";
import * as z from "zod";
import { AnalyticsAppVersion, AnalyticsSurface } from "../account/analytics.js";
import { Id, ThinkingLevelSchema } from "../ids.js";
import { SettingsScopeSchema, settingsScopeInput } from "../settings-scope.js";
import { DeploymentModelSettingsSchema, DeploymentModelUpdateSchema } from "./deployment-model.js";
import {
  MediaModelChoiceSchema,
  MediaModelRoleSchema,
  MediaModelsViewSchema,
} from "./media-models.js";
import {
  ModelCatalogEntrySchema,
  ModelConnectInputSchema,
  ModelConnectionLabelSchema,
  ModelCredentialSchema,
  ModelDisconnectPreviewSchema,
  modelChoiceListSchema,
  OrganizationModelConnectInputSchema,
} from "./model-connections.js";
import {
  ModelRoleChoiceSchema,
  ModelRoleSchema,
  ModelRoleUpdateSchema,
  ModelRoleViewSchema,
  ReplaceModelFallbackSchema,
} from "./model-roles.js";
import {
  VoiceCatalogEntrySchema,
  VoiceCredentialSchema,
  VoiceInfoSchema,
  VoiceModelInfoSchema,
  VoiceStatusSchema,
} from "./voice.js";

const OrganizationModelConnectionSchema = z.object({
  id: Id,
  provider: z.string(),
  modelId: z.string(),
  label: z.string(),
});

export const modelsRpc = {
  models: {
    organizationConnections: {
      available: oc.output(
        z.object({
          connections: z.array(OrganizationModelConnectionSchema),
          selectedId: Id.nullable(),
          canManage: z.boolean(),
        }),
      ),
      select: oc
        .input(z.object({ id: Id.nullable(), expectedId: Id.optional() }))
        .output(z.object({ ok: z.literal(true) })),
      list: oc.input(z.object({})).output(z.array(OrganizationModelConnectionSchema)),
      create: oc
        .input(OrganizationModelConnectInputSchema)
        .output(OrganizationModelConnectionSchema),
      remove: oc.input(z.object({ id: Id })).output(z.object({ ok: z.literal(true) })),
    },
    forRole: oc
      .input(z.object({ role: ModelRoleSchema, expectedUserId: Id.optional() }))
      .output(z.array(ModelCatalogEntrySchema)),
    role: oc
      .input(
        z.object({
          role: ModelRoleSchema,
          expectedUserId: Id.optional(),
          scope: SettingsScopeSchema.optional(),
        }),
      )
      .output(ModelRoleViewSchema),
    setRole: oc
      .input(
        ModelRoleUpdateSchema.extend({
          role: ModelRoleSchema,
          expectedUserId: Id.optional(),
          scope: SettingsScopeSchema.optional(),
          requireActiveOverride: z.literal(true).optional(),
        }),
      )
      .output(ModelRoleViewSchema),
    replaceFallback: oc
      .input(
        ReplaceModelFallbackSchema.extend({
          role: ModelRoleSchema,
          expectedUserId: Id.optional(),
          scope: SettingsScopeSchema.optional(),
          requireActiveOverride: z.literal(true).optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    media: oc
      .input(z.object({ expectedUserId: Id.optional(), scope: SettingsScopeSchema.optional() }))
      .output(MediaModelsViewSchema),
    setMedia: oc
      .input(
        MediaModelChoiceSchema.extend({
          role: MediaModelRoleSchema,
          expectedUserId: Id.optional(),
          scope: SettingsScopeSchema.optional(),
          requireActiveOverride: z.literal(true).optional(),
        }),
      )
      .output(MediaModelsViewSchema),
    list: oc.output(z.array(ModelCatalogEntrySchema)),
    credentials: oc.output(z.array(ModelCredentialSchema)),
    backups: oc.output(z.array(ModelRoleChoiceSchema)),
    setBackups: oc
      .input(modelChoiceListSchema(ModelRoleChoiceSchema))
      .output(z.object({ ok: z.literal(true) })),
    connect: oc
      .input(
        ModelConnectInputSchema.and(
          z.object({
            surface: AnalyticsSurface.optional(),
            appVersion: AnalyticsAppVersion.optional(),
          }),
        ),
      )
      .output(ModelCredentialSchema),
    setDefault: oc
      .input(
        z.object({
          provider: z.string(),
          modelId: z.string(),
          thinkingLevel: ThinkingLevelSchema.nullable().optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    rename: oc
      .input(z.object({ credentialId: Id, label: ModelConnectionLabelSchema }))
      .output(z.object({ ok: z.literal(true) })),
    /** What disconnecting this connection takes with it, for the question that asks first. */
    disconnectPreview: oc
      .input(z.object({ provider: z.string().trim().min(1), credentialId: Id }))
      .output(ModelDisconnectPreviewSchema),
    /** Removes one connection, or every connection of the provider when older apps omit it. */
    disconnect: oc
      .input(z.object({ provider: z.string().trim().min(1), credentialId: Id.optional() }))
      .output(z.object({ ok: z.literal(true) })),
    /** Admin choice of the model members without their own run on, over the environment's. */
    deployment: {
      get: oc.output(DeploymentModelSettingsSchema),
      update: oc.input(DeploymentModelUpdateSchema).output(DeploymentModelSettingsSchema),
    },
  },
  voice: {
    catalog: oc.output(z.array(VoiceCatalogEntrySchema)),
    status: oc.input(settingsScopeInput.optional()).output(VoiceStatusSchema),
    credentials: oc.input(settingsScopeInput.optional()).output(z.array(VoiceCredentialSchema)),
    connect: oc
      .input(
        z.object({
          provider: z.string(),
          /**
           * Optional for providers without keys, and for a provider
           * the account's model connection authenticates (the catalog's `modelConnection`).
           */
          apiKey: z.string().max(4096).default(""),
          /** With no key, the account's model connection voice uses; omitted uses the preferred one. */
          modelCredentialId: z.string().min(1).max(64).optional(),
          voiceId: z.string().max(120).optional(),
          speechModel: z.string().max(64).optional(),
          /** Where the connection becomes the default voice. */
          scope: SettingsScopeSchema.optional(),
        }),
      )
      .output(VoiceCredentialSchema),
    disconnect: oc
      .input(z.object({ provider: z.string().min(1) }))
      .output(z.object({ ok: z.literal(true) })),
    setVoice: oc
      .input(
        settingsScopeInput.extend({
          voiceId: z.string().min(1).max(120),
          provider: z.string().optional(),
        }),
      )
      .output(VoiceStatusSchema),
    setSpeechModel: oc
      .input(
        settingsScopeInput.extend({
          provider: z.string().min(1),
          speechModel: z.string().max(64),
        }),
      )
      .output(VoiceCredentialSchema),
    voices: oc
      .input(
        settingsScopeInput.extend({
          provider: z.string().optional(),
          /** BCP-47 tag or ISO 639-1 code; providers narrow it to what they support. */
          language: z.string().max(35).optional(),
        }),
      )
      .output(z.array(VoiceInfoSchema)),
    models: oc
      .input(settingsScopeInput.extend({ provider: z.string().min(1) }))
      .output(z.array(VoiceModelInfoSchema)),
    prepare: oc
      .input(
        z.object({
          text: z.string().max(20000),
          voiceId: z.string().max(120).optional(),
          botId: Id.optional(),
          scope: SettingsScopeSchema.optional(),
        }),
      )
      .output(z.object({ ready: z.boolean(), utterances: z.array(z.string()) })),
  },
};
