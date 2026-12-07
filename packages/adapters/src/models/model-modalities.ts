/**
 * Operator-declared input modalities for `local` and `openai-compatible`
 * endpoints. They default to text-only because guessing "image" would send
 * computer-tool screenshots into a model that cannot see; operators fronting
 * a vision model through a gateway declare it here.
 */

/** Comma-separated model ids the operator declares vision-capable. */
export function declaredVisionModelIds(envName: string): ReadonlySet<string> {
  return new Set(
    (process.env[envName] ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id.length > 0),
  );
}

export function inputModalities(acceptsImages: boolean): ("text" | "image")[] {
  return acceptsImages ? ["text", "image"] : ["text"];
}

/** Model ids an OpenAI-compatible endpoint serves with vision, declared by the operator. */
export const OPENAI_COMPATIBLE_VISION_MODELS_ENV = "RAKAZO_OPENAI_COMPATIBLE_VISION_MODELS";

export function openAiCompatibleVisionModelIds(): ReadonlySet<string> {
  return declaredVisionModelIds(OPENAI_COMPATIBLE_VISION_MODELS_ENV);
}
