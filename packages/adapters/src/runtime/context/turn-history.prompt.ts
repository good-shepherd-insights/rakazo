import type { AgentRunRequest, AgentSteeringMessage } from "@rakazo/adapter-kit";
import { midTaskMessageFromPrompt } from "../../runs/assembly/run-replies.prompt.js";
import { neutralizeSpeakerLabels } from "./history-speakers.js";

/** The request with its turn's snapshots after the prompt, for a runtime that sends them in it. */
export const withPromptContext = (request: AgentRunRequest): AgentRunRequest =>
  request.promptContext
    ? { ...request, prompt: `${request.prompt}\n\n${request.promptContext}` }
    : request;

/** What the model reads for a message by someone other than this bot or the human of a direct chat. */
export function speakerText(speaker: string, text: string): string {
  return `[${speaker}]: ${neutralizeSpeakerLabels(text)}`;
}

/** The run's opening message: the prompt, under the person's label in a group. */
export const openingPromptText = (request: Pick<AgentRunRequest, "prompt" | "promptSpeaker">) =>
  request.promptSpeaker ? speakerText(request.promptSpeaker, request.prompt) : request.prompt;

/**
 * A message that arrived while the run started. In a group the person's carries the same label
 * as their history and prompt; anyone else's keeps its text with labels neutralized, framed by
 * where it came from.
 */
export function startSteeringText(
  request: Pick<AgentRunRequest, "promptSpeaker">,
  item: AgentSteeringMessage,
): string {
  if (item.origin === "user")
    return request.promptSpeaker ? speakerText(request.promptSpeaker, item.text) : item.text;
  const text = request.promptSpeaker ? neutralizeSpeakerLabels(item.text) : item.text;
  return midTaskMessageFromPrompt(text, item.origin);
}
