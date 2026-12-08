import { useLingui } from "@lingui/react/macro";
import type { VoiceCatalogEntry } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";

export function VoiceModelConnectionActions({
  choices,
  linked,
  disabled,
  onChoose,
}: {
  choices: NonNullable<VoiceCatalogEntry["modelConnections"]>;
  linked: boolean;
  disabled: boolean;
  onChoose: (credentialId: string) => Promise<boolean>;
}) {
  const { t } = useLingui();
  if (!choices.length) return null;
  return (
    <div className="mt-5 flex flex-wrap items-center gap-2">
      {choices.map(({ id, label }) => (
        <Button
          key={id}
          type="button"
          variant={choices.length === 1 && !linked ? "default" : "outline"}
          disabled={disabled}
          onClick={() => void onChoose(id)}
        >
          {t`Use ${label}`}
        </Button>
      ))}
    </div>
  );
}
