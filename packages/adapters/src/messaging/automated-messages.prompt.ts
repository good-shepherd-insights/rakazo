/**
 * Messages that Rakazo adds to a conversation in the user's role
 * are not from the user: nudges to continue,
 * finished background shell output, a helper's task. Models (local ones especially)
 * took them for the user replying, kept going instead of asking, and confused their
 * helpers with the user. Label them plainly.
 */
export const AUTOMATED_MESSAGE_LABEL = "[Automated message from Rakazo, not from the user]";

export function automated(text: string): string {
  return `${AUTOMATED_MESSAGE_LABEL} ${text}`;
}

/** Follows a kept reply in later history, so the model knows that reply is incomplete. */
export const PARTIAL_REPLY_NOTE = automated(
  "This reply was cut off by an error before it was finished.",
);

/** What a turn that ended with nothing to say shows, unless its request names other text. */
export const EMPTY_REPLY_TEXT = "No response. Try again.";
