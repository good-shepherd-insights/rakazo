import { toStandardSchema } from "@mastra/core/schema";
import { describe, expect, it } from "vitest";
import { parametersFor } from "../../../runtime/tools/tool-parameters.js";
import {
  agentConnectionTools,
  builtinAgentTools,
  computerModeToolDefinition,
} from "../../../tools/builtin.tool-definition.js";
import { partitionTools } from "../../../tools/builtin-tool-bridge.js";

const tools = [
  ...builtinAgentTools,
  ...agentConnectionTools,
  computerModeToolDefinition(true),
  computerModeToolDefinition(false),
  ...partitionTools(builtinAgentTools).listed.filter((tool) => tool.name.endsWith("_tool")),
];

describe("built-in tool schemas", () => {
  it.each(tools.map((tool) => [tool.name, tool] as const))(
    "%s compiles with Mastra's validator",
    (_name, tool) => {
      // A schema made with zod is checked by its zod schema; any other by Mastra's Ajv adapter.
      const result = toStandardSchema(parametersFor(tool) as never)["~standard"].validate({});
      const issues = "issues" in result ? (result.issues ?? []) : [];
      expect(issues.map((issue) => issue.message).join("\n")).not.toMatch(
        /Schema validation error/,
      );
    },
  );
});
