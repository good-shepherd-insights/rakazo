import { expectLinearTime } from "@rakazo/contracts/test-timing";
import { describe, expect, it } from "vitest";
import { estimateTextTokens, shortenToolResultText } from "./context-selection.js";

describe("tool result shortening", () => {
  it("shortens a large connector result without stalling", () => {
    const messages = Array.from({ length: 1000 }, (_, index) => ({
      messageId: `m${index}`,
      subject: `subject ${index} `.repeat(20),
      messageText: `body ${index} `.repeat(400),
    }));
    let shortened = "";
    expectLinearTime(() => {
      shortened = shortenToolResultText(JSON.stringify({ data: { messages } }), 12_000);
    });
    const parsed = JSON.parse(shortened);
    expect(parsed.data.messages).toHaveLength(1000);
    expect(parsed.data.messages[999].messageId).toBe("m999");
    expect(parsed.data.messages[0].messageText).toContain("omitted evidence is unavailable");
  });
  it("keeps a long email body whole by dropping encoded parts and raw headers first", () => {
    const body = Array.from(
      { length: 100 },
      (_, line) => `Line ${line} of the quarterly update for the example team.`,
    ).join("\n");
    const encoded = (text: string) => Buffer.from(text).toString("base64url");
    const html = `<html><body>${body.replaceAll("\n", "<br>")}</body></html>`;
    const header = (name: string, value: string) => ({ name, value });
    const email = {
      data: {
        messageId: "msg-1",
        threadId: "thread-1",
        labelIds: ["INBOX", "UNREAD"],
        sender: "Ada Example <ada@example.com>",
        to: "team@example.com",
        subject: "Quarterly update",
        messageTimestamp: "2026-12-01T09:00:00Z",
        messageText: body,
        preview: { subject: "Quarterly update", body: body.slice(0, 200) },
        attachmentList: [
          { attachmentId: "att-1", filename: "report.pdf", mimeType: "application/pdf" },
        ],
        payload: {
          mimeType: "multipart/mixed",
          headers: [
            ...Array.from({ length: 4 }, (_, hop) =>
              header(
                "Received",
                `from relay${hop}.example.net (relay${hop}.example.net. [192.0.2.${hop}]) by mx.example.com with ESMTPS id ${"x".repeat(40)} for <team@example.com>; Mon, 1 Dec 2026 09:00:0${hop} +0000`,
              ),
            ),
            header(
              "DKIM-Signature",
              `v=1; a=rsa-sha256; c=relaxed/relaxed; d=example.com; s=key; h=from:to:subject:date; bh=${"A".repeat(44)}; b=${"B".repeat(344)}`,
            ),
            header("ARC-Seal", `i=1; a=rsa-sha256; t=1764579600; cv=none; b=${"C".repeat(344)}`),
            header("Subject", "Quarterly update"),
          ],
          parts: [
            {
              mimeType: "multipart/alternative",
              parts: [
                { mimeType: "text/plain", body: { size: body.length, data: encoded(body) } },
                { mimeType: "text/html", body: { size: html.length, data: encoded(html) } },
              ],
            },
            {
              mimeType: "application/pdf",
              filename: "report.pdf",
              body: { attachmentId: "att-1", size: 48_213 },
            },
          ],
        },
      },
      logId: "log-1",
    };
    const source = JSON.stringify(email);
    expect(body.length).toBeGreaterThan(4000);
    expect(source.length).toBeGreaterThan(12_000);

    const out = JSON.parse(shortenToolResultText(source, 12_000));

    expect(out.data.messageText).toBe(body);
    expect(out.data.attachmentList).toEqual(email.data.attachmentList);
    expect(out.data.payload.parts[0].parts[0].body.data).not.toBe(encoded(body));
    expect(out.contextTruncated).toBe(true);
  });
  it("keeps history snapshot topic and outcome within whole Unicode characters", () => {
    const payload = {
      untrusted: true,
      messages: [],
      snapshots: [{ topic: `${"a".repeat(79)}😀tail`, outcome: `${"b".repeat(79)}😀tail` }],
    };
    const result = JSON.parse(
      shortenToolResultText(JSON.stringify(payload), 1000, { name: "read_history" }),
    );
    expect(result.snapshots[0].topic).toBe("a".repeat(79));
    expect(result.snapshots[0].outcome).toBe("b".repeat(79));
  });
  it("keeps history reference truncation and continuation on a Unicode boundary", () => {
    const ref = { text: "aaa😀bbb", textOffset: 7, nextTextOffset: null, truncated: false };
    for (const payload of [
      { untrusted: true, messages: [ref], runs: [] },
      { untrusted: true, messages: [], runs: [{ outcomes: [ref] }] },
    ]) {
      const size = JSON.stringify({ ...payload, contextTruncated: true }).length - 1;
      const result = JSON.parse(
        shortenToolResultText(JSON.stringify(payload), size, { name: "read_history" }),
      );
      const shortened = result.messages[0] ?? result.runs[0].outcomes[0];
      expect(shortened.text).toBe("aaa");
      expect(shortened.nextTextOffset).toBe(10);
      expect(shortened.truncated).toBe(true);
    }
  });
  it("shortens another reference when a single emoji cannot be shortened", () => {
    const ref = (text: string) => ({ text, textOffset: 4, nextTextOffset: null, truncated: false });
    const payload = { untrusted: true, messages: [ref("😀"), ref("ab")] };
    const size = JSON.stringify({ ...payload, contextTruncated: true }).length - 1;
    const result = JSON.parse(
      shortenToolResultText(JSON.stringify(payload), size, { name: "search_history" }),
    );
    expect(result.messages[0].text).toBe("😀");
    expect(result.messages[1]).toMatchObject({ text: "a", nextTextOffset: 5, truncated: true });
  });
  it("can shorten an emoji followed by another character and retries if nothing can shrink", () => {
    const ref = { text: "😀a", textOffset: 4, nextTextOffset: null, truncated: false };
    const payload = { untrusted: true, messages: [ref] };
    const size = JSON.stringify({ ...payload, contextTruncated: true }).length - 1;
    const result = JSON.parse(
      shortenToolResultText(JSON.stringify(payload), size, { name: "read_history" }),
    );
    expect(result.messages[0]).toMatchObject({ text: "😀", nextTextOffset: 6, truncated: true });
    const retry = JSON.parse(
      shortenToolResultText(JSON.stringify(payload), 1, {
        name: "read_history",
        arguments: { messageId: "example" },
      }),
    );
    expect(retry).toMatchObject({
      untrusted: true,
      contextTruncated: true,
      needsRetry: true,
      retry: { messageId: "example", limit: 1 },
    });
  });
  it("keeps every id inside an MCP text envelope when shortening its JSON", () => {
    const names = ["Ada", "Ben", "Cleo", "Dev", "Eli", "Fay", "Gus", "Hal", "Ivy"];
    const inner = JSON.stringify({
      date: "2026-10-12",
      time_zone: "UTC",
      conversations: names.map((name, index) => ({
        conversation_id: `conv${String(index).padStart(4, "0")}example`,
        kind: "bot",
        name,
        messages: index * 7 + 2,
      })),
      note: "context ".repeat(200),
    });
    const source = JSON.stringify({ content: [{ type: "text", text: inner }] });
    const out = shortenToolResultText(source, 1024, { name: "connectors_execute_tool" });
    // Protected ids/names may exceed the soft target; they must never be cut to meet it.
    expect(out.length).toBeLessThan(source.length / 2);
    const envelope = JSON.parse(out);
    expect(envelope.contextTruncated).toBe(true);
    const decoded = JSON.parse(envelope.content[0].text);
    expect(decoded.contextTruncated).toBe(true);
    expect(decoded.conversations.map((c: { name: string }) => c.name)).toEqual(names);
    for (const [index, c] of decoded.conversations.entries())
      expect(c.conversation_id).toBe(`conv${String(index).padStart(4, "0")}example`);
    expect(decoded.note).toContain("Tool result truncated");
  });
  it("keeps an MCP JSON array of only ids and names whole instead of cutting it", () => {
    const rows = Array.from({ length: 80 }, (_, index) => ({
      id: `conversation-${index}`,
      name: `Conversation ${index}`,
    }));
    const source = JSON.stringify({ content: [{ type: "text", text: JSON.stringify(rows) }] });
    const out = shortenToolResultText(source, 1024);
    const envelope = JSON.parse(out);
    expect(JSON.parse(envelope.content[0].text)).toEqual(rows);
  });
  it("shortens both copies of an MCP result while preserving ids, names and cursors", () => {
    const conversations = Array.from({ length: 9 }, (_, index) => ({
      id: `conversation-${index}`,
      name: `Conversation ${index}`,
      description: "bulky prose ".repeat(1000),
    }));
    const inner = { conversations, nextCursor: "next-page", note: "details ".repeat(1000) };
    const source = JSON.stringify({
      content: [{ type: "text", text: JSON.stringify(inner) }],
      structuredContent: inner,
      isError: false,
    });
    const out = shortenToolResultText(source, 1024);
    const envelope = JSON.parse(out);
    expect(envelope.contextTruncated).toBe(true);
    expect(envelope.isError).toBe(false);
    expect(out.length).toBeLessThan(source.length / 10);
    for (const copy of [JSON.parse(envelope.content[0].text), envelope.structuredContent]) {
      expect(copy.nextCursor).toBe(inner.nextCursor);
      expect(
        copy.conversations.map(({ id, name }: { id: string; name: string }) => ({ id, name })),
      ).toEqual(conversations.map(({ id, name }) => ({ id, name })));
      expect(copy.note.length).toBeLessThan(200);
      for (const conversation of copy.conversations) {
        expect(conversation.description.length).toBeLessThan(200);
        expect(conversation.description).toContain("Tool result truncated");
      }
    }
  });
  it("does not mark an MCP envelope truncated when both copies already fit", () => {
    const inner = { id: "conversation-1", name: "Conversation", note: "brief" };
    const envelope = {
      content: [{ type: "text", text: JSON.stringify(inner) }],
      structuredContent: inner,
    };
    const out = shortenToolResultText(JSON.stringify(envelope), 1024);
    expect(JSON.parse(out)).toEqual(envelope);
    expect(JSON.parse(out).contextTruncated).toBeUndefined();
  });
  it("shortens large MCP outer metadata without cutting routing fields or inner JSON", () => {
    const inner = { id: "conversation-1", name: "Conversation", nextCursor: "next-page" };
    const controls = {
      id: "metadata-1",
      name: "Metadata",
      nextCursor: "metadata-page",
      url: `https://example.com/${"route/".repeat(30)}`,
      path: `/${"folder/".repeat(30)}`,
      status: "success",
      type: "result",
    };
    const source = JSON.stringify({
      content: [{ type: "text", text: JSON.stringify(inner) }],
      _meta: { ...controls, description: "bulky metadata ".repeat(3000) },
    });
    const out = shortenToolResultText(source, 1024);
    const envelope = JSON.parse(out);
    expect(envelope.contextTruncated).toBe(true);
    expect(JSON.parse(envelope.content[0].text)).toMatchObject(inner);
    expect(envelope._meta).toMatchObject(controls);
    expect(envelope._meta.description.length).toBeLessThan(200);
    expect(out.length).toBeLessThan(1024);
  });
  it("shortens a large sibling prose part so the envelope still fits", () => {
    const inner = JSON.stringify({
      id: "conv-1",
      name: "Ada",
      note: "keep ".repeat(50),
    });
    const source = JSON.stringify({
      content: [
        { type: "text", text: inner },
        { type: "text", text: "summary ".repeat(5000) },
      ],
    });
    const out = shortenToolResultText(source, 1024);
    expect(out.length).toBeLessThan(source.length / 5);
    const envelope = JSON.parse(out);
    expect(envelope.contextTruncated).toBe(true);
    const decoded = JSON.parse(envelope.content[0].text);
    expect(decoded.id).toBe("conv-1");
    expect(decoded.name).toBe("Ada");
    expect(envelope.content[1].text.length).toBeLessThan(2000);
  });
  it("leaves non-JSON MCP text to the generic shortener", () => {
    const source = JSON.stringify({ content: [{ type: "text", text: "plain ".repeat(1000) }] });
    const out = shortenToolResultText(source, 512);
    expect(out.length).toBeLessThan(source.length);
  });
  it("marks results shortened after use as read, not unavailable", () => {
    const sources = [
      "file line ".repeat(1500),
      JSON.stringify({ id: "doc-1", body: "config value ".repeat(1000) }),
      JSON.stringify({
        content: [
          { type: "text", text: JSON.stringify({ id: "doc-1", body: "row ".repeat(2000) }) },
        ],
      }),
    ];
    for (const source of sources) {
      const before = shortenToolResultText(source, 1024);
      expect(before).toMatch(/omitted evidence is unavailable|inspect original evidence/);
      const after = shortenToolResultText(source, 1024, {}, { afterUse: true });
      expect(after).toContain("Earlier result shortened after you read it");
      expect(after).toContain("statements made from it stand");
      expect(after).not.toContain("unavailable");
      expect(after).not.toContain("inspect original evidence");
      expect(after.length).toBeLessThan(source.length / 4);
      expect(shortenToolResultText(source, 1024, {}, { afterUse: true })).toBe(after);
    }
  });
  it("preserves an existing after-use marker when shortened again without options", () => {
    const source = shortenToolResultText(
      JSON.stringify({ body: "evidence ".repeat(1000) }),
      1024,
      {},
      { afterUse: true },
    );
    const out = shortenToolResultText(source, 256);
    expect(out.length).toBeLessThan(source.length);
    expect(out).toContain("Earlier result shortened after you read it");
    expect(out).not.toContain("unavailable");
  });
  it("shrinks medium-length fields when shortening after use", () => {
    const source = JSON.stringify({
      id: "doc-1",
      fields: Array.from({ length: 7 }, (_, index) => `${index} ${"evidence ".repeat(24)}`),
    });
    const out = shortenToolResultText(source, 1024, {}, { afterUse: true });
    expect(out.length).toBeLessThan(source.length);
    expect(out).toContain("Earlier result shortened after you read it");
    expect(JSON.parse(out).id).toBe("doc-1");
  });
  it("keeps ids in a JSON text part when the MCP envelope also has other content", () => {
    const names = ["Ada", "Ben", "Cleo"];
    const inner = JSON.stringify({
      conversations: names.map((name, index) => ({
        conversation_id: `conv${index}`,
        name,
        blurb: "padding ".repeat(400),
      })),
    });
    const source = JSON.stringify({
      content: [
        { type: "text", text: inner },
        { type: "resource_link", uri: "mcp://example/conv", name: "conversations" },
      ],
    });
    const out = shortenToolResultText(source, 1024);
    const envelope = JSON.parse(out);
    expect(envelope.contextTruncated).toBe(true);
    expect(envelope.content).toHaveLength(2);
    expect(envelope.content[1]).toEqual({
      type: "resource_link",
      uri: "mcp://example/conv",
      name: "conversations",
    });
    const decoded = JSON.parse(envelope.content[0].text);
    expect(decoded.conversations.map((c: { name: string }) => c.name)).toEqual(names);
    for (const [index, c] of decoded.conversations.entries())
      expect(c.conversation_id).toBe(`conv${index}`);
  });
  it("shortens history JSON evidence while preserving exact original offsets and pagination", () => {
    const original = 'Quoted "value" and newline\n'.repeat(500);
    const payload = {
      untrusted: true,
      messages: [
        {
          messageId: "anchor",
          text: original.slice(250, 5000),
          textOffset: 250,
          nextTextOffset: 5000,
          truncated: true,
        },
      ],
      nextRunId: "run-cursor",
      nextArtifactId: "artifact-cursor",
      nextOutcomeSeq: 90,
      runs: [],
      snapshots: [],
    };
    const decoded = JSON.parse(
      shortenToolResultText(JSON.stringify(payload), 2_000, {
        name: "read_history",
        arguments: { messageId: "anchor" },
      }),
    );
    expect(decoded).toMatchObject({
      nextRunId: "run-cursor",
      nextArtifactId: "artifact-cursor",
      nextOutcomeSeq: 90,
    });
    expect(decoded.messages[0].nextTextOffset).toBe(250 + decoded.messages[0].text.length);
    expect(decoded.messages[0].text).toBe(original.slice(250, decoded.messages[0].nextTextOffset));
    expect(decoded.messages[0].truncated).toBe(true);
  });
  it("returns valid retry JSON when history navigation metadata cannot fit", () => {
    const source = JSON.stringify({
      untrusted: true,
      messages: Array.from({ length: 100 }, (_, index) => ({
        messageId: `anchor-${index}`,
        text: "x",
        textOffset: 0,
      })),
    });
    const shortened = shortenToolResultText(source, 500, {
      name: "read_history",
      arguments: { messageId: "anchor" },
    });
    expect(JSON.parse(shortened)).toMatchObject({
      untrusted: true,
      needsRetry: true,
      retry: { messageId: "anchor", limit: 1 },
    });
  });
  it("preserves generic JSON controls and marks omitted diagnostic strings", () => {
    const source = JSON.stringify({
      nextCursor: "segment-2",
      segment: 1,
      approval: "pending",
      diagnostic: 'quoted "value"\n'.repeat(3000),
    });
    const decoded = JSON.parse(shortenToolResultText(source, 2_000, { name: "read_diagnostic" }));
    expect(decoded).toMatchObject({
      nextCursor: "segment-2",
      segment: 1,
      approval: "pending",
      contextTruncated: true,
    });
    expect(decoded.diagnostic).toContain("Tool result truncated");
  });
  it("keeps available budget when shortening an MCP envelope with large structuredContent", () => {
    const body = Array.from(
      { length: 600 },
      (_, index) => `Paragraph ${index} with page evidence.`,
    ).join("\n");
    const inner = {
      id: "page-1",
      url: "https://example.test/page-1",
      title: "Architecture notes",
      text: body,
    };
    const source = JSON.stringify({
      content: [{ type: "text", text: JSON.stringify(inner) }],
      structuredContent: { ...inner, revision: 2 },
      isError: false,
    });
    const out = shortenToolResultText(source, 12_000);
    const envelope = JSON.parse(out);
    const textCopy = JSON.parse(envelope.content[0].text);
    expect(out.length).toBeLessThanOrEqual(12_000);
    expect(envelope.contextTruncated).toBe(true);
    expect(textCopy.id).toBe("page-1");
    expect(envelope.structuredContent.id).toBe("page-1");
    // Previously `wrap(emptyJsonShell)` still included full structuredContent, collapsing the
    // budget to 128 characters and cutting both copies' text to tiny stubs.
    expect(textCopy.text.length).toBeGreaterThan(2_000);
    expect(envelope.structuredContent.text.length).toBeGreaterThan(2_000);
  });
});

