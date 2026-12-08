import type { ConnectorTool } from "@rakazo/adapter-kit";
import { batchActions, humanizeToolName } from "@rakazo/core";

const MAX_STEP_ACTIONS = 3;
const STEP_ACTION_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * What a call's steps show: the actions a batch runs, else the tool's label. Empty when neither
 * applies, so callers fall back to the tool name.
 */
export function connectorStepNames(tool: ConnectorTool | undefined, args: unknown): string[] {
  const actions = batchStepActions(tool, args);
  if (actions.length > 0) return actions;
  return tool?.label ? [tool.label] : [];
}

/** The model writes these names, so show only a few that look like tool names. */
function batchStepActions(tool: ConnectorTool | undefined, args: unknown): string[] {
  if (!tool?.batch) return [];
  const { actions, complete } = batchActions(tool.batch, args);
  if (!complete || actions.length > MAX_STEP_ACTIONS) return [];
  if (!actions.every((action) => STEP_ACTION_NAME.test(action))) return [];
  return actions.map(humanizeToolName);
}
