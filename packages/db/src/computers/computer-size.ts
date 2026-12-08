import type { ComputerSize } from "@rakazo/contracts";
import { ComputerSizeSchema } from "@rakazo/contracts";
import type { PrismaClient } from "../database/client.js";

/**
 * The size a computer is set to: a size chosen for it alone before sizes were set per account
 * (anything but Standard), else its Space's, else its owner's.
 */
export function chosenComputerSize(computer: {
  size: string;
  spaceSize: string | null | undefined;
  ownerSize: string | null | undefined;
}): string {
  if (computer.size !== "standard") return computer.size;
  return computer.spaceSize ?? computer.ownerSize ?? "standard";
}

/** The size the computer starts at next: the size chosen for it. */
export async function computerStartSize(
  prisma: Pick<PrismaClient, "computer" | "user">,
  computerId: string,
): Promise<ComputerSize> {
  const computer = await prisma.computer.findUnique({
    where: { id: computerId },
    select: { size: true, userId: true, space: { select: { computerSize: true } } },
  });
  if (!computer) return "standard";
  const owner =
    computer.size === "standard" && computer.space.computerSize === null
      ? await prisma.user.findUnique({
          where: { id: computer.userId },
          select: { computerSize: true },
        })
      : null;
  const chosen = chosenComputerSize({
    size: computer.size,
    spaceSize: computer.space.computerSize,
    ownerSize: owner?.computerSize,
  });
  return ComputerSizeSchema.catch("standard").parse(chosen);
}
