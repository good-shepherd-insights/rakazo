import { expect, it } from "vitest";
import { resolvedModelRunFields } from "./run-model.js";

const resolved = { apiKey: "fixture-key", redact: [], callObserver: undefined, connectionId: "c" };

it("runs at the level the run chose, else none", () => {
  expect(resolvedModelRunFields(resolved, "low").thinkingLevel).toBe("low");
  expect(resolvedModelRunFields(resolved, "off").thinkingLevel).toBe("off");
  expect(resolvedModelRunFields(resolved, null).thinkingLevel).toBeNull();
  expect(resolvedModelRunFields(resolved).thinkingLevel).toBeNull();
});
