import { toStandardSchema } from "@mastra/core/schema";
import { describe, expect, it } from "vitest";
import { importOpenApiDocument } from "../../../integrations/installed-connectors.js";
import { parametersFor } from "../../../runtime/tools/tool-parameters.js";

// Connector schemas as Mastra checks a call against them.
describe("connector tool schemas", () => {
  it("shows the model objects for recursive and remote refs nested in a body", () => {
    const [create] = importOpenApiDocument({
      servers: [{ url: "https://api.example.test" }],
      components: {
        schemas: {
          Node: {
            type: "object",
            properties: {
              name: { type: "string" },
              children: { type: "array", items: { $ref: "#/components/schemas/Node" } },
              owner: { $ref: "https://schemas.example.test/owner.json" },
              forest: { $ref: "#/components/schemas/Forest" },
            },
          },
          Forest: { type: "array", items: { $ref: "#/components/schemas/Forest" } },
        },
      },
      paths: {
        "/nodes": {
          post: {
            operationId: "createNode",
            requestBody: {
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/Node" } },
              },
            },
          },
        },
      },
    }).operations;

    const tool = { name: create!.id, description: "", inputSchema: create!.inputSchema };
    const args = {
      body: {
        name: "root",
        children: [{ name: "leaf", children: [{ name: "inner" }] }],
        owner: { id: 1 },
        forest: [[{ name: "tree" }]],
      },
    };
    expect(toStandardSchema(parametersFor(tool) as never)["~standard"].validate(args)).toEqual({
      value: args,
    });
  });
});
