import type { ThinkingLevel } from "@rakazo/contracts";
import { DEFAULT_THINKING_LEVEL } from "@rakazo/contracts";

/** Every thinking level, lowest first. */
const THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** The part of a model its thinking levels depend on. */
export interface ThinkingModel {
  reasoning: boolean;
  /** The levels the catalog lists for the model; a model it does not list takes off to high. */
  thinkingLevels?: readonly ThinkingLevel[];
}

/** The levels a model takes; only off for one that does not reason. */
export function supportedThinkingLevels(model: ThinkingModel): ThinkingLevel[] {
  if (!model.reasoning) return ["off"];
  return model.thinkingLevels
    ? [...model.thinkingLevels]
    : THINKING_LEVELS.filter((level) => level !== "xhigh" && level !== "max");
}

/** The supported level nearest to the one asked for: the next one up, else the next one down. */
export function clampThinkingLevel(model: ThinkingModel, level: ThinkingLevel): ThinkingLevel {
  const available = supportedThinkingLevels(model);
  if (available.includes(level)) return level;
  const requested = THINKING_LEVELS.indexOf(level);
  return (
    THINKING_LEVELS.slice(requested).find((candidate) => available.includes(candidate)) ??
    THINKING_LEVELS.slice(0, requested).findLast((candidate) => available.includes(candidate)) ??
    available[0] ??
    "off"
  );
}

// Reasoning-capable models must not start at "off": for OpenRouter, that maps to reasoning.effort
// "none", which 400s on endpoints that mandate reasoning (e.g. google/gemini-3.7-flash). Keep a
// real level when model.reasoning is set; plain models stay off.
export function thinkingLevelFor(
  model: ThinkingModel,
  preferred?: ThinkingLevel | null,
): ThinkingLevel {
  if (!model.reasoning) return "off";
  return clampThinkingLevel(model, preferred || DEFAULT_THINKING_LEVEL);
}
