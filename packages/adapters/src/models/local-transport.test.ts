import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { runtimeModel } from "../runtime/agent-runtime-factory.js";
import { modelEndpoint } from "./model-resolver.js";

afterEach(() => vi.unstubAllEnvs());

it("reaches the local server through Mastra's model router", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  vi.stubEnv("RAKAZO_LOCAL_MODELS", "served-model");
  vi.stubEnv("RAKAZO_LOCAL_MODELS_URL", `http://127.0.0.1:${port}/v1`);
  try {
    const endpoint = await modelEndpoint({ provider: "local", id: "served-model" });
    const model = await runtimeModel(endpoint);
    const { stream } = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    });
    const parts: Array<{ type: string; delta?: string }> = [];
    for await (const part of stream as unknown as AsyncIterable<(typeof parts)[number]>) {
      parts.push(part);
    }
    expect(parts.find((part) => part.type === "text-delta")?.delta).toBe("ok");
  } finally {
    server.close();
  }
});
