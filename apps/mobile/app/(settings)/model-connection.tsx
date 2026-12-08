import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { modelConnectionNames, providerDisplayName } from "@rakazo/contracts";
import {
  connectionFormModelId,
  modelConnectRequest,
  sanitizeModelConnectionError,
} from "@rakazo/core";
import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useMemo, useRef, useState } from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Keyboard,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { DisclosureRow } from "../../components/models/model-connection-fields";
import { createModelsStyles } from "../../components/models/model-connection-styles";
import { NativeActionButton } from "../../components/native/native-action-button";
import { MenuPicker } from "../../components/ui/menu-picker";
import type { MobileMe, MobileModel, MobileModelCredential } from "../../lib/api/mobile-types";
import { errorText } from "../../lib/api/user-error";
import {
  MODEL_CONNECT_TIMEOUT_MS,
  modelConnectionRequest,
} from "../../lib/models/model-connection-request";
import { useConfirmModelDisconnect } from "../../lib/models/model-disconnect";
import { analyticsClient } from "../../lib/native/analytics-surface";
import { native, useThemedStyles } from "../../lib/native/native";
import { useScreenHeader } from "../../lib/navigation/screen-header";
import { ACCOUNT_SETTINGS, settingsRpc } from "../../lib/query/settings-target";

type ModelSelection = {
  modelId?: string;
};

type FeedbackAnchor = "model" | "connection";

