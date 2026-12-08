import type { ReactNode } from "react";
import { SettingsPageHeader } from "../../components/settings/SettingsPageHeader";

/** One connection: its own settings. */
export function ProviderPage({
  title,
  connection,
  footer,
  onBack,
}: {
  title: string;
  /** The connection's sign-in or key controls. */
  connection: ReactNode;
  /** Rename and disconnect, after everything else. */
  footer: ReactNode;
  onBack: () => void;
}) {
  return (
    <div data-testid="model-provider-page">
      <div className="mb-6">
        <SettingsPageHeader title={title} onBack={onBack} />
      </div>
      {connection}
      {footer}
    </div>
  );
}
