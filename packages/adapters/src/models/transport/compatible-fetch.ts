import { lookup } from "node:dns/promises";
import {
  ConnectionSetupError,
  isCloudMetadataAddress,
  isLinkLocalAddress,
  isNonPublicAddress,
} from "@rakazo/contracts";
import type { Dispatcher } from "undici";
import { Agent } from "undici";
import type { ResolvedAddress } from "../../network/network-address.js";
import { createAddressCheckedLookup } from "../../network/network-address.js";
import { fetchPairedWithDispatcher } from "../../network/undici-fetch.js";
import { modelConnectTimeoutMs } from "../../runtime/runtime-limits.js";
import type { OpenAiCompatibleUrlPolicy } from "../endpoints/openai-compatible-url.js";
import {
  assertAllowedOpenAiCompatibleRequestUrl,
  assertHttpsForKeyedOpenAiCompatibleUrl,
  isPrivateOpenAiCompatibleHostname,
} from "../endpoints/openai-compatible-url.js";

// hand-rolled: HR-95 UNAPPROVED (awaiting owner approval)
/**
 * Refuses a connection to a user-configured model server whose name resolved where the policy
 * does not allow: a metadata address ever, a private name outside the private network, a public
 * name inside it. undici's `connect.lookup` runs it on every new connection.
 */
export function checkModelServerAddresses(addresses: ResolvedAddress[], hostname: string): void {
  if (addresses.length === 0) throw new ConnectionSetupError("Model server did not resolve");
  if (addresses.some(({ address }) => isCloudMetadataAddress(address))) {
    throw new ConnectionSetupError("Model server hostname resolved to a blocked metadata address");
  }
  if (isPrivateOpenAiCompatibleHostname(hostname)) {
    if (
      addresses.some(({ address }) => !isNonPublicAddress(address) || isLinkLocalAddress(address))
    )
      throw new ConnectionSetupError(
        "Local model server hostname resolved outside the private network",
      );
  } else if (addresses.some(({ address }) => isNonPublicAddress(address))) {
    throw new ConnectionSetupError("Public model server hostname resolved to a private address");
  }
}

/** One undici dispatcher shared by every model server, checking each address it connects to. */
let dispatcher: Dispatcher | undefined;

/**
 * The fetch for a user-configured model server: the URL checked against the policy, a key or the
 * connection's own headers only over HTTPS, no redirects, and the checked dispatcher above.
 */
export function createOpenAiCompatibleFetch(
  baseFetch?: typeof globalThis.fetch,
  policy?: OpenAiCompatibleUrlPolicy & { customHeaders?: boolean },
): typeof globalThis.fetch {
  const transport = fetchPairedWithDispatcher(baseFetch);
  return async (input, init) => {
    const url = assertAllowedOpenAiCompatibleRequestUrl(String(input), policy);
    const headers = new Headers(init?.headers);
    const key = headers.get("authorization") ?? headers.get("x-api-key");
    assertHttpsForKeyedOpenAiCompatibleUrl(url, key, policy?.customHeaders);
    dispatcher ??= new Agent({
      connect: {
        timeout: modelConnectTimeoutMs(),
        lookup: createAddressCheckedLookup(
          (hostname) => lookup(hostname, { all: true, verbatim: true }),
          checkModelServerAddresses,
        ),
      },
    });
    return transport(url, { ...init, redirect: "error", dispatcher } as RequestInit & {
      dispatcher: Dispatcher;
    });
  };
}
