/**
 * Guards the numeric flow limits before any paid resource starts: a value the CLI cannot
 * parse (a decimal comma, a unit suffix) becomes NaN, every limit comparison is then always
 * false, and the run continues without a deadline or turn limit.
 */
export function validateFlowLimits(input: { deadlineMin: number; maxUserTurns: number }) {
  if (!Number.isFinite(input.deadlineMin) || input.deadlineMin <= 0)
    throw new Error("--deadline-min must be a positive number");
  if (!Number.isSafeInteger(input.maxUserTurns) || input.maxUserTurns < 1)
    throw new Error("--max-turns must be an integer of at least 1");
}
