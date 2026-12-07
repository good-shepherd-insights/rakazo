const AGENT_RUNTIME_KINDS = ["mastra", "scripted"] as const;
export type AgentRuntimeKind = (typeof AGENT_RUNTIME_KINDS)[number];

/**
 * Reads AGENT_RUNTIME; unset means mastra. Anything else, including the name of a runtime an
 * older release had, is refused at boot.
 */
export function agentRuntimeKind(value: string | undefined): AgentRuntimeKind {
  const kind = value?.trim() || "mastra";
  if (!(AGENT_RUNTIME_KINDS as readonly string[]).includes(kind)) {
    throw new Error(
      `AGENT_RUNTIME must be one of ${AGENT_RUNTIME_KINDS.join(", ")}; got "${kind}". Runtimes of older releases were removed: unset AGENT_RUNTIME to run on mastra.`,
    );
  }
  return kind as AgentRuntimeKind;
}
