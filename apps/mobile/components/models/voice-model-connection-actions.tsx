import { useLingui } from "@lingui/react/macro";
import type { VoiceCatalogEntry } from "@rakazo/contracts";
import { NativeActionButton } from "../native/native-action-button";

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
  return choices.map(({ id, label }) => (
    <NativeActionButton
      key={id}
      disabled={disabled}
      prominence={choices.length === 1 && !linked ? "primary" : "secondary"}
      label={t`Use ${label}`}
      onPress={() => void onChoose(id)}
    />
  ));
}
