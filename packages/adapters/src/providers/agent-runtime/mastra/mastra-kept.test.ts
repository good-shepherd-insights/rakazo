import { describe, expect, it } from "vitest";
import { TRANSCRIPT_RESULT_OMITTED } from "../../../meetings/meeting-chat.prompt.js";
import { READ_MEETING_TRANSCRIPT } from "../../../meetings/meeting-chat.tool-definition.js";
import { keptCall } from "./mastra-kept.js";

const said = { content: [{ type: "text", text: "Recorded speech" }], details: { said: "words" } };

describe("keptCall", () => {
  it("keeps no meeting transcript read", () => {
    const call = { toolName: READ_MEETING_TRANSCRIPT, args: {} };
    const { call: kept } = keptCall({ ...call, toolCallId: "m", result: said });
    expect(JSON.stringify(kept)).not.toContain("Recorded speech");
    expect(JSON.stringify(kept)).not.toContain("words");
    expect(kept.result).toEqual({ content: [{ type: "text", text: TRANSCRIPT_RESULT_OMITTED }] });
  });

  it("keeps no secret tool's result search_tools loaded", () => {
    const call = { toolName: "generate_secret", args: {}, toolCallId: "s" };
    const kept = keptCall({ ...call, result: { content: [{ type: "text", text: "v4lue" }] } });
    expect(JSON.stringify(kept)).not.toContain("v4lue");
  });

  it("keeps any other result whole, however long", () => {
    const long = `start ${"a".repeat(50_000)} end`;
    const call = {
      toolName: "shell",
      toolCallId: "c",
      args: { command: long, token: "t" },
      result: { content: [{ type: "text", text: long }] },
    };
    const { call: kept, omitted } = keptCall(call);
    expect(omitted).toBe(false);
    expect(kept).toEqual(call);
  });
});