/** Connects or manages one provider for the model list that opened it. */
export default function ModelConnection() {
  const styles = useThemedStyles(createModelsStyles);
  const router = useRouter();
  const { requestId = "" } = useLocalSearchParams<{ requestId?: string }>();
  const [request] = useState(() => modelConnectionRequest(requestId));
  const makeDefault = request?.makeDefault ?? false;
  const target = request?.target ?? ACCOUNT_SETTINGS;
  // A Space's override connects through that Space, where makeDefault and sign-in apply.
  const rpc = useMemo(() => settingsRpc(target), [target]);
  // A new connection is managed by its id once it is saved, so later saves update it.
  const [credentialId, setCredentialId] = useState(request?.credentialId ?? null);
  const credentialIdRef = useRef(credentialId);
  const confirmModelDisconnect = useConfirmModelDisconnect();
  credentialIdRef.current = credentialId;
  const { t } = useLingui();
  const [catalog, setCatalog] = useState<MobileModel[]>([]);
  const [credentials, setCredentials] = useState<MobileModelCredential[]>([]);
  const [me, setMe] = useState<MobileMe | null>(null);
  const provider = request?.provider ?? "";
  // The provider whose optional personal-key form is open.
  const [ownKeyProvider, setOwnKeyProvider] = useState<string | null>(null);
  const [modelId, setModelId] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<"connect" | "disconnect" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const credential = credentials.find((entry) => entry.id === credentialId);
  const meRef = useRef<MobileMe | null>(null);
  meRef.current = me;
  const [feedbackAnchor, setFeedbackAnchor] = useState<FeedbackAnchor>("connection");

  function publishFeedback(
    anchor: FeedbackAnchor,
    next: { error?: string | null; notice?: string | null },
  ) {
    const nextError = next.error ?? null;
    setFeedbackAnchor(anchor);
    setError(nextError);
    setSavedNotice(next.notice ?? null);
    const message = nextError ?? next.notice ?? null;
    // VoiceOver keeps focus on the tapped button, so speak the result from here.
    if (message) AccessibilityInfo.announceForAccessibility(message);
  }

  function clearFeedback() {
    setFeedbackAnchor("connection");
    setError(null);
    setSavedNotice(null);
  }

  const loadGeneration = useRef(0);

  const load = useCallback(
    async (preferred: ModelSelection = {}) => {
      if (!request) throw new Error(t`Could not load model settings`);
      const generation = ++loadGeneration.current;
      setError(null);
      const [nextMe, nextCatalog, nextCredentials] = await Promise.all([
        rpc("me"),
        rpc("models/list"),
        rpc("models/credentials"),
      ]);
      if (generation !== loadGeneration.current) return nextMe;
      const nextProvider = request.provider;
      const nextCredential = nextCredentials.find((entry) => entry.id === credentialIdRef.current);
      const nextModel = connectionFormModelId({
        catalog: nextCatalog,
        provider: nextProvider,
        credential: nextCredential,
        defaults: nextMe,
        current: preferred.modelId,
      });
      meRef.current = nextMe;
      setMe(nextMe);
      setCatalog(nextCatalog);
      setCredentials(nextCredentials);
      setModelId(nextModel);
      return nextMe;
    },
    [request, rpc, t],
  );

  function adoptSavedCredential(saved: MobileModelCredential) {
    ++loadGeneration.current;
    setCredentials((current) => [...current.filter((entry) => entry.id !== saved.id), saved]);
  }

  const modelsForProvider = catalog.filter((entry) => entry.provider === provider);
  const selected = modelsForProvider.find((entry) => entry.id === modelId) ?? modelsForProvider[0];
  useFocusEffect(
    useCallback(() => {
      let active = true;
      const pendingLoad = load();
      const generation = loadGeneration.current;
      const isCurrent = () => active && generation === loadGeneration.current;
      void pendingLoad
        .catch((err: unknown) => {
          if (isCurrent()) {
            publishFeedback("connection", {
              error: errorText(err, t`Could not load model settings`),
            });
          }
        })
        .finally(() => {
          if (isCurrent()) setLoading(false);
        });
      return () => {
        active = false;
      };
    }, [load]),
  );

  const selectedEntry = selected ?? { provider, providerName: "" };
  const selectedProviderLabel = credential
    ? modelConnectionNames(selectedEntry, credential).connectionName
    : providerDisplayName(selectedEntry);
  useScreenHeader({ title: selectedProviderLabel || undefined });
  const busy = pending !== null;

  function updateApiKey(nextApiKey: string) {
    setApiKey(nextApiKey);
    clearFeedback();
  }

  function connectionErrorText(err: unknown, fallback: string): string {
    return sanitizeModelConnectionError(errorText(err, fallback), [apiKey]);
  }

  async function disconnectCredential() {
    if (!selected || !credential) return;
    clearFeedback();
    setPending("disconnect");
    try {
      await rpc("models/disconnect", { provider: selected.provider, credentialId: credential.id });
      publishFeedback("connection", {
        notice: t`Disconnected ${ph({ provider: selectedProviderLabel })}.`,
      });
      router.back();
    } catch (err) {
      publishFeedback("connection", {
        error: errorText(err, t`Could not disconnect this provider`),
      });
    } finally {
      setPending(null);
    }
  }

  async function connectKey() {
    if (!selected) return;
    const connect = modelConnectRequest({
      form: { apiKey, modelId },
      selected,
      credentialId: credentialIdRef.current,
      makeDefault: { makeDefault, scope: target.scope },
    });
    if (connect.status === "incomplete") return;
    Keyboard.dismiss();
    clearFeedback();
    const { activeModelId } = connect;
    setPending("connect");
    try {
      const saved = await rpc(
        "models/connect",
        { ...connect.input, ...analyticsClient() },
        { timeoutMs: MODEL_CONNECT_TIMEOUT_MS },
      );
      adoptSavedCredential(saved);
      credentialIdRef.current = saved.id;
      setCredentialId(saved.id);
      setApiKey("");
      let refreshGeneration = loadGeneration.current;
      try {
        if (await finishSaved(activeModelId, saved.id)) return;
        const refresh = load({ modelId });
        refreshGeneration = loadGeneration.current;
        await refresh;
        if (refreshGeneration !== loadGeneration.current) return;
        publishFeedback("connection", { notice: t`Saved.` });
      } catch (err) {
        if (refreshGeneration !== loadGeneration.current) return;
        publishFeedback("connection", {
          error: errorText(err, t`Could not load model settings`),
        });
      }
    } catch (err) {
      publishFeedback("connection", {
        error: connectionErrorText(err, t`Could not connect this provider`),
      });
    } finally {
      setPending(null);
    }
  }

  /** A connect started from a picker continues in that slot's picker for this connection. */
  async function finishConnecting(
    connectedModelId: string,
    connectedCredentialId: string,
  ): Promise<boolean> {
    if (!request?.onConnected || !connectedModelId) return false;
    const next = await request.onConnected({
      provider,
      modelId: connectedModelId,
      credentialId: connectedCredentialId,
    });
    if (next) router.replace(next);
    else router.back();
    return true;
  }

  /** A connection saved for another screen, by sign-in or key, continues there. */
  async function finishSaved(
    connectedModelId: string,
    connectedCredentialId: string,
  ): Promise<boolean> {
    if (!request?.onSaved) return finishConnecting(connectedModelId, connectedCredentialId);
    if (modelConnectionRequest(requestId) !== request) return true;
    request.onSaved(connectedCredentialId);
    router.back();
    return true;
  }

  const feedback = error ? (
    <Text style={styles.error}>{error}</Text>
  ) : savedNotice ? (
    <Text style={styles.secondary}>{savedNotice}</Text>
  ) : null;

  const serverCredentialsNote = (
    <Text style={styles.secondary}>
      {t`Uses this server's own ${ph({ source: me?.hostCredentialSource ?? "" })} credentials to access ${ph({ provider: selected?.providerName ?? provider })}.`}
    </Text>
  );

  const catalogConnectionControls = selected ? (
    <>
      <View style={styles.keySection}>
        <>
          <Text style={styles.sectionTitle}>{t`API key`}</Text>
          <TextInput
            accessibilityLabel={t`API key`}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            editable={!busy}
            importantForAutofill="no"
            onChangeText={updateApiKey}
            placeholder={credential?.hasKey ? t`Paste a replacement key` : t`sk-…`}
            placeholderTextColor={native.tertiaryLabel}
            secureTextEntry
            style={styles.keyInput}
            textContentType="none"
            value={apiKey}
          />
        </>
        {!credential && modelsForProvider.length ? (
          <MenuPicker
            label={t`Model`}
            choices={modelsForProvider.map((entry) => ({ key: entry.id, label: entry.label }))}
            value={modelId}
            onChange={setModelId}
            disabled={busy}
            plain
          />
        ) : null}
        <NativeActionButton
          disabled={busy || apiKey.trim().length < 8}
          label={
            pending === "connect" && feedbackAnchor === "connection"
              ? t`Saving…`
              : credential
                ? t`Replace API key`
                : t`Connect API key`
          }
          onPress={() => void connectKey()}
          prominence={credential ? "secondary" : "primary"}
          style={{ marginTop: 12 }}
        />
      </View>
    </>
  ) : null;

  const disconnectButton = credential ? (
    <View style={styles.statusRow}>
      <NativeActionButton
        disabled={busy}
        fill={false}
        label={pending === "disconnect" ? t`Disconnecting…` : t`Disconnect`}
        onPress={() => {
          void confirmModelDisconnect(
            selectedProviderLabel,
            credential,
            () => void disconnectCredential(),
          );
        }}
        prominence="destructive"
        variant="text"
      />
    </View>
  ) : null;
  if (loading && catalog.length === 0) {
    return (
      <SafeAreaView edges={["bottom"]} style={[styles.screen, styles.centered]}>
        <ActivityIndicator color={native.secondaryLabel} />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView edges={["bottom"]} style={styles.screen}>
      <ScrollView
        contentContainerStyle={styles.content}
        contentInsetAdjustmentBehavior="automatic"
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
      >
        {selected ? (
          credential ? (
            <>
              {provider === me?.hostCredentialProvider ? serverCredentialsNote : null}
              {catalogConnectionControls}
              {feedbackAnchor === "connection" ? feedback : null}
              {disconnectButton}
            </>
          ) : provider === me?.hostCredentialProvider ? (
            <>
              {serverCredentialsNote}
              <DisclosureRow
                label={t`Use your own key`}
                expanded={ownKeyProvider === provider}
                onPress={() =>
                  setOwnKeyProvider((current) => (current === provider ? null : provider))
                }
              />
              {ownKeyProvider === provider ? (
                <>
                  {catalogConnectionControls}
                  {feedback}
                </>
              ) : null}
            </>
          ) : (
            <>
              {catalogConnectionControls}
              {feedback}
            </>
          )
        ) : (
          feedback
        )}
      </ScrollView>
    </SafeAreaView>
  );
}
