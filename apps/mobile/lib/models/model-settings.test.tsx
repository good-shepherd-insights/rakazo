// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import type {
  MediaModelsView,
  ModelCatalogEntry,
  ModelCredential,
  ModelRoleView,
} from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { notifyManager } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act, createElement, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { Alert } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Models from "../../app/(settings)/models";
import { queryClient } from "../query/query";
import { modelPickerRequest } from "./model-picker-selection";

const { push, back, replace, params, rpcCalls, saved, pinnedTo, focus } = vi.hoisted(() => ({
  focus: { on: true },
  /** What a request pinned to a Space carries: its server, its session and the Space's header. */
  pinnedTo: (spaceId: string) => ({
    apiBase: "https://app.example.test",
    sessionGeneration: 1,
    headers: { "x-rakazo-space-id": spaceId },
  }),
  push: vi.fn(),
  back: vi.fn(),
  replace: vi.fn(),
  params: {} as { requestId?: string; spaceId?: string },
  rpcCalls: [] as [
    string,
    unknown,
    { requestContext?: { headers: object }; timeoutMs?: number }?,
  ][],
  saved: {
    hasKey: false,
    label: "Fixture",
    held: null as Promise<void> | null,
    failMe: false,
    bots: [] as {
      id: string;
      name: string;
      modelProvider: string | null;
      modelId: string | null;
    }[],
    failBotList: false,
    roleCatalog: [] as ModelCatalogEntry[],
    roleSettings: { primary: null, backups: [] } as ModelRoleView,
    extraCredentials: [] as ModelCredential[],
    media: {
      image: { options: [], selected: null },
      video: { options: [], selected: null },
    } as MediaModelsView,
    // A failed save either keeps the bot's own model or finds it already cleared elsewhere.
    failBotUpdates: {} as Record<string, "kept" | "changed elsewhere">,
    needsModel: false,
    /** Procedures that answer with a failure. */
    failing: [] as string[],
    organization: {
      connections: [] as { id: string; provider: string; modelId: string; label: string }[],
      selectedId: null as string | null,
      canManage: false,
    },
    /** Settings the Space keeps its own copy of. */
    overrides: [] as string[],
  },
}));
const settingsRouter = { push, back, replace };

