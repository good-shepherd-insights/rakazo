import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkModelServerAddresses, createOpenAiCompatibleFetch } from "./compatible-fetch.js";

/** What the model server's name resolves to; each test sets it. */
const dns = vi.hoisted(() => ({ addresses: [] as { address: string; family: number }[] }));
vi.mock("node:dns/promises", () => ({ lookup: async () => dns.addresses }));

const resolvesTo = (address: string) => {
  dns.addresses = [{ address, family: address.includes(":") ? 6 : 4 }];
};

/** A model server on loopback that answers every request. */
let server: ReturnType<typeof createServer>;
let port = 0;
beforeEach(async () => {
  server = createServer((_request, response) => response.end("{}"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const call = (url: string, allowPrivate = false) =>
  createOpenAiCompatibleFetch(undefined, { allowPrivate })(url, { method: "POST" });

/** The connection was refused for `reason` before any byte was sent. */
const refusedFor = (reason: string) => ({
  cause: expect.objectContaining({ message: expect.stringContaining(reason) }),
});

describe("a user's model server connection", () => {
  it("refuses a public name that resolves to a private address", async () => {
    resolvesTo("127.0.0.1");
    await expect(
      call(`http://models.example.com:${port}/v1/chat/completions`),
    ).rejects.toMatchObject(refusedFor("resolved to a private address"));
  });

  it("refuses a local name that resolves outside the private network", async () => {
    resolvesTo("93.184.216.34");
    await expect(call(`http://localhost:${port}/v1/chat/completions`, true)).rejects.toMatchObject(
      refusedFor("outside the private network"),
    );
  });

  it("refuses a name that resolves to a metadata address", async () => {
    resolvesTo("169.254.169.254");
    await expect(call(`http://localhost:${port}/v1/chat/completions`, true)).rejects.toMatchObject(
      refusedFor("metadata address"),
    );
  });

  it("reaches a local name at a private address when private servers are allowed", async () => {
    resolvesTo("127.0.0.1");
    const response = await call(`http://localhost:${port}/v1/chat/completions`, true);
    expect(response.status).toBe(200);
  });

  it("allows a public name at a public address", () => {
    const addresses = [{ address: "93.184.216.34", family: 4 }];
    expect(() => checkModelServerAddresses(addresses, "models.example.com")).not.toThrow();
  });
});
