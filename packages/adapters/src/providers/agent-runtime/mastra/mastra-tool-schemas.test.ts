import { createOpenAI } from "@ai-sdk/openai";
import { toStandardSchema } from "@mastra/core/schema";
import { tool as aiTool, generateText, jsonSchema } from "ai";
import { describe, expect, it } from "vitest";
import {
  agentConnectionTools,
  builtinAgentTools,
  computerModeToolDefinition,
} from "../../../tools/builtin.tool-definition.js";
import { attachFileWithScreenshot } from "../../../tools/builtin-computer.tool-definition.js";
import { searchHistoryThisChat } from "../../../tools/builtin-memory.tool-definition.js";
import { partitionTools } from "../../../tools/builtin-tool-bridge.js";
import { scheduleCreateWithTeammates } from "../../../tools/builtin-work.tool-definition.js";

const tools = [
  ...builtinAgentTools,
  ...agentConnectionTools,
  computerModeToolDefinition(true),
  computerModeToolDefinition(false),
  ...partitionTools(builtinAgentTools).listed.filter((tool) => tool.name.endsWith("_tool")),
];

/** Every builtin, with the versions a run swaps in for some of them in place of the defaults. */
const runVariants = [
  ...builtinAgentTools.filter(
    (tool) => !["attach_file", "search_history", "schedule_create"].includes(tool.name),
  ),
  attachFileWithScreenshot,
  searchHistoryThisChat,
  scheduleCreateWithTeammates,
];

describe("built-in tool schemas", () => {
  it.each(tools.map((tool) => [tool.name, tool] as const))(
    "%s compiles with Mastra's validator",
    (_name, tool) => {
      // A schema made with zod is checked by its zod schema; any other by Mastra's Ajv adapter.
      const result = toStandardSchema(tool.inputSchema as never)["~standard"].validate({});
      const issues = "issues" in result ? (result.issues ?? []) : [];
      expect(issues.map((issue) => issue.message).join("\n")).not.toMatch(
        /Schema validation error/,
      );
    },
  );
});

describe("built-in tool schemas on the OpenAI wire", () => {
  it("serializes zero-argument tools with type object and empty properties", () => {
    const tool = builtinAgentTools.find((entry) => entry.name === "list_secrets");
    if (!tool) throw new Error("missing list_secrets");
    const wire = JSON.parse(JSON.stringify(tool.inputSchema)) as {
      type?: unknown;
      properties?: unknown;
    };
    expect(wire.type).toBe("object");
    expect(wire.properties).toEqual({});
  });

  it("serializes request_secret as one object with both destinations and no root union", () => {
    const tool = builtinAgentTools.find((entry) => entry.name === "request_secret");
    if (!tool) throw new Error("missing request_secret");
    const wire = JSON.parse(JSON.stringify(tool.inputSchema)) as Record<string, unknown>;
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

  it("sends OpenAI every builtin tool, and every run variant, as an object schema", async () => {
    const requests: { tools: { name: string; parameters: Record<string, unknown> }[] }[] = [];
    const fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)));
      return new Response("stop here", { status: 400 });
    }) as typeof globalThis.fetch;
    const tools = Object.fromEntries(
      runVariants.map((tool) => [
        tool.name,
        aiTool({
          description: tool.description,
          inputSchema: jsonSchema(tool.inputSchema as never),
        }),
      ]),
    );
    const model = createOpenAI({ apiKey: "test-key", fetch }).responses("gpt-5");
    await expect(generateText({ model, prompt: "hi", tools, maxRetries: 0 })).rejects.toThrow();
    const sent = requests[0]?.tools ?? [];
    expect(sent).toHaveLength(runVariants.length);
    for (const { name, parameters } of sent) {
      expect(parameters.type, name).toBe("object");
      for (const key of ["oneOf", "anyOf", "allOf"])
        expect(parameters, name).not.toHaveProperty(key);
    }
  });
});