vi.mock("../platform/app-version", () => ({ analyticsAppVersion: () => undefined }));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("../api/api", () => ({
  currentApiBase: () => "https://app.example.test",
  captureApiRequestContext: async (spaceId = "space-fixture") => pinnedTo(spaceId),
  selectedSpaceId: () => "space-fixture",
  rpc: async (
    procedure: string,
    input?: unknown,
    options?: { requestContext?: { headers: object }; timeoutMs?: number },
  ) => {
    rpcCalls.push([procedure, input, options]);
    if (saved.held) await saved.held;
    if (saved.failing.includes(procedure)) throw new Error("offline");
    if (saved.failMe && procedure === "me") throw new Error("offline");
    if (procedure === "me")
      return {
        userId: "user-fixture",
        spaceId: "space-fixture",
        defaultProvider: "deepseek",
        defaultModel: "model-fixture",
        needsModel: saved.needsModel,
      };
    if (procedure === "models/role") return saved.roleSettings;
    if (procedure === "models/media") return saved.media;
    if (procedure === "models/setMedia") {
      const { role, credentialId, modelId } = input as {
        role: "image" | "video";
        credentialId: string;
        modelId: string;
      };
      saved.media = {
        ...saved.media,
        [role]: { ...saved.media[role], selected: { credentialId, modelId } },
      };
      return saved.media;
    }
    if (procedure === "models/setRole") {
      const {
        role,
        scope: _scope,
        expectedUserId: _user,
        ...patch
      } = input as ModelRoleView & { role: string; scope: string; expectedUserId: string };
      // Choosing a main model replaces the organization model, as the server does.
      if (role === "main" && "primary" in patch) saved.organization.selectedId = null;
      saved.roleSettings = { ...saved.roleSettings, ...patch };
      return saved.roleSettings;
    }
    if (procedure === "bots/list") {
      if (saved.failBotList) throw new Error("offline");
      return saved.bots;
    }
    if (procedure === "bots/update") {
      const { botId } = input as { botId: string };
      const failure = saved.failBotUpdates[botId];
      if (failure !== "kept")
        saved.bots = saved.bots.map((bot) =>
          bot.id === botId ? { ...bot, modelProvider: null, modelId: null } : bot,
        );
      if (failure) throw new Error("offline");
      return {};
    }
    if (procedure === "models/connect") {
      const form = input as { provider: string; modelId?: string };
      return {
        id: "credential-new",
        provider: form.provider,
        label: "Saved fixture",
        hasKey: true,
        modelId: form.modelId,
      };
    }
    if (procedure === "models/forRole") return saved.roleCatalog;
    if (procedure === "models/list")
      return [
        { provider: "deepseek", providerName: "DeepSeek", id: "model-fixture", label: "Fixture" },
        { provider: "anthropic", providerName: "Anthropic", id: "claude-fixture", label: "Claude" },
        // Deployment-funded models still leave room for a personal key.
        {
          provider: "openrouter",
          providerName: "OpenRouter",
          id: "funded-fixture",
          label: "Funded",
          managed: true,
        },
      ];
    if (procedure === "spaceSettings/overrides") return saved.overrides;
    if (procedure === "models/organizationConnections/available") return saved.organization;
    if (procedure === "models/organizationConnections/select") {
      saved.organization = {
        ...saved.organization,
        selectedId: (input as { id: string | null }).id,
      };
      return {};
    }
    if (procedure === "models/credentials")
      return [
        ...saved.extraCredentials,
        {
          id: "credential-fixture",
          provider: "deepseek",
          modelId: "model-fixture",
          hasKey: saved.hasKey,
          label: saved.label,
        },
      ];
    return [];
  },
}));
vi.mock("../platform/app-foreground", () => ({ useAppForeground: () => true }));
const preferenceListeners = vi.hoisted(() => new Set<() => unknown>());
vi.mock("../api/roster-signals", () => ({
  useSpaceChanges: (kind: string, onChange: () => unknown, enabled: boolean) => {
    useEffect(() => {
      if (kind !== "preferences" || !enabled) return;
      preferenceListeners.add(onChange);
      return () => void preferenceListeners.delete(onChange);
    }, [kind, onChange, enabled]);
  },
}));
vi.mock("expo-router", () => ({
  useIsFocused: () => focus.on,
  useRouter: () => settingsRouter,
  useNavigation: () => ({ setOptions: vi.fn() }),
  useLocalSearchParams: () => params,
  useFocusEffect: (effect: () => (() => void) | undefined) =>
    useEffect(() => (focus.on ? effect() : undefined), [effect, focus.on]),
}));
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: ({
    actions,
    onPressAction,
    title,
    children,
  }: {
    actions: { id: string; title: string; state?: string }[];
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
    title: string;
    children?: ReactNode;
  }) =>
    createElement(
      "div",
      { "aria-label": title },
      children,
      actions.map((action) =>
        createElement(
          "button",
          {
            key: action.id,
            type: "button",
            "aria-pressed": action.state === "on",
            onClick: () => onPressAction({ nativeEvent: { event: action.id } }),
          },
          action.title,
        ),
      ),
    ),
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("../appearance/appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("../native/native", () => ({
  native: new Proxy({}, { get: (_target, name) => String(name) }),
  useResolvedAppearance: () => "light",
  useMobileTokens: () => ({}),
  useThemedStyles: (createStyles: () => unknown) => createStyles(),
}));
vi.mock("../api/user-error", () => ({
  errorText: (_error: unknown, fallback = "Something went wrong. Try again.") => fallback,
}));
vi.mock("../messages/message-action-sheet", () => ({ presentMessageActionSheet: vi.fn() }));
vi.mock("../../components/native/native-switch", () => ({
  NativeSwitch: ({
    accessibilityLabel,
    value,
    disabled,
    onValueChange,
  }: {
    accessibilityLabel: string;
    value: boolean;
    disabled: boolean;
    onValueChange: (value: boolean) => void;
  }) =>
    createElement("input", {
      type: "checkbox",
      "aria-label": accessibilityLabel,
      checked: value,
      disabled,
      onChange: () => onValueChange(!value),
    }),
}));
vi.mock("../../components/native/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../../components/ui/row-accessories", () => ({
  Chevron: () => null,
  Checkmark: () => null,
}));
vi.mock("../../components/native/native-action-button", () => ({
  NativeActionButton: ({
    label,
    accessibilityLabel,
    onPress,
    disabled,
  }: {
    label?: string;
    accessibilityLabel?: string;
    onPress: () => void;
    disabled?: boolean;
  }) =>
    createElement(
      "button",
      { type: "button", onClick: onPress, disabled, "aria-label": accessibilityLabel },
      label,
    ),
}));
vi.mock("react-native", () => {
  const view = ({ children }: { children?: ReactNode }) => createElement("div", {}, children);
  return {
    AccessibilityInfo: { announceForAccessibility: vi.fn() },
    ActivityIndicator: () => createElement("span", {}, "Loading"),
    Alert: { alert: vi.fn() },
    Keyboard: { dismiss: vi.fn() },
    Platform: { OS: "ios" },
    PlatformColor: (name: string) => name,
    useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
    Linking: { openURL: vi.fn() },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    ScrollView: view,
    View: view,
    Text: view,
    Pressable: ({ children, onPress }: { children?: ReactNode; onPress: () => void }) =>
      createElement("button", { type: "button", onClick: onPress }, children),
    TextInput: ({
      accessibilityLabel,
      placeholder,
      value,
      onChangeText,
      secureTextEntry,
      maxLength,
    }: {
      accessibilityLabel?: string;
      placeholder?: string;
      value: string;
      onChangeText: (value: string) => void;
      secureTextEntry?: boolean;
      maxLength?: number;
    }) =>
      createElement("input", {
        "aria-label": accessibilityLabel,
        placeholder,
        value,
        maxLength,
        type: secureTextEntry ? "password" : "text",
        onInput: (event: { currentTarget: HTMLInputElement }) =>
          onChangeText(event.currentTarget.value),
      }),
  };
});
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: ({ children }: { children?: ReactNode }) => createElement("div", {}, children),
}));

