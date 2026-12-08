import type { ProductAnalytics } from "@rakazo/adapter-kit";
import { MastraGatewayRegistry } from "@rakazo/adapters";
import type {
  Actor,
  AnalyticsErrorKind,
  AnalyticsModelConnectMethod,
  AnalyticsSurface,
} from "@rakazo/contracts";
import { canonicalProviderId, MODEL_KEY_REJECTED_ERROR } from "@rakazo/contracts";
import { normalizeRunError } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import type { RouterDeps } from "../router.js";
import { modelSetup } from "../routes/shared.js";

type ConnectMethod = Exclude<AnalyticsModelConnectMethod, "compatible">;

type ModelConnectOutcome =
  | { name: "model_connect_started"; appVersion?: string }
  | { name: "model_connected" }
  | { name: "model_connect_failed"; error: unknown };

/** Where a try began and which of the person's tries it is. */
type ModelConnectTry = { surface?: AnalyticsSurface; attempt?: number };

/** The app a try began in, as its client reports it. */
export type ModelConnectClient = { surface?: AnalyticsSurface; appVersion?: string };

type ModelConnectRecorder = (provider: string | undefined, outcome: ModelConnectOutcome) => void;

/** Whether the member has no model chat can run; undefined when that could not be read. */
async function needsFirstModel(deps: RouterDeps, actor: Actor): Promise<boolean | undefined> {
  // Measurement must never fail a connection.
  return (await bestEffort("model connect measurement", modelSetup(deps, actor)))?.needsModel;
}

function recorder(
  analytics: ProductAnalytics,
  userId: string,
  method: ConnectMethod,
  attempted: ModelConnectTry,
): ModelConnectRecorder {
  return (provider, outcome) => {
    const properties = { ...modelConnectProperties(provider, method), ...attempted };
    if (outcome.name === "model_connect_failed") {
      const errorKind = modelConnectErrorKind(outcome.error);
      analytics.capture(userId, { name: outcome.name, ...properties, errorKind });
    } else analytics.capture(userId, { ...outcome, ...properties });
  };
}

/**
 * Measures the "Connect a model" step: only while the user has no model chat can run, so
 * later settings edits stay out of the funnel. Begins a measured try: numbers it for the
 * person and records that it started.
 */
export async function startModelConnect(
  deps: RouterDeps,
  actor: Actor,
  method: ConnectMethod,
  provider: string | undefined,
  { surface, appVersion }: ModelConnectClient,
): Promise<{ record: ModelConnectRecorder }> {
  const analytics = deps.analytics;
  if (!analytics || !(await needsFirstModel(deps, actor))) return { record: () => {} };
  const counted = await bestEffort(
    "model connect try number",
    deps.prisma.user.update({
      where: { id: actor.userId },
      data: { modelConnectStarts: { increment: 1 } },
      select: { modelConnectStarts: true },
    }),
  );
  // A try that could not be numbered is left out whole, so none starts without an outcome.
  if (!counted) return { record: () => {} };
  const attempt = counted.modelConnectStarts;
  const tried = { ...(surface ? { surface } : {}), attempt };
  const record = recorder(analytics, actor.userId, method, tried);
  record(provider, { name: "model_connect_started", ...(appVersion ? { appVersion } : {}) });
  return { record };
}

/** Only provider ids Mastra's registry lists leave the server. */
export function modelConnectProperties(
  provider: string | undefined,
  method: ConnectMethod,
): { method: AnalyticsModelConnectMethod; provider?: string } {
  const canonical = provider && canonicalProviderId(provider);
  return canonical && MastraGatewayRegistry.getInstance().getProviderConfig(canonical)
    ? { method, provider: canonical }
    : { method };
}

export function modelConnectErrorKind(error: unknown): AnalyticsErrorKind {
  const message = error instanceof Error ? error.message : "";
  if (message === MODEL_KEY_REJECTED_ERROR) return "auth";
  return normalizeRunError(message).kind ?? "other";
}
