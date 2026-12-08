import type { Prisma, PrismaClient } from "../database/client.js";
import { IsolationError } from "../database/scope.js";

/** An organization that is not being deleted: its default Space is not being torn down. */
export const LIVE_ORGANIZATION: Prisma.OrganizationWhereInput = {
  spaces: { some: { isDefault: true, deletingAt: null } },
};

/** The org role of someone who belongs to an organization only through Spaces they were invited to. */
export const GUEST_ROLE = "guest";

/** The oldest organization the user owns that is not being deleted, where their own Spaces live. */
export async function ownedOrganizationId(
  db: Pick<PrismaClient, "member">,
  userId: string,
): Promise<string> {
  const memberships = await db.member.findMany({
    where: {
      userId,
      organization: LIVE_ORGANIZATION,
    },
    select: { organizationId: true, role: true },
    orderBy: { createdAt: "asc" },
  });
  const owned = memberships.find((membership) => isOwnerRole(membership.role));
  if (!owned) throw new IsolationError();
  return owned.organizationId;
}

/**
 * The organization this person's work in a Space belongs to: the Space's own, or for a guest
 * their own oldest organization.
 */
export async function organizationForMember(
  prisma: PrismaClient,
  input: { spaceId: string; userId: string },
): Promise<{ organizationId: string; isOwner: boolean } | null> {
  const space = await prisma.space.findUnique({
    where: { id: input.spaceId },
    select: { organizationId: true },
  });
  if (!space) return null;
  const member = await prisma.member.findUnique({
    where: {
      organizationId_userId: { organizationId: space.organizationId, userId: input.userId },
    },
    select: { role: true },
  });
  if (!member) return null;
  if (member.role === GUEST_ROLE) {
    return { organizationId: await ownedOrganizationId(prisma, input.userId), isOwner: true };
  }
  return { organizationId: space.organizationId, isOwner: isOwnerRole(member.role) };
}

/** Better Auth stores roles as a comma-separated list. */
export function isOwnerRole(role: string): boolean {
  return role
    .split(",")
    .map((value) => value.trim())
    .includes("owner");
}