// Cache updates reach the screen inside act instead of on a later timer.
notifyManager.setScheduler((callback) => callback());

let container: HTMLDivElement;
let root: Root;

// The shared level labels read the active catalog.
i18n.load("en", {});
i18n.activate("en");

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  queryClient.clear();
  rpcCalls.length = 0;
  saved.roleCatalog = [];
  saved.roleSettings = { primary: null, backups: [] };
  saved.extraCredentials = [];
  saved.organization = { connections: [], selectedId: null, canManage: false };
  saved.overrides = [];
  saved.media = { image: { options: [], selected: null }, video: { options: [], selected: null } };
  delete params.spaceId;
  back.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function switchToSpaceDefault(confirmTitle: string) {
  const button = [...container.querySelectorAll("button")].find(
    (node) => node.textContent === "Use space default",
  );
  await act(async () => button!.click());
  expect(rpcCalls.some(([procedure]) => procedure === "bots/update")).toBe(false);
  const [title, , buttons] = vi.mocked(Alert.alert).mock.calls.at(-1)!;
  expect(title).toBe(confirmTitle);
  await act(async () => buttons!.find((choice) => choice.text === "Switch")!.onPress!());
}

it("moves bots off their own model onto the main model, keeping failed ones listed", async () => {
  const pinned = (id: string, name: string) => ({
    id,
    name,
    modelProvider: "anthropic",
    modelId: "claude-fixture",
  });
  saved.bots = [
    pinned("bot-archie", "Archie"),
    pinned("bot-basil", "Basil"),
    pinned("bot-nova", "Nova"),
    pinned("bot-inbox", "Inbox"),
    { id: "bot-default", name: "Scout", modelProvider: null, modelId: null },
  ];
  const renderModels = () =>
    remount(async () => {
      await act(async () => root.render(createElement(Models)));
    });
  try {
    // An unreadable bot list hides only the bot group.
    saved.failBotList = true;
    await renderModels();
    expect(container.textContent).toContain("Main model");
    expect(container.textContent).not.toContain("Bot models");
    expect(container.textContent).not.toContain("Could not load model settings");
    saved.failBotList = false;
    // Without a main model there is no default to move bots onto.
    saved.needsModel = true;
    await renderModels();
    expect(container.textContent).toContain("Main model");
    expect(container.textContent).not.toContain("Archie");
    saved.needsModel = false;
    await renderModels();
    expect(container.textContent).toContain(
      "4 bots have their own model: Archie, Basil, Nova, Inbox",
    );
    expect(container.textContent).not.toContain("Scout");

    saved.failBotUpdates = { "bot-inbox": "kept", "bot-nova": "changed elsewhere" };
    rpcCalls.length = 0;
    await switchToSpaceDefault("Switch 4 bots to the space default?");
    expect(container.textContent).toContain("2 bots now use the space default.");
    expect(container.textContent).toContain("Could not switch Inbox. Try again.");
    expect(container.textContent).toContain("1 bot has its own model: Inbox");
    expect(container.textContent).not.toMatch(/Archie|Basil|Nova/);

    saved.failBotUpdates = {};
    rpcCalls.length = 0;
    await switchToSpaceDefault("Switch 1 bot to the space default?");
    expect(rpcCalls.filter(([procedure]) => procedure === "bots/update")).toEqual([
      [
        "bots/update",
        { botId: "bot-inbox", modelProvider: null, modelId: null, thinkingLevel: null },
        { requestContext: pinnedTo("space-fixture") },
      ],
    ]);
    expect(container.textContent).toContain("1 bot now uses the space default.");
    expect(container.textContent).not.toContain("Could not switch");
    expect(container.textContent).not.toContain("Use space default");
  } finally {
    saved.bots = [];
    saved.failBotList = false;
    saved.failBotUpdates = {};
    saved.needsModel = false;
  }
});

