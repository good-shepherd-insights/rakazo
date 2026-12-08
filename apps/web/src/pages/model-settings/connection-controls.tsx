import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Input, OptionSelect } from "@rakazo/ui-web";
import type { ModelSettingsState } from "./use-model-settings";

export function ConnectionControls({
  apiKey,
  busy,
  connectKey,
  credential,
  modelId,
  modelsForProvider,
  setModelId,
  pending,
  selectionRevisionRef,
  setApiKey,
}: Pick<
  ModelSettingsState,
  | "apiKey"
  | "busy"
  | "connectKey"
  | "credential"
  | "modelId"
  | "modelsForProvider"
  | "setModelId"
  | "pending"
  | "selectionRevisionRef"
  | "setApiKey"
>) {
  const { t } = useLingui();
  // A provider's listed models; a typed id is entered in the field "Other model…" opens.
  const listedModels = modelsForProvider.filter((entry) => !entry.placeholder);
  return (
    <div className="mt-5 first:mt-0">
      <label className="block text-body text-muted-foreground" htmlFor="model-api-key">
        {credential?.hasKey ? <Trans>Replace API key</Trans> : <Trans>API key</Trans>}
        <Input
          id="model-api-key"
          value={apiKey}
          onChange={(event) => setApiKey(event.target.value)}
          placeholder={credential?.hasKey ? t`Paste a replacement key` : "sk-…"}
          type="password"
          autoComplete="new-password"
          size="lg"
          className="mt-2 text-foreground"
        />
      </label>
      {!credential && modelsForProvider.length ? (
        <label className="mt-4 block text-body text-muted-foreground" htmlFor="connection-model">
          <Trans>Model</Trans>
          {listedModels.some((entry) => entry.id === modelId) ? (
            <OptionSelect
              id="connection-model"
              aria-label={t`Model`}
              options={[
                ...listedModels.map((entry) => ({ value: entry.id, label: entry.label })),
                { value: "", label: t`Other model…` },
              ]}
              value={modelId}
              onValueChange={(value) => {
                selectionRevisionRef.current += 1;
                setModelId(value);
              }}
              disabled={busy}
              size="lg"
              className="mt-2 text-foreground"
            />
          ) : (
            <Input
              id="connection-model"
              aria-label={t`Model id`}
              value={modelId}
              onChange={(event) => {
                selectionRevisionRef.current += 1;
                setModelId(event.target.value.trim());
              }}
              placeholder="exact-model-id"
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              size="lg"
              className="mt-2 text-foreground"
            />
          )}
        </label>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={busy || apiKey.trim().length < 8}
          onClick={() => void connectKey()}
        >
          {pending === "connect" ? (
            <Trans>Saving…</Trans>
          ) : credential?.hasKey ? (
            <Trans>Replace API key</Trans>
          ) : (
            <Trans>Connect API key</Trans>
          )}
        </Button>
      </div>
    </div>
  );
}
