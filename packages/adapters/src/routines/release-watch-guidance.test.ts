import { describe, expect, it } from "vitest";
import { builtinAgentTools } from "../tools/builtin.tool-definition.js";
import { parseConnectorToolArgs } from "../tools/lazy-tool-catalog.js";

describe("release-watch guidance", () => {
  it("takes events with a repeat or alone", () => {
    const tool = builtinAgentTools.find((entry) => entry.name === "schedule_create");
    const schema = tool?.inputSchema ?? {};
    const named = { name: "Deploys", prompt: "Summarize the deploy", inChat: false };
    expect(parseConnectorToolArgs(schema, { ...named, on: { webhook: true } })).toMatchObject({
      on: { webhook: true },
    });
    // A serializer's null or blank for an unused field is no value.
    for (const on of [null, ""]) {
      expect(parseConnectorToolArgs(schema, { ...named, cron: "0 9 * * *", on })).toMatchObject({
        cron: "0 9 * * *",
      });
    }
    expect(
      parseConnectorToolArgs(schema, { ...named, cron: null, on: { webhook: true } }),
    ).toMatchObject({ on: { webhook: true } });
    expect(
      parseConnectorToolArgs(schema, { ...named, every: 1, unit: "days", on: { chat: "Slack" } }),
    ).toMatchObject({ on: { chat: "Slack" } });
    expect(() => parseConnectorToolArgs(schema, { ...named, on: { email: "anyone" } })).toThrow(
      /invalid/i,
    );
  });

  it("accepts null or blank leftover timing fields", () => {
    const tool = builtinAgentTools.find((entry) => entry.name === "schedule_create");
    const schema = tool?.inputSchema ?? {};
    expect(
      parseConnectorToolArgs(schema, {
        name: "Morning",
        prompt: "Send the report",
        inChat: false,
        cron: "0 9 * * *",
        every: null,
        unit: "",
        runAt: "  ",
        delayMinutes: null,
        delaySeconds: "",
      }),
    ).toMatchObject({ name: "Morning", cron: "0 9 * * *" });

    const properties = (schema as { properties: Record<string, unknown> }).properties;
    for (const name of ["cron", "every", "unit", "runAt", "delayMinutes", "delaySeconds"]) {
      expect(JSON.stringify(properties[name])).toContain('"null"');
    }
  });

  it("exposes a read-only task catalog", () => {
    const tool = builtinAgentTools.find((entry) => entry.name === "task_catalog");
    expect(tool?.readOnly).toBe(true);
    expect(tool?.description).toMatch(/source of truth/i);
  });
});
