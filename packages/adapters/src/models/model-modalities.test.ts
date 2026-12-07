import { OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMPATIBLE_PLACEHOLDER_ID, listModelCatalog } from "./catalog/catalog-listing.js";
import { LOCAL_VISION_MODELS_ENV, localModelCard } from "./local-provider.js";
import { declaredVisionModelIds, OPENAI_COMPATIBLE_VISION_MODELS_ENV } from "./model-modalities.js";
import { compatibleModelCard } from "./model-resolver.js";
import type * as ModelVision from "./model-vision.js";
import { filterImageReturningComputerTools, modelAcceptsImageInput } from "./model-vision.js";

const DECLARED = "custom, gpt4o-vision ,another-vision,gpt4o-vision";

/** The connected compatible model the runtime builds for a server at this address. */
function compatibleCard(modelId: string, acceptsImages?: boolean) {
  return compatibleModelCard(
    {
      provider: OPENAI_COMPATIBLE_PROVIDER_ID,
      id: modelId,
      baseUrl: "http://127.0.0.1:4000/v1",
      ...(acceptsImages === undefined ? {} : { acceptsImages }),
    },
    modelId,
  );
}

/** The compatible provider's catalog entries as the picker lists them. */
function compatibleListing() {
  return listModelCatalog().filter((entry) => entry.provider === OPENAI_COMPATIBLE_PROVIDER_ID);
}

type Gate = Pick<
  typeof ModelVision,
  "modelAcceptsImageInput" | "filterImageReturningComputerTools"
>;

/** The vision gate as the host's declared vision ids leave it; it reads them on every check. */
function visionGate(declared: string | undefined): Gate {
  return {
    modelAcceptsImageInput: (...args) => {
      vi.stubEnv(OPENAI_COMPATIBLE_VISION_MODELS_ENV, declared);
      return modelAcceptsImageInput(...args);
    },
    filterImageReturningComputerTools,
  };
}

const undeclared = visionGate(undefined);
const declared = visionGate(DECLARED);

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("operator-declared vision modalities", () => {
  it("defaults openai-compatible models to text-only", () => {
    expect(undeclared.modelAcceptsImageInput(OPENAI_COMPATIBLE_PROVIDER_ID, "gpt4o-vision")).toBe(
      false,
    );
  });

  it("allows a connected model to declare image input without an environment variable", () => {
    expect(
      undeclared.modelAcceptsImageInput(OPENAI_COMPATIBLE_PROVIDER_ID, "arbitrary-model", true),
    ).toBe(true);
  });

  it("lets the vision gate see declared models and leaves undeclared ones text-only", () => {
    expect(declared.modelAcceptsImageInput(OPENAI_COMPATIBLE_PROVIDER_ID, "gpt4o-vision")).toBe(
      true,
    );
    expect(declared.modelAcceptsImageInput(OPENAI_COMPATIBLE_PROVIDER_ID, "another-vision")).toBe(
      true,
    );
    expect(declared.modelAcceptsImageInput(OPENAI_COMPATIBLE_PROVIDER_ID, "text-only-model")).toBe(
      false,
    );
  });

  it("lets a declared model's own setting turn image input off", () => {
    expect(
      declared.modelAcceptsImageInput(OPENAI_COMPATIBLE_PROVIDER_ID, "gpt4o-vision", false),
    ).toBe(false);
    vi.stubEnv(OPENAI_COMPATIBLE_VISION_MODELS_ENV, "gpt4o-vision");
    expect(compatibleCard("gpt4o-vision", false).input).toEqual(["text"]);
  });

  it("keeps screenshot-returning computer tools only for a declared model", () => {
    const tools = [{ name: "computer_observe" }, { name: "computer_act" }, { name: "bash" }];
    const names = (gate: Gate) =>
      gate
        .filterImageReturningComputerTools(
          tools,
          gate.modelAcceptsImageInput(OPENAI_COMPATIBLE_PROVIDER_ID, "gpt4o-vision"),
        )
        .map((t) => t.name);
    expect(names(declared)).toEqual(["computer_observe", "computer_act", "bash"]);
    expect(names(undeclared)).toEqual(["bash"]);
  });

  it("declares image input on the runtime-registered model", () => {
    vi.stubEnv(OPENAI_COMPATIBLE_VISION_MODELS_ENV, "gpt4o-vision");
    expect(compatibleCard("gpt4o-vision").input).toContain("image");
  });

  it("applies the same declaration to the local provider", () => {
    vi.stubEnv("RAKAZO_LOCAL_MODELS", "qwen3-vl,qwen3-text");
    vi.stubEnv(LOCAL_VISION_MODELS_ENV, "qwen3-vl");
    expect(localModelCard("qwen3-vl").input).toContain("image");
    expect(localModelCard("qwen3-text").input).not.toContain("image");
  });

  it("dedupes a repeated id in the comma-separated vision env", () => {
    vi.stubEnv(OPENAI_COMPATIBLE_VISION_MODELS_ENV, DECLARED);
    expect([...declaredVisionModelIds(OPENAI_COMPATIBLE_VISION_MODELS_ENV)]).toEqual([
      "custom",
      "gpt4o-vision",
      "another-vision",
    ]);
    const catalogIds = compatibleListing()
      .map((m) => m.id)
      .filter((id) => id === "gpt4o-vision");
    expect(catalogIds).toEqual(["gpt4o-vision"]);
  });

  it("keeps the custom placeholder text-only when nothing is declared", () => {
    vi.stubEnv(OPENAI_COMPATIBLE_VISION_MODELS_ENV, undefined);
    expect(compatibleListing().some((m) => m.id === COMPATIBLE_PLACEHOLDER_ID)).toBe(true);
    expect(
      undeclared.modelAcceptsImageInput(OPENAI_COMPATIBLE_PROVIDER_ID, COMPATIBLE_PLACEHOLDER_ID),
    ).toBe(false);
  });

  it("upgrades the custom placeholder when it is declared vision-capable", () => {
    vi.stubEnv(OPENAI_COMPATIBLE_VISION_MODELS_ENV, DECLARED);
    const customEntries = compatibleListing().filter((m) => m.id === COMPATIBLE_PLACEHOLDER_ID);
    expect(customEntries).toHaveLength(1);
    expect(
      declared.modelAcceptsImageInput(OPENAI_COMPATIBLE_PROVIDER_ID, COMPATIBLE_PLACEHOLDER_ID),
    ).toBe(true);
  });
});
