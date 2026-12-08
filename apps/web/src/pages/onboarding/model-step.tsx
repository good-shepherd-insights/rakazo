import { Trans, useLingui } from "@lingui/react/macro";
import {
  Button,
  Input,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@rakazo/ui-web";
import type { OnboardingModel } from "./use-onboarding-model";

/** The select value that opens the model id field. */
const OTHER_MODEL = "__other__";

export function ModelStep({ model, fieldId }: { model: OnboardingModel; fieldId: string }) {
  const { t } = useLingui();
  const {
    apiKey,
    canSaveModel,
    chooseProvider,
    error,
    modelId,
    modelItems,
    modelsForProvider,
    provider,
    providerItems,
    providerOptions,
    providerValue,
    saveModel,
    setModelId,
    setApiKey,
  } = model;
  // A provider's listed models; a typed id is entered in the field "Other model…" opens.
  const listedModels = modelsForProvider.filter((entry) => !entry.placeholder);

  return (
    <div>
      <h1 className="text-display font-medium text-foreground">
        <Trans>Connect a model</Trans>
      </h1>
      <div className="mt-8 block text-body font-medium text-foreground">
        <span>
          <Trans>Provider</Trans>
        </span>
        <Select
          value={providerValue}
          onValueChange={(value) => {
            if (typeof value !== "string" || !value) return;
            chooseProvider(value);
          }}
          items={providerItems}
        >
          <SelectTrigger aria-label={t`Provider`} className="mt-2 w-full">
            <SelectValue placeholder={t`Choose a provider`} />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {providerOptions.main.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectGroup>
            {providerOptions.main.length && providerOptions.rest.length ? (
              <SelectSeparator />
            ) : null}
            <SelectGroup>
              {providerOptions.rest.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </div>
      {provider ? (
        <>
          <label
            htmlFor={`${fieldId}-api-key`}
            className="mt-4 block text-body font-medium text-foreground"
          >
            <Trans>API key</Trans>
            <Input
              id={`${fieldId}-api-key`}
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder="sk-…"
              type="password"
              autoComplete="new-password"
              className="mt-2"
            />
          </label>
          {modelsForProvider.length ? (
            <div className="mt-6 block text-body text-foreground">
              <span className="font-medium">
                <Trans>Model</Trans>
              </span>
              {listedModels.some((entry) => entry.id === modelId) ? (
                <Select
                  value={modelId}
                  onValueChange={(value) => {
                    if (typeof value !== "string" || value === modelId) return;
                    setModelId(value === OTHER_MODEL ? "" : value);
                  }}
                  items={[...modelItems, { value: OTHER_MODEL, label: t`Other model…` }]}
                >
                  <SelectTrigger aria-label={t`Model`} className="mt-2 w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {listedModels.map((entry) => (
                        <SelectItem key={`${entry.provider}:${entry.id}`} value={entry.id}>
                          {entry.label}
                        </SelectItem>
                      ))}
                      <SelectItem value={OTHER_MODEL}>
                        <Trans>Other model…</Trans>
                      </SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              ) : (
                <Input
                  aria-label={t`Model id`}
                  value={modelId}
                  onChange={(event) => {
                    setModelId(event.target.value.trim());
                  }}
                  placeholder="exact-model-id"
                  autoComplete="off"
                  spellCheck={false}
                  size="lg"
                  className="mt-2 text-foreground"
                />
              )}
            </div>
          ) : null}
        </>
      ) : null}
      {error ? <p className="mt-3 text-body text-destructive">{error}</p> : null}
      <Button className="mt-6" disabled={!canSaveModel} onClick={() => void saveModel()}>
        <Trans>Continue</Trans>
      </Button>
    </div>
  );
}
