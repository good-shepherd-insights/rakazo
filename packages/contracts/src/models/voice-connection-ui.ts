import type { VoiceCatalogEntry, VoiceCredential } from "./voice.js";
import { MIN_VOICE_API_KEY_LENGTH } from "./voice.js";

const CONNECTION_FIELDS = ["speechModel"] as const;

export type VoiceDraftField = "voiceId" | (typeof CONNECTION_FIELDS)[number];
type VoiceConnectionDraft = Record<(typeof CONNECTION_FIELDS)[number], string | undefined>;

export function remainingVoiceDraftEdits(
  edited: ReadonlySet<VoiceDraftField>,
  sent: VoiceConnectionDraft,
  current: VoiceConnectionDraft,
): Set<VoiceDraftField> {
  const remaining = new Set(edited);
  for (const field of CONNECTION_FIELDS) {
    if (current[field] === sent[field]) remaining.delete(field);
  }
  return remaining;
}

/** Offers a Models connection and omits the connection that already serves voice. */
export function voiceConnectionForm(input: {
  entry: Pick<VoiceCatalogEntry, "id" | "keyless" | "modelConnections"> | undefined;
  credential: Pick<VoiceCredential, "hasKey" | "modelCredentialId"> | undefined;
  apiKey: string;
}): {
  linked: boolean;
  /** The key form can be sent. */
  canConnect: boolean;
  minKeyLength: number;
  modelConnections: { id: string; label: string }[];
} {
  const typedKey = input.apiKey.trim();
  const minKeyLength = input.entry?.keyless ? 0 : MIN_VOICE_API_KEY_LENGTH;
  const canConnect = Boolean(input.entry?.keyless) || typedKey.length >= minKeyLength;
  const choices = input.entry?.modelConnections ?? [];
  const bound = input.credential?.modelCredentialId;
  const linked =
    input.credential?.hasKey === false &&
    (bound ? choices.some((choice) => choice.id === bound) : choices.length > 0);
  let modelConnections = choices;
  if (linked && bound) modelConnections = choices.filter((choice) => choice.id !== bound);
  // A legacy link uses the preferred connection, so offer explicit choices if there are several.
  if (linked && !bound && choices.length === 1) modelConnections = [];
  return {
    linked,
    canConnect,
    minKeyLength,
    modelConnections,
  };
}

export function selectVoiceProvider(
  catalog: VoiceCatalogEntry[],
  ...preferred: (string | null | undefined)[]
): string {
  return preferred.find((id) => catalog.some((entry) => entry.id === id)) ?? catalog[0]?.id ?? "";
}

/** Open Voice settings can be refreshed again before a previous read has settled. */
export function observeVoiceSettingsRead(
  read: Promise<void>,
  options: {
    isCurrent: () => boolean;
    isCancelled: (error: unknown) => boolean;
    bestEffort: (label: string, attempt: Promise<unknown>) => Promise<unknown>;
    onError: (error: unknown) => void;
    onSettled: () => void;
  },
): void {
  void read
    .catch((error: unknown) => {
      if (options.isCancelled(error)) return;
      if (options.isCurrent()) options.onError(error);
      else return options.bestEffort("read superseded voice settings", Promise.reject(error));
    })
    .finally(() => {
      if (options.isCurrent()) options.onSettled();
    });
}
