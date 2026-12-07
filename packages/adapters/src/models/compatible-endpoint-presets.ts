import type { CompatibleEndpointPreset } from "@rakazo/contracts";
import { matchCompatibleEndpointPreset } from "@rakazo/contracts";

/** Hosted compatible services the catalog offers by name. Each one needs a key. */
export const COMPATIBLE_ENDPOINT_PRESETS: CompatibleEndpointPreset[] = [
  { id: "ollama-cloud", name: "Ollama Cloud", baseUrl: "https://ollama.com/v1" },
  {
    id: "concentrate",
    name: "Concentrate AI",
    baseUrl: "https://api.concentrate.ai/v1",
    publicModels: true,
    apiProtocol: "responses",
  },
  { id: "deepinfra", name: "DeepInfra", baseUrl: "https://api.deepinfra.com/v1/openai" },
];

/** The presets a deployment allowlist still offers: a preset needs the id the list names. */
export function compatibleEndpointPresetsFor(
  allowlist: ReadonlySet<string> | null,
): CompatibleEndpointPreset[] {
  if (allowlist === null) return COMPATIBLE_ENDPOINT_PRESETS;
  return COMPATIBLE_ENDPOINT_PRESETS.filter(
    (preset) => preset.id !== undefined && allowlist.has(preset.id),
  );
}

export function compatibleEndpointPreset(baseUrl: string | undefined) {
  return matchCompatibleEndpointPreset(COMPATIBLE_ENDPOINT_PRESETS, baseUrl);
}