async function remount(render: () => Promise<void>) {
  await act(async () => root.unmount());
  root = createRoot(container);
  await render();
}

it("paints a revisit from cache without a spinner and refreshes behind it", async () => {
  await remount(async () => {
    await act(async () => root.render(createElement(Models)));
  });
  expect(container.textContent).toContain("Fixture");
  const release = deferred();
  saved.held = release.promise;
  saved.label = "Renamed fixture";
  try {
    rpcCalls.length = 0;
    await remount(async () => {
      await act(async () => root.render(createElement(Models)));
    });
    expect(container.textContent).not.toContain("Loading");
    expect(container.textContent).not.toContain("Renamed fixture");
    expect(rpcCalls.map(([procedure]) => procedure)).toContain("models/credentials");

    await act(async () => release.resolve());
    expect(container.textContent).toContain("Renamed fixture");
  } finally {
    saved.held = null;
    saved.label = "Fixture";
  }
});

it("reads the connections again when the server says one landed while the list is open", async () => {
  await remount(async () => {
    await act(async () => root.render(createElement(Models)));
  });
  expect(container.textContent).toContain("Fixture");
  saved.label = "Signed in elsewhere";
  try {
    await act(async () => {
      for (const listener of preferenceListeners) await listener();
    });
    expect(container.textContent).toContain("Signed in elsewhere");
  } finally {
    saved.label = "Fixture";
  }
});

