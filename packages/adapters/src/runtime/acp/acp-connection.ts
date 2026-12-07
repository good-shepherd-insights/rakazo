import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import type { Client } from "@agentclientprotocol/sdk";
import { ClientSideConnection, ndJsonStream } from "@agentclientprotocol/sdk";
import { stopProcessTree } from "../../cli-models/cli-process.js";

export interface AcpAgent {
  connection: ClientSideConnection;
  /** Settles when the agent exits or fails to start; the reason says why. */
  readonly exited: Promise<Error>;
  stop(): void;
}

// hand-rolled: HR-77 UNAPPROVED (awaiting owner approval)
/**
 * Starts an agent CLI that speaks the Agent Client Protocol over stdio, with the protocol SDK's
 * connection on our side. The agent leads its own process group, so stopping it also stops
 * whatever it started.
 */
export function startAcpAgent(
  command: string,
  args: readonly string[],
  options: { cwd: string; env: Record<string, string> },
  client: Client,
): AcpAgent {
  const child = spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "ignore"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });
  // A broken pipe after the agent exits surfaces as its exit; it must not crash the worker.
  child.stdin.on("error", () => {});
  const connection = new ClientSideConnection(
    () => client,
    ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    ),
  );
  const exited = new Promise<Error>((resolve) => {
    child.once("error", resolve);
    child.once("exit", (code, signal) =>
      resolve(new Error(`exited (${signal ?? `exit code ${code ?? "unknown"}`})`)),
    );
  });
  return { connection, exited, stop: () => stopProcessTree(child) };
}
