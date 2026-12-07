import type { AgentRunModel, AgentRunRequest } from "@rakazo/adapter-kit";
import { sameModelTarget } from "../../models/model-target.js";
import type {
  ComputerModeCheckpoint,
  ComputerModeSelection,
} from "../../runs/turn/turn-checkpoint.js";

/** Computer tools whose results include screenshots for the model. */
export const IMAGE_RETURNING_COMPUTER_TOOLS = new Set([
  "computer_observe",
  "computer_act",
  "open_path",
  "launch_app",
]);

/** A paused computer-mode turn cannot resume: its pinned model or account is gone. */
export const PINNED_COMPUTER_MODEL_UNAVAILABLE = "Pinned computer mode model is unavailable";

export const COMPUTER_MODE_TOOLS = new Set([
  "computer_observe",
  "computer_act",
  "browser_navigate",
  "browser_snapshot",
  "browser_act",
  "open_path",
  "launch_app",
  "request_takeover",
  "user_computer_observe",
  "user_computer_act",
]);

/** Why a model cannot drive computer mode, if it cannot. */
export function computerModelProblem(
  config: AgentRunModel,
  /** What the resolved model accepts; undefined when it did not resolve. */
  input: readonly string[] | undefined,
): string | undefined {
  // Explicit configuration only: never borrow the main role's or environment credentials.
  if (!config.oauth && !config.apiKey && config.provider !== "openai-compatible")
    return "Computer model requires an explicitly authenticated configuration";
  if (!input) return "Computer model is unavailable";
  if (!input.includes("image") || config.acceptsImages === false)
    return "Computer model must support image input";
  return undefined;
}

export function computerSelection(config: AgentRunModel): ComputerModeSelection {
  return {
    provider: config.provider,
    id: config.id,
    connectionId: config.connectionId,
    ...(config.fixedPersonalConnection && { fixedPersonalConnection: true }),
    auth: config.oauth ? "oauth" : "api-key",
    thinkingLevel: config.thinkingLevel,
  };
}

function validSelection(value: ComputerModeSelection): boolean {
  return Boolean(
    value &&
      typeof value.provider === "string" &&
      value.provider &&
      typeof value.id === "string" &&
      value.id &&
      (value.connectionId === undefined || typeof value.connectionId === "string") &&
      (value.fixedPersonalConnection === undefined ||
        (value.fixedPersonalConnection === true && value.connectionId)) &&
      (value.auth === "oauth" || value.auth === "api-key") &&
      (value.thinkingLevel == null ||
        ["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(value.thinkingLevel)),
  );
}

/** Resolve pinned identities through the caller's authenticated resolver, never saved credentials. */
export async function restoreComputerModels(
  request: Pick<AgentRunRequest, "resolveFallbackModel" | "resolveModel">,
  state: ComputerModeCheckpoint,
) {
  if (
    state.version !== 1 ||
    !["main", "computer"].includes(state.mode) ||
    !validSelection(state.main) ||
    !validSelection(state.computer)
  )
    throw new Error("Unsupported computer mode checkpoint");
  const resolve = async (selection: ComputerModeSelection) => {
    const config = request.resolveFallbackModel
      ? await request.resolveFallbackModel(selection.provider, selection.id, selection.connectionId)
      : !selection.connectionId && request.resolveModel
        ? await request.resolveModel(selection.provider, selection.id)
        : undefined;
    if (
      !config ||
      !sameModelTarget(config, selection) ||
      computerSelection(config).auth !== selection.auth
    )
      throw new Error(PINNED_COMPUTER_MODEL_UNAVAILABLE);
    return {
      ...config,
      fixedPersonalConnection: selection.fixedPersonalConnection,
      thinkingLevel: selection.thinkingLevel,
    };
  };
  return { main: await resolve(state.main), computer: await resolve(state.computer) };
}
