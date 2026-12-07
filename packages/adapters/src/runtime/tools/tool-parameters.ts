import type { ConnectorTool } from "@rakazo/adapter-kit";
import { flattenRootUnion } from "../../models/endpoints/openai-tool-parameters.js";

/**
 * A tool's parameters: its own JSON Schema, which `createTool` takes as is (Mastra validates
 * against it and its provider layers shape it per model), with a root union as one object (HR-94).
 */
export function parametersFor(tool: ConnectorTool): Record<string, unknown> {
  return flattenRootUnion(tool.inputSchema);
}
