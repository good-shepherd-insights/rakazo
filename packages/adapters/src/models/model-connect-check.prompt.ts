/** The smallest agent request: a tool makes a model without tool support fail here, not on its first run. */
export const MODEL_CONNECT_CHECK_REQUEST = {
  prompt: [
    { role: "system" as const, content: "Reply with OK." },
    { role: "user" as const, content: [{ type: "text" as const, text: "OK?" }] },
  ],
  tools: [
    {
      type: "function" as const,
      name: "noop",
      description: "Does nothing.",
      inputSchema: { type: "object" as const, properties: {} },
    },
  ],
};
