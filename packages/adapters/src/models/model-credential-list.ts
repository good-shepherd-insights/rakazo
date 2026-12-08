import type { SecretStore } from "@rakazo/adapter-kit";
import type { Actor, ModelCredential } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { comparePreferenceOrder, newestModelCredentialOrder } from "@rakazo/db";
import { modelCredentialDto } from "./model-connect.js";
import { modelProviderAllowed, modelProviderAllowlist } from "./model-provider-allowlist.js";
import { resolveMemberMainModel } from "./model-roles.js";
import { loadStoredModelSecret } from "./model-selection.js";

/**
 * The member's model connections, newest first, as every model picker reads them. With
 * `showMainModel`, the connection running the member's main model shows that model, as apps
 * display it. With `runnable`, only connections a run could use are listed: an allowed provider
 * whose secret loads. A secret store outage propagates; otherwise an unreadable secret lists its
 * connection without its key.
 */
export async function listModelCredentials(
  deps: { prisma: PrismaClient; secretStore: Pick<SecretStore, "load"> },
  actor: Pick<Actor, "userId" | "spaceId">,
  { showMainModel = false, runnable = false }: { showMainModel?: boolean; runnable?: boolean } = {},
): Promise<ModelCredential[]> {
  const [allRows, main] = await Promise.all([
    deps.prisma.userModelCredential.findMany({
      where: { userId: actor.userId },
      include: { userPreferences: { where: { userId: actor.userId } } },
      orderBy: newestModelCredentialOrder,
    }),
    showMainModel ? resolveMemberMainModel(deps, actor) : null,
  ]);
  const allowlist = modelProviderAllowlist();
  const rows = runnable
    ? allRows.filter((row) => modelProviderAllowed(allowlist, row.provider))
    : allRows;
  const preferenceRanks = new Map(
    rows
      .flatMap((row) => row.userPreferences)
      .sort(comparePreferenceOrder)
      .map((preference, index) => [preference.credentialId, index]),
  );
  const listed = await Promise.all(
    rows.map(async ({ userPreferences, ...row }) => {
      const preference = userPreferences[0];
      const own = {
        ...row,
        defaultModel: preference?.modelId ?? null,
      };
      const runsMain = main?.credential && main.credential.id === row.id;
      const dto = (plaintext?: string) => {
        const listed = modelCredentialDto(own, plaintext);
        // The connection running the main model shows that model, as apps read it.
        const shown = runsMain
          ? modelCredentialDto(
              {
                ...row,
                isDefault: true,
                defaultModel: main.modelId,
              },
              plaintext,
            )
          : listed;
        return {
          ...shown,
          ...(preference ? { preferenceRank: preferenceRanks.get(preference.credentialId) } : {}),
        };
      };
      const unreadable = runnable ? null : dto();
      const secret = await loadStoredModelSecret(
        deps.prisma,
        deps.secretStore,
        actor.userId,
        row.secretId,
      );
      return secret.status === "loaded" ? dto(secret.plaintext) : unreadable;
    }),
  );
  // A connection waiting to be signed in again cannot run anything until it is.
  return listed.filter(
    (credential): credential is NonNullable<typeof credential> =>
      credential !== null && !(runnable && credential.reconnectRequired),
  );
}
