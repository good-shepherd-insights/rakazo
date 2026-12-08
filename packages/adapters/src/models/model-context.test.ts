import { describe, expect, it } from "vitest";
import { selectBuiltinToolsForRun } from "../runs/tools/run-tool-selection.js";
import { estimateTextTokens } from "../runtime/context/context-selection.js";

const instructions = [
  "You are a helpful assistant for a small bakery. Answer customer questions about opening hours, prices, allergens and custom cake orders. Keep replies short and friendly, and never promise a delivery time you cannot confirm.",
  "When someone asks for a custom cake, collect the date they need it, the number of guests, any dietary restrictions, and the flavor they prefer. Repeat the details back before you save the order, and ask them to confirm.",
  "Every morning, check the shared inventory sheet and tell the team which ingredients are running low. Draft a reorder message but do not send it until someone on the team approves it.",
].join("\n\n");

function typicalBotBudget(contextWindow: number) {
  const tools = selectBuiltinToolsForRun({
    historyRetrievalEnabled: true,
    graphicalToolsAllowed: false,
    groupId: null,
    trigger: "user",
    semanticMemoryEnabled: false,
    messagingChannelRun: false,
  }).map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
  }));
  return {
    contextWindow,
    // A quarter of the window left for a thinking model's reply.
    outputReserve: Math.floor(contextWindow / 4),
    systemPrompt: instructions,
    tools,
  };
}

describe("model context budget", () => {
  it("fits a typical bot's instructions and tools in a 32k window", () => {
    const budget = typicalBotBudget(32_768);
    // A raw byte count would fill the window before any conversation.
    const input = budget.contextWindow - budget.outputReserve;
    expect(Buffer.byteLength(JSON.stringify(budget.tools), "utf8")).toBeGreaterThan(input);
    const fixed = estimateTextTokens(budget.systemPrompt + JSON.stringify(budget.tools));
    expect(fixed).toBeLessThan(input);
  });
});