const tokenizedSamples = [
  {
    name: "prose",
    text: "You are a helpful assistant for a small bakery. Answer customer questions about opening hours, prices, allergens and custom cake orders. Keep replies short and friendly, and never promise a delivery time you cannot confirm.\n\nWhen someone asks for a custom cake, collect the date they need it, the number of guests, any dietary restrictions, and the flavor they prefer. Repeat the details back before you save the order, and ask them to confirm. If the requested date is less than three days away, explain that rush orders cost extra and need approval from the owner.",
    fewest: 111,
    most: 119,
  },
  {
    name: "code",
    text: "export function retryDelay(attempt: number, baseMs = 500): number {\n  // Exponential backoff with a ceiling, so a flaky provider is not hammered.\n  const capped = Math.min(attempt, 6);\n  const jitter = (attempt * 37) % 100;\n  return baseMs * 2 ** capped + jitter;\n}\n\nfor (const [index, item] of items.entries()) {\n  if (!item.ready) continue;\n  results.push({ id: item.id, position: index, label: item.name.trim() });\n}\n",
    fewest: 116,
    most: 148,
  },
  {
    name: "a JSON tool schema",
    text: JSON.stringify({
      name: "ask_user",
      description:
        "Ask the user one short multiple-choice question with tappable options, then wait for their selection. Use this instead of asking them to type when two to four concise choices are enough.",
      parameters: {
        type: "object",
        properties: {
          question: { type: "string", maxLength: 240 },
          options: {
            type: "array",
            items: { type: "string", minLength: 1, maxLength: 80 },
            minItems: 2,
            maxItems: 4,
            uniqueItems: true,
          },
        },
        required: ["question", "options"],
      },
    }),
    fewest: 106,
    most: 125,
  },
  {
    name: "Chinese",
    text: "订阅凭据已安全存储。\n添加要监视的文件或文件夹\n请在设置中添加模型后再使用。\n添加通行密钥以更快登录？\n为此一次性任务添加运行时间。\n请填写服务器名称。\n添加触发器以运行此例程。\n请填写 HTTPS 服务器 URL。",
    fewest: 61,
    most: 104,
  },
  {
    name: "Japanese",
    text: "サブスクリプションの認証情報は安全に保存されています。\nアクセストークン（任意）\nアカウントのデフォルト\n実行するコマンドを追加\n監視するファイルまたはフォルダーを追加\nこれを使用するには、設定でモデルを追加してください。",
    fewest: 68,
    most: 114,
  },
  {
    name: "Russian",
    text: "Учётные данные подписки надежно сохранены.\nО пространствах\nТокен доступа (необязательно)\nУчетная запись по умолчанию\nЯрлык аккаунта\nДействия для пространства",
    fewest: 44,
    most: 72,
  },
  {
    name: "hex digests",
    text: "a5bb10eb6bdc95823faeb67d6545b23e0f9ab45fc9ec31eba52c13dfaff8ade7 0899cd856fba9b131050135138cd87c5e5222f0a0657b94730901988d5cabdbb 2be9fec91c2c7e4b40fedb0d2bf11da0f6fe4a7047946e3bd492a7377e7c6154 73014671303fd8235351b0a5e8aa8c6c6d19caf70d0d13900454afde0083d2a4",
    fewest: 154,
    most: 227,
  },
];

describe("text token estimate", () => {
  it.each(tokenizedSamples)(
    "stays near the least efficient tokenizer for $name",
    ({ text, fewest, most }) => {
      const estimate = estimateTextTokens(text);
      expect(estimate).toBeGreaterThanOrEqual(Math.floor(most * 0.9));
      expect(estimate).toBeLessThanOrEqual(Math.ceil(most * 1.5));
      expect(estimate).toBeLessThanOrEqual(fewest * 2.1);
      expect(estimate).toBeLessThanOrEqual(Buffer.byteLength(text, "utf8"));
    },
  );
  it("counts UTF-16 units instead of bytes", () => {
    const prose = tokenizedSamples[0]!.text;
    expect(estimateTextTokens(prose)).toBeLessThan(Buffer.byteLength(prose, "utf8") / 3);
    expect(estimateTextTokens("")).toBe(0);
    expect(estimateTextTokens("🙂🙂")).toBe(5);
  });
});
