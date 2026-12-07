import { Trans, useLingui } from "@lingui/react/macro";
import type { ComputerSize, ComputerSizeSetting, SettingsScope } from "@rakazo/contracts";
import {
  applySavedComputerSize,
  computerSizeOptions,
  pickComputerSize,
  SAME_AS_ACCOUNT_SIZE,
} from "@rakazo/contracts";
import { writeSaved } from "@rakazo/core/query";
import { computerSizeLabel } from "@rakazo/i18n/computer-usage";
import { Button, OptionSelect } from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { SettingsRow } from "../settings/SettingsRows";

export function useCloudComputers(scope: SettingsScope = "account") {
  return useQuery(useSpaceQueries().cloudComputers.size.get.queryOptions({ input: { scope } }));
}

/**
 * The size the user's bots' computers start at, in every Space that sets none of its own: a row
 * for the parent's group.
 */
export function CloudComputerSizes() {
  const { data, error, isFetching, refetch } = useCloudComputers();
  if (!data && error) {
    return (
      <SettingsRow
        label={
          <p className="text-destructive" role="alert">
            <Trans>Could not load</Trans>
          </p>
        }
        control={
          <Button
            variant="secondary"
            size="sm"
            disabled={isFetching}
            onClick={() => void refetch()}
          >
            <Trans>Retry</Trans>
          </Button>
        }
      />
    );
  }
  if (!data) return null;
  return <ComputerSizeRow scope="account" setting={data} />;
}

/**
 * The size row for the account, under its cloud computer's provider, or for the bound Space,
 * where it follows the account until changed. Place it in a `SettingsGroup`.
 */
export function ComputerSizeRow({
  scope,
  setting,
}: {
  scope: SettingsScope;
  setting: ComputerSizeSetting;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const [changed, setChanged] = useState(false);
  const change = useSave({
    stale: [queries.cloudComputers.size.key()],
    save: async (size: ComputerSize | null, rpc) => {
      const saved = await rpc.cloudComputers.size.set({ scope, size });
      await writeSaved(
        queryClient,
        queries.cloudComputers.size.get.queryKey({ input: { scope } }),
        (current) => applySavedComputerSize(current, size),
      );
      return saved;
    },
    onSaved: () => setChanged(true),
  });
  // A pending return to "Same as yours" saves null, which shows as that choice right away.
  const shown = change.pending ? (change.input ?? null) : setting.size;
  const sameAsAccount = t`Same as yours`;
  // Beside the provider the account row needs no more; a Space's settings name the computer.
  const label = scope === "account" ? t`Size` : t`Computer size`;

  return (
    <SettingsRow
      label={<p>{label}</p>}
      control={
        setting.canManage ? (
          <OptionSelect
            className="w-56"
            aria-label={label}
            data-testid={`computer-size-${scope}`}
            value={shown ?? SAME_AS_ACCOUNT_SIZE}
            options={computerSizeOptions(scope).map((value) => ({
              value,
              label: value === SAME_AS_ACCOUNT_SIZE ? sameAsAccount : computerSizeLabel(value),
            }))}
            disabled={change.pending}
            onValueChange={(value) => {
              change.reset();
              setChanged(false);
              const pick = pickComputerSize(value, setting);
              if (pick.kind === "save") change.run(pick.size);
            }}
          />
        ) : (
          <span className="text-body text-muted-foreground">
            {setting.size ? computerSizeLabel(setting.size) : sameAsAccount}
          </span>
        )
      }
    >
      {changed ? (
        <p className="mt-2 text-body-sm text-muted-foreground" role="status">
          <Trans>Applies on next start.</Trans>
        </p>
      ) : null}
      {change.error ? (
        <p className="mt-2 text-body-sm text-destructive" role="alert">
          <Trans>Could not change computer size</Trans>
        </p>
      ) : null}
    </SettingsRow>
  );
}
