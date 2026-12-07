import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { SpanExporter } from "@opentelemetry/sdk-trace";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { afterEach, expect, it, vi } from "vitest";
import { warnOnFailedExport } from "./otel-traces.js";
import { createTraces } from "./traces.js";

afterEach(() => vi.unstubAllEnvs());

it("flushes buffered spans when the process stops, then starts a new provider", async () => {
  const bodies: string[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    if (request.method === "POST" && request.url === "/v1/traces") bodies.push(body);
    response.setHeader("content-type", "application/json");
    response.end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  vi.stubEnv(
    "OTEL_EXPORTER_OTLP_ENDPOINT",
    `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  );
  const traces = createTraces();
  try {
    const provider = await traces.provider();
    provider.getTracer("fixture").startSpan("rakazo.agent.run").end();
    // The batch processor holds the span until shutdown flushes it.
    expect(bodies).toEqual([]);
    await traces.shutdown();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("rakazo.agent.run");
    const next = await traces.provider();
    expect(next).not.toBe(provider);
    await traces.shutdown();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it("warns once for each run of failed exports", () => {
  const sink = createTestSink();
  installLogger(createLogger({ service: "test", sinks: [sink] }));
  const outcomes = [1, 1, 0, 1];
  const exporter = warnOnFailedExport({
    export: (_spans, done) => done({ code: outcomes.shift()! }),
    shutdown: async () => {},
  } satisfies SpanExporter);
  for (let batch = 0; batch < 4; batch += 1) exporter.export([], () => {});
  expect(sink.events).toHaveLength(2);
});
