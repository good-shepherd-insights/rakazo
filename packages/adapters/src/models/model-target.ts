import type { AgentRunRequest } from "@rakazo/adapter-kit";

type ModelTarget = Pick<AgentRunRequest["model"], "provider" | "id" | "connectionId">;

/** A model on one connection: the same model on another account is another backup. */
export function modelTargetKey(target: ModelTarget): string {
  return JSON.stringify([target.provider, target.id, target.connectionId ?? null]);
}

export function sameModelTarget(left: ModelTarget, right: ModelTarget): boolean {
  return modelTargetKey(left) === modelTargetKey(right);
}
