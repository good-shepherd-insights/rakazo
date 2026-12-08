import { describe, expect, it } from "vitest";
import { READ_MEETING_TRANSCRIPT } from "../../meetings/meeting-chat.tool-definition.js";
import { USE_TOOL } from "../../tools/tool-bridge.tool-definition.js";
import { readsMeetingTranscript } from "./kept-text.js";

describe("readsMeetingTranscript", () => {
  it("knows a meeting read whether called directly or through use_tool", () => {
    expect(readsMeetingTranscript(READ_MEETING_TRANSCRIPT)).toBe(true);
    expect(readsMeetingTranscript(USE_TOOL, { name: READ_MEETING_TRANSCRIPT })).toBe(true);
    expect(readsMeetingTranscript(USE_TOOL, { name: "shell" })).toBe(false);
    expect(readsMeetingTranscript(USE_TOOL)).toBe(false);
    expect(readsMeetingTranscript("shell", { name: READ_MEETING_TRANSCRIPT })).toBe(false);
  });
});
