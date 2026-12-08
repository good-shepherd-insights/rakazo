import { t } from "@lingui/core/macro";
import type { ComputerMode, ComputerSize } from "@rakazo/contracts";

/** The size's name. */
export function computerSizeLabel(size: ComputerSize): string {
  switch (size) {
    case "standard":
      return t`Standard`;
    case "large":
      return t`Large`;
    case "xlarge":
      return t`Extra large`;
  }
}

/** The computer a bot works on: its own, or the Space's Team Computer. */
export function computerLabel(mode: ComputerMode | undefined, name: string) {
  return mode === "dedicated" ? t`${name}’s computer` : t`Team Computer`;
}
