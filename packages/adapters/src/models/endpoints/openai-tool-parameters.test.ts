import { createOpenAI } from "@ai-sdk/openai";
import { tool as aiTool, generateText, jsonSchema } from "ai";
import { describe, expect, it } from "vitest";
import { parametersFor } from "../../runtime/tools/tool-parameters.js";
import { builtinAgentTools } from "../../tools/builtin.tool-definition.js";
import { flattenRootUnion } from "./openai-tool-parameters.js";

describe("flattenRootUnion", () => {
  it.each(["#/$defs/missing", "#/%ZZ", "https://example.test/schema", "#/constructor"])(
    "leaves unresolved or external references unfetched: %s",
    (ref) => {
      const flat = flattenRootUnion({
        allOf: [{ $ref: ref }, { properties: { query: { type: "string" } } }],
      });
      expect(flat.properties).toEqual({ query: { type: "string" } });
    },
  );

  it("flattens a root union, which OpenAI rejects, into one object schema", () => {
    const flat = flattenRootUnion({
      anyOf: [
        {
          type: "object",
          properties: { label: { type: "string" }, a: { type: "string" } },
          required: ["label", "a"],
          additionalProperties: false,
        },
        {
          type: "object",
          properties: { label: { type: "string" }, b: { type: "string" } },
          required: ["label", "b"],
          additionalProperties: false,
        },
      ],
    });
    expect(flat).toEqual({
      type: "object",
      properties: { label: { type: "string" }, a: { type: "string" }, b: { type: "string" } },
    });
  });

  it("keeps every variant of a field that differs between root union branches", () => {
    const flat = flattenRootUnion({
      oneOf: [
        { type: "object", properties: { action: { const: "start" } }, required: ["action"] },
        { type: "object", properties: { action: { const: "stop" } }, required: ["action"] },
      ],
    });
    expect(flat).toEqual({
      type: "object",
      properties: { action: { anyOf: [{ const: "start" }, { const: "stop" }] } },
    });
  });
});

describe("parametersFor OpenAI wire fidelity", () => {
  it("serializes zero-argument tools with type object and empty properties", () => {
    const tool = builtinAgentTools.find((entry) => entry.name === "list_secrets");
    if (!tool) throw new Error("missing list_secrets");
    const wire = JSON.parse(JSON.stringify(parametersFor(tool))) as {
      type?: unknown;
      properties?: unknown;
    };
    expect(wire.type).toBe("object");
    expect(wire.properties).toEqual({});
  });

  it("serializes request_secret as one object with both destinations and no root union", () => {
    const tool = builtinAgentTools.find((entry) => entry.name === "request_secret");
    if (!tool) throw new Error("missing request_secret");
    const wire = JSON.parse(JSON.stringify(parametersFor(tool))) as Record<string, unknown>;
    expect(wire.type).toBe("object");
    expect(Object.keys(wire.properties as object).sort()).toEqual([
      "connectionId",
      "credential",
      "fields",
      "label",
      "oneTimeCode",
      "purpose",
      "replace",
    ]);
    for (const key of ["oneOf", "anyOf", "allOf"]) expect(wire).not.toHaveProperty(key);
  });

  it("sends OpenAI every builtin tool as an object schema", async () => {
    const requests: { tools: { name: string; parameters: Record<string, unknown> }[] }[] = [];
    const fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)));
      return new Response("stop here", { status: 400 });
    }) as typeof globalThis.fetch;
    const tools = Object.fromEntries(
      builtinAgentTools.map((tool) => [
        tool.name,
        aiTool({
          description: tool.description,
          inputSchema: jsonSchema(parametersFor(tool) as never),
        }),
      ]),
    );
    const model = createOpenAI({ apiKey: "test-key", fetch }).responses("gpt-5");
    await expect(generateText({ model, prompt: "hi", tools, maxRetries: 0 })).rejects.toThrow();
    const sent = requests[0]?.tools ?? [];
    expect(sent).toHaveLength(builtinAgentTools.length);
    for (const { name, parameters } of sent) {
      expect(parameters.type, name).toBe("object");
      for (const key of ["oneOf", "anyOf", "allOf"])
        expect(parameters, name).not.toHaveProperty(key);
    }
  });
});