it("offers the image models the member's keys make and saves the one chosen", async () => {
  const option = (modelId: string, label: string) => ({
    credentialId: "key",
    modelId,
    label,
    provider: "lab",
    connectionLabel: "Work",
  });
  saved.media = {
    image: {
      options: [option("draw-2", "Draw 2"), option("draw-mini", "Draw Mini")],
      selected: { credentialId: "key", modelId: "draw-2" },
    },
    video: { options: [], selected: null },
  };
  await remount(async () => {
    await act(async () => root.render(createElement(Models)));
  });
  expect(container.textContent).not.toContain("Video model");
  const row = [...container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Draw 2"),
  )!;
  await act(async () => row.click());
  const request = modelPickerRequest(
    (push.mock.calls.at(-1)![0] as { params: { requestId: string } }).params.requestId,
  )!;
  expect(request.title).toBe("Image model");
  expect(request.choices.map((choice) => choice.modelLabel)).toEqual(["Draw 2", "Draw Mini"]);
  await act(async () => request.onSelect(request.choices[1]!));
  expect(rpcCalls.find(([procedure]) => procedure === "models/setMedia")?.[1]).toEqual({
    role: "image",
    credentialId: "key",
    modelId: "draw-mini",
    scope: "account",
  });
  await vi.waitFor(() =>
    expect(
      [...container.querySelectorAll("button")].some((button) =>
        button.textContent?.includes("Draw Mini"),
      ),
    ).toBe(true),
  );
});

it("offers a retry when the first load fails, then shows the model lists", async () => {
  queryClient.clear();
  saved.failMe = true;
  try {
    await remount(async () => {
      await act(async () => root.render(createElement(Models)));
    });
    expect(container.textContent).not.toContain("Add fallback");
    expect(container.textContent).toContain("Could not load model settings");
    saved.failMe = false;
    const retry = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Retry",
    );
    await act(async () => retry!.click());
    expect(container.textContent).toContain("Choose a model");
    expect(container.textContent).not.toContain("Could not load model settings");
  } finally {
    saved.failMe = false;
  }
});

it("runs the main model on an organization model until another model is picked", async () => {
  const personal = {
    provider: "anthropic",
    modelId: "model-example",
    credentialId: "personal-example",
  };
  saved.organization.connections = [
    { id: "org-model", provider: "anthropic", modelId: "shared-model", label: "Shared" },
  ];
  saved.roleCatalog = [
    {
      provider: "anthropic",
      providerName: "Anthropic",
      id: "model-example",
      label: "Example",
    },
  ];
  saved.extraCredentials = [
    {
      id: "personal-example",
      provider: "anthropic",
      label: "Personal",
      hasKey: true,
      isDefault: false,
    },
  ];
  saved.roleSettings = { primary: personal, backups: [] };
  await remount(async () => {
    await act(async () => root.render(createElement(Models)));
  });
  async function openPicker(title: string) {
    const row = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.startsWith(title),
    );
    await act(async () => row!.click());
    return modelPickerRequest(
      (push.mock.calls.at(-1)![0] as { params: { requestId: string } }).params.requestId,
    )!;
  }

  const first = await openPicker("Example");
  await act(async () => {
    first.onSelect(first.choices.find((choice) => choice.providerLabel === "Organization")!);
  });
  expect(saved.organization.selectedId).toBe("org-model");
  expect(saved.roleSettings.primary).toEqual(personal);

  const second = await openPicker("Shared");
  expect(second.selectedKey).toBe("organization:org-model");
  rpcCalls.length = 0;
  await act(async () => {
    second.onSelect(second.choices.find((choice) => choice.label.startsWith("Example"))!);
  });
  expect(saved.organization.selectedId).toBeNull();
  const procedures = rpcCalls.map(([procedure]) => procedure);
  expect(procedures).toContain("models/setRole");
  expect(procedures).not.toContain("models/organizationConnections/select");
  expect(saved.roleSettings.primary).toEqual(personal);
});

it("leaves organization models out of the account's list while the Space keeps its own", async () => {
  saved.organization = {
    connections: [
      { id: "org-model", provider: "anthropic", modelId: "shared-model", label: "Shared" },
    ],
    selectedId: "org-model",
    canManage: false,
  };
  saved.overrides = ["models"];
  await remount(async () => {
    await act(async () => root.render(createElement(Models)));
  });
  expect(container.textContent).not.toContain("Shared");
});
