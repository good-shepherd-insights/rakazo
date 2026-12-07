import type { Result, Sources } from "../../app.contract.d.ts";
import { ApiError, rethrowBake, rpc } from "../api/client.ts";

type Preview = Result<"spaceInvite">;

// An invite names its own Space, so a remembered one that is no longer available must not send the
// request through the Space it names and away from the invite.
const NO_SPACE = { space: null } as const;

/** The server refusing the request: used, expired or unknown, or meant for another address. */
function refused(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status >= 400 && error.status < 500;
}

function failure(error: unknown): string {
  rethrowBake(error);
  return error instanceof ApiError ? error.message : "Something went wrong. Try again.";
}

const NO_PREVIEW: Preview = { state: "", name: "", inviter: "", spaceId: "", message: "" };

/** Accepts an invite, answering the Space it opens, or whether the server refused it and why. */
async function joined(
  work: () => Promise<{ spaceId: string }>,
  reason: (error: ApiError) => string,
): Promise<Result<"acceptSpaceInvite">> {
  try {
    const { spaceId } = await work();
    return { error: "", refused: false, spaceId };
  } catch (error) {
    if (refused(error)) return { error: reason(error), refused: true, spaceId: "" };
    return { error: failure(error), refused: false, spaceId: "" };
  }
}

// Only "not found" means an invitation is gone; any other refusal says why in its own words.
const invitationReason = (error: ApiError) => (error.status === 404 ? "" : error.message);

/** Where a pasted invite or invitation link opens in the app, "" for none of them. */
export function invitePath(text: string): string {
  let url: URL;
  try {
    url = new URL(text.trim(), "app:/");
  } catch {
    return "";
  }
  // The app's own scheme reads its first segment as the host: rakazo-exact://invite/abc.
  const path =
    url.protocol.startsWith("http") || url.protocol === "app:"
      ? url.pathname
      : `/${url.host}${url.pathname}`;
  const [kind, value = "", ...rest] = path.split("/").filter(Boolean);
  if (rest.length > 0) return "";
  if ((kind === "invite" || kind === "join") && value)
    return `/${kind}/${encodeURIComponent(value)}`;
  return "";
}

export const inviteSources: Pick<
  Sources,
  | "spaceInvite"
  | "acceptSpaceInvite"
  | "organizationInvitation"
  | "acceptOrganizationInvitation"
  | "openInviteLink"
> = {
  spaceInvite: async ([token], store) => {
    try {
      const preview = await rpc(store, "spaces/invites/preview", { token }, NO_SPACE);
      return {
        state: preview.alreadyMember ? "member" : "ready",
        name: preview.spaceName,
        inviter: preview.inviterName,
        spaceId: preview.spaceId,
        message: "",
      };
    } catch (error) {
      if (refused(error))
        return { ...NO_PREVIEW, state: "refused", message: invitationReason(error) };
      return { ...NO_PREVIEW, state: "failed", message: failure(error) };
    }
  },

  acceptSpaceInvite: ([token], store) =>
    joined(() => rpc(store, "spaces/invites/accept", { token }, NO_SPACE), invitationReason),

  organizationInvitation: async ([invitationId], store) => {
    try {
      const preview = await rpc(
        store,
        "organizations/invitations/preview",
        { invitationId },
        NO_SPACE,
      );
      return {
        state: "ready",
        name: preview.organizationName,
        inviter: preview.inviterName,
        spaceId: "",
        message: "",
      };
    } catch (error) {
      if (refused(error))
        return { ...NO_PREVIEW, state: "refused", message: invitationReason(error) };
      return { ...NO_PREVIEW, state: "failed", message: failure(error) };
    }
  },

  acceptOrganizationInvitation: ([invitationId], store) =>
    joined(
      () => rpc(store, "organizations/invitations/accept", { invitationId }, NO_SPACE),
      invitationReason,
    ),

  openInviteLink: async ([text]) => {
    const path = invitePath(text);
    return { error: path ? "" : "Paste an invite link.", path };
  },
};
