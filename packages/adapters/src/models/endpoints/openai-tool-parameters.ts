import { isRecord } from "@rakazo/core";

// hand-rolled: HR-94 UNAPPROVED (awaiting owner approval)
/**
 * A root `oneOf`/`anyOf`/`allOf` replaced by one object with every variant's fields, a field the
 * variants spell differently as the `anyOf` of its specs, as the model's hint only: arguments are
 * still validated against the original schema. OpenAI refuses a tool whose root is no object, and
 * Mastra's OpenAI schema layer leaves a root union as it is.
 */
export function flattenRootUnion(schema: Record<string, unknown>): Record<string, unknown> {
  const { oneOf, anyOf, allOf, ...rest } = schema;
  if (![oneOf, anyOf, allOf].some(Array.isArray)) return schema;
  const specs = new Map<string, unknown[]>();
  for (const variant of [oneOf, anyOf, allOf].flat().filter(isRecord)) {
    const { properties } = flattenRootUnion(variant);
    for (const [name, spec] of Object.entries(isRecord(properties) ? properties : {})) {
      const seen = specs.get(name) ?? [];
      if (!seen.some((other) => JSON.stringify(other) === JSON.stringify(spec))) seen.push(spec);
      specs.set(name, seen);
    }
  }
  const properties = Object.fromEntries(
    [...specs].map(([name, seen]) => [name, seen.length === 1 ? seen[0] : { anyOf: seen }]),
  );
  return {
    ...rest,
    type: "object",
    properties: { ...properties, ...(isRecord(rest.properties) ? rest.properties : {}) },
  };
}
