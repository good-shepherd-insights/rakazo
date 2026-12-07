import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MODEL_CONNECT_TIMEOUT_MS,
  modelConnectTimeoutMs,
  modelStreamIdleTimeoutMs,
} from "./runtime-limits.js";
import {
  clipToolResultContent,
  clipToolResultText,
  TOOL_RESULT_TEXT_LIMIT,
} from "./tools/tool-results.js";

describe.each([
  ["MODEL_CONNECT_TIMEOUT_MS", modelConnectTimeoutMs, MODEL_CONNECT_TIMEOUT_MS, 1_000, 300_000],
  ["MODEL_STREAM_IDLE_TIMEOUT_MS", modelStreamIdleTimeoutMs, 180_000, 0, 2_147_483_647],
] as const)("%s", (name, read, fallback, minimum, maximum) => {
  afterEach(() => vi.unstubAllEnvs());

  it("accepts supported whole-millisecond values and retains defaults for invalid values", () => {
    vi.stubEnv(name, undefined);
    expect(read()).toBe(fallback);

    for (const value of [minimum, 240_000, maximum]) {
      vi.stubEnv(name, String(value));
      expect(read()).toBe(value);
    }

    for (const value of [
      "",
      " ",
      String(minimum - 1),
      String(maximum + 1),
      "-1000",
      "1500.5",
      "Infinity",
      "10m",
    ]) {
      vi.stubEnv(name, value);
      expect(read()).toBe(fallback);
    }
  });
});

describe("extended model inference timeouts", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("allows disabling stream inactivity detection", () => {
    vi.stubEnv("MODEL_STREAM_IDLE_TIMEOUT_MS", "0");
    expect(modelStreamIdleTimeoutMs()).toBe(0);
  });

  it("does not extend connection timeout validation", () => {
    vi.stubEnv("MODEL_CONNECT_TIMEOUT_MS", "13800000");
    expect(modelConnectTimeoutMs()).toBe(MODEL_CONNECT_TIMEOUT_MS);
  });
});

describe("clipToolResultText", () => {
  it("bounds oversized tool output for the in-turn transcript", () => {
    const text = "x".repeat(TOOL_RESULT_TEXT_LIMIT + 50);
    const clipped = clipToolResultText(text);
    expect(clipped.endsWith("…")).toBe(true);
    expect(clipped.length).toBe(TOOL_RESULT_TEXT_LIMIT + 1);
  });

  it("does not split an emoji at the limit", () => {
    const clipped = clipToolResultText(`${"a".repeat(89)}😀b`, 90);
    expect(clipped).toBe(`${"a".repeat(89)}…`);
  });

  it("keeps an emoji that ends exactly at the limit", () => {
    expect(clipToolResultText(`${"a".repeat(88)}😀b`, 90)).toBe(`${"a".repeat(88)}😀…`);
  });
});

describe("clipToolResultContent", () => {
  it("does not split an emoji where the shared budget runs out", () => {
    const clipped = clipToolResultContent(
      [
        { type: "text" as const, text: "a".repeat(10) },
        { type: "text" as const, text: `${"b".repeat(4)}😀tail` },
      ],
      15,
    );
    const last = clipped[1] as { text: string };
    expect(last.text).toBe(`${"b".repeat(4)}…`);
  });

  it("shares one character budget across all text parts and leaves images", () => {
    const first = "a".repeat(TOOL_RESULT_TEXT_LIMIT - 10);
    const second = "b".repeat(40);
    const image = { type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" as const };
    const clipped = clipToolResultContent([
      { type: "text" as const, text: first },
      image,
      { type: "text" as const, text: second },
      { type: "text" as const, text: "later omitted" },
    ]);
    expect(clipped).toHaveLength(3);
    expect(clipped[0]).toEqual({ type: "text", text: first });
    expect(clipped[1]).toEqual(image);
    const overflow = clipped[2] as { type: "text"; text: string };
    expect(overflow.type).toBe("text");
    expect(overflow.text.endsWith("…")).toBe(true);
    expect(overflow.text.startsWith("b")).toBe(true);
    expect(overflow.text.length).toBe(11);
    const textChars = clipped
      .filter((part) => part.type === "text")
      .reduce((sum, part) => sum + part.text.replace(/…$/, "").length, 0);
    expect(textChars).toBe(TOOL_RESULT_TEXT_LIMIT);
  });
});
