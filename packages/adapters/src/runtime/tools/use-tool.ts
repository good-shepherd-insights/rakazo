import { unavailableToolReason } from "../../tools/builtin-tool-bridge.js";
import type { RunTool, ToolHost } from "./tool-host.js";

// hand-rolled: HR-18 UNAPPROVED (awaiting owner approval)
/**
 * An agent CLI's use_tool, which runs a deferred built-in its stateless tool endpoint does not
 * list. Unwraps to the real tool before anything else, so its gate, approvals, checkpoint, audit
 * and activity all name that tool exactly as a direct call would.
 */
export function useToolRunTool(
  wrapper: RunTool,
  runnable: ReadonlyMap<string, RunTool>,
  host: ToolHost,
): RunTool {
  return {
    ...wrapper,
    // Deferred schedule and memory tools must not race a sibling call.
    sequential: true,
    execute: async (toolCallId, params, emit = host.emit) => {
      const { name, arguments: args } = params as { name: string; arguments?: unknown };
      const tool = runnable.get(name);
      if (!tool)
        throw new Error(
          unavailableToolReason(host.request.unavailableToolReasons, name) ??
            `${name} is not available. Use a name find_tool lists.`,
        );
      return tool.execute(toolCallId, (args ?? {}) as Record<string, unknown>, emit);
    },
  };
}
