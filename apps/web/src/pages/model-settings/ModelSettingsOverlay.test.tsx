// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import { deferred, flush } from "@rakazo/core/test-async";
import type * as UiWeb from "@rakazo/ui-web";
import { toast } from "@rakazo/ui-web";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

type UiWebModule = typeof UiWeb;

/** Provider rows end with their "Connect" action; models show their name alone. */
const optionName = (entry: Element) => entry.textContent?.replace(/Connect$/, "");
const models = vi.hoisted(() => ({
  list: vi.fn(),
  role: vi.fn(),
  forRole: vi.fn(),
  setRole: vi.fn(),
  media: vi.fn(),
  setMedia: vi.fn(),
  credentials: vi.fn(),
  organizationConnections: {
    available: vi.fn(async () => ({ connections: [], canManage: false, selectedId: null })),
  },
  connect: vi.fn(),
  disconnect: vi.fn(),
  disconnectPreview: vi.fn(),
  rename: vi.fn(),
  setDefault: vi.fn(),
  beginOAuth: vi.fn(),
  cancelOAuth: vi.fn(),
  completeOAuth: vi.fn(),
  finishOAuth: vi.fn(),
  submitOAuthCode: vi.fn(),
}));

const autoReview = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("../../lib/query/rpc", () => {
  const rpc = {
    models,
    autoReview,
    bots: { list: vi.fn(async () => []), update: vi.fn() },
    me: vi.fn(),
    spaceSettings: { overrides: vi.fn(async () => []) },
  };
  return {
    selectedSpaceId: () => "space-1",
    rpc,
    rpcForSpace: () => rpc,
    createSpaceRpc: () => rpc,
  };
});
vi.mock("../../lib/models/localized-provider-hint", () => ({
  localizedProviderHint: () => "API key",
  providerRowHint: () => null,
}));
vi.mock("@rakazo/ui-web", async (importOriginal) => {
  const actual = await importOriginal<UiWebModule>();
  const Pass = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    ...actual,
    toast: Object.assign(actual.toast, { error: vi.fn() }),
    AlertDialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? <div>{children}</div> : null,
    AlertDialogAction: ({
      children,
      onClick,
      disabled,
    }: {
      children?: ReactNode;
      onClick?: () => void;
      disabled?: boolean;
    }) => (
      <button type="button" disabled={disabled} onClick={onClick}>
        {children}
      </button>
    ),
    AlertDialogCancel: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => (
      <button type="button" onClick={onClick}>
        {children}
      </button>
    ),
    AlertDialogContent: Pass,
    AlertDialogDescription: Pass,
    AlertDialogFooter: Pass,
    AlertDialogHeader: Pass,
    AlertDialogTitle: Pass,
    Button: ({
      children,
      onClick,
      disabled,
      variant: _variant,
      size: _size,
      ...props
    }: ComponentProps<"button"> & { variant?: string; size?: string }) => (
      <button type="button" disabled={disabled} onClick={onClick} {...props}>
        {children}
      </button>
    ),
    // Dialogs render inline, and only while open.
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? <div>{children}</div> : null,
    DialogClose: Pass,
    DialogContent: Pass,
    DialogDescription: ({ children }: { children?: ReactNode }) => (
      <p data-testid="model-description">{children}</p>
    ),
    DialogHeader: Pass,
    DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    Input: (props: ComponentProps<"input">) => <input {...props} />,
  };
});

import { rpc } from "../../lib/query/rpc";
import { ModelSettingsOverlay } from "./ModelSettingsOverlay";

const STORED_PLACEHOLDER = "Paste a replacement key";
const deepseekEntry = {
  provider: "deepseek",
  providerName: "DeepSeek",
  id: "deepseek-chat",
  label: "DeepSeek Chat",
  auth: "api-key" as const,
};
const openrouterEntry = {
  provider: "openrouter",
  providerName: "OpenRouter",
  id: "fixture/router-model",
  label: "Router model",
  auth: "api-key" as const,
};
const deepseekCredential = {
  id: "cred-deepseek",
  provider: "deepseek",
  label: "DeepSeek",
  hasKey: true,
  isDefault: true,
  modelId: "deepseek-chat",
};

function account(provider: string, modelId: string) {
  return {
    userId: "user-1",
    email: "ada@example.test",
    name: "Ada",
    spaceId: "space-1",
    isDeploymentOwner: false,
    isAdmin: false,
    needsModel: false,
    defaultProvider: provider,
    defaultModel: modelId,
    hostCredentialProvider: null,
    hostCredentialSource: null,
    computerHost: null,
    canChooseHostComputer: false,
    sandboxProvider: "docker",
    mcpStdioEnabled: false,
    avatarStyle: "organic" as const,
    labs: [],
    ticketBoardEnabled: false,
    labsAvailable: [],
    navLinks: [],
    phoneCallsEnabled: false,
  };
}

function buttons(container: HTMLElement, text: string) {
  const found = [...container.querySelectorAll("button")].filter((entry) =>
    entry.textContent?.includes(text),
  );
  if (found.length === 0) throw new Error(`Missing button: ${text}`);
  return found;
}

function keyField(container: HTMLElement) {
  const input = container.querySelector("#model-api-key");
  if (!(input instanceof HTMLInputElement)) throw new Error("Missing API key field");
  return input;
}

async function typeInto(input: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function click(element: Element | null | undefined) {
  if (!(element instanceof HTMLElement)) throw new Error("Missing element");
  await act(async () => element.click());
  await act(async () => {
    await Promise.resolve();
  });
}

/** Opens the disconnect question and answers it once its preview has been read. */
async function confirmDisconnect(container: HTMLElement) {
  await click(buttons(container, "Disconnect")[0]);
  const answer = () => buttons(container, "Disconnect").at(-1) as HTMLButtonElement;
  await act(async () => {
    await vi.waitFor(() => expect(answer().disabled).toBe(false));
  });
  await click(answer());
}

function section(role: "main" | "approval" | "computer") {
  const found = document.querySelector(`[data-testid="model-role-${role}"]`);
  if (!found) throw new Error(`Missing ${role} model list`);
  return found;
}

/** Visible names of the open picker's options. */
function pickerOptions() {
  return [...document.querySelectorAll<HTMLElement>('[role="option"]')].map(optionName);
}

async function openPicker(label: string, role: "main" | "computer" = "main") {
  await click(section(role).querySelector(`button[aria-label="${label}"]`));
}

async function choose(option: string) {
  await click(
    [...document.querySelectorAll('[role="option"]')].find((entry) => optionName(entry) === option),
  );
}

/** Picks a model or a not-connected provider from one of the list's pickers. */
async function pick(label: string, option: string, role: "main" | "computer" = "main") {
  await openPicker(label, role);
  await choose(option);
}

/** Picks one item from the options menu of the main model's first row. */
async function rowMenu(item: string) {
  await click(
    section("main").querySelector(
      '[data-testid="model-role-row-1"] button[aria-label$=" options"]',
    ),
  );
  await click(
    [...document.querySelectorAll('[role="menuitem"]')].find((entry) => entry.textContent === item),
  );
}

/** Opens a connection's name field from its Rename button. */
async function renameField(container: HTMLElement) {
  await click(buttons(container, "Rename")[0]);
  const input = container.querySelector<HTMLInputElement>("input[maxlength]");
  if (!input) throw new Error("Missing name field");
  return input;
}

/** Opens the connection dialog for the main model's first row. */
const manage = () => rowMenu("Manage provider");

/** The open connection form's title, or the title of the page that replaced the lists. */
function titles(container: HTMLElement) {
  return [
    ...container.querySelectorAll(
      '[data-testid="model-connection-title"], [data-testid="settings-page-title"]',
    ),
  ].map((entry) => entry.textContent);
}

function testQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

async function renderSettings(
  embedded = true,
  queryClient = testQueryClient(),
  scope: "account" | "space" = "account",
) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <ModelSettingsOverlay embedded={embedded} scope={scope} onClose={() => undefined} />
      </QueryClientProvider>,
    );
  await act(async () => {
    render();
  });
  await act(async () => {
    await Promise.resolve();
  });
  return {
    container,
    async rerender() {
      await act(async () => {
        render();
      });
    },
    async unmount() {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Element.prototype.scrollIntoView = () => undefined;
  i18n.loadAndActivate({ locale: "en", messages: {} });
  vi.mocked(rpc.me).mockResolvedValue(account("deepseek", "deepseek-chat"));
  models.list.mockResolvedValue([deepseekEntry]);
  models.credentials.mockResolvedValue([]);
  const noMedia = { options: [], selected: null };
  models.media.mockResolvedValue({ image: noMedia, video: noMedia });
  autoReview.get.mockResolvedValue({
    mode: "ask",
    enabled: false,
    skipApprovals: false,
    checkerAvailable: true,
  });
  models.connect.mockResolvedValue({});
  models.disconnect.mockResolvedValue(undefined);
  models.disconnectPreview.mockResolvedValue({
    mainModel: false,
    otherChoice: false,
    usedBy: [],
    usedByTotal: 0,
  });
  models.forRole.mockImplementation(() => models.list());
  models.setRole.mockImplementation(
    async ({ role: _role, expectedUserId: _user, ...patch }: Record<string, unknown>) => ({
      primary: null,
      backups: [],
      ...patch,
    }),
  );
  // The main role's first slot is the space default once its provider is connected.
  models.role.mockImplementation(async ({ role }: { role: string }) => {
    if (role !== "main") return { primary: null, backups: [] };
    const [me, credentials] = await Promise.all([rpc.me(), models.credentials()]);
    const connected =
      !me.needsModel &&
      (credentials as { provider: string }[]).some(
        (entry) => entry.provider === me.defaultProvider,
      );
    return {
      primary: connected ? { provider: me.defaultProvider, modelId: me.defaultModel } : null,
      backups: [],
      ...(connected ? { seesImages: true } : {}),
    };
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  vi.clearAllMocks();
});

it("reopens on cached models without a spinner and refreshes them behind it", async () => {
  models.credentials.mockResolvedValue([deepseekCredential]);
  const queryClient = testQueryClient();
  const first = await renderSettings(true, queryClient);
  expect(first.container.querySelector('[data-testid="model-role-row-1"]')).not.toBeNull();
  await first.unmount();

  const hold = new Promise<never>(() => undefined);
  models.list.mockReturnValue(hold);
  models.role.mockReturnValue(hold);
  models.forRole.mockReturnValue(hold);
  const listCalls = models.list.mock.calls.length;
  const roleCalls = models.role.mock.calls.length;
  const view = await renderSettings(true, queryClient);
  try {
    expect(view.container.querySelector('[aria-label="Loading model catalog…"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="model-role-row-1"]')).not.toBeNull();
    expect(models.list.mock.calls.length).toBeGreaterThan(listCalls);
    expect(models.role.mock.calls.length).toBeGreaterThan(roleCalls);
  } finally {
    await view.unmount();
  }
});

it("shows a stored BYOK key when provider settings reopen", async () => {
  models.credentials.mockResolvedValue([deepseekCredential]);

  const view = await renderSettings();
  try {
    expect(view.container.querySelector("#model-api-key")).toBeNull();
    await manage();
    expect(titles(view.container)).toEqual(["DeepSeek"]);
    const input = keyField(view.container);
    expect(input.value).toBe("");
    expect(input.placeholder).toBe(STORED_PLACEHOLDER);
    expect(input.type).toBe("password");
    expect(view.container.textContent).not.toContain("sk-");
    expect(buttons(view.container, "Replace API key")[0]?.disabled).toBe(true);

    await typeInto(input, "sk-replacement-key");
    expect(keyField(view.container).value).toBe("sk-replacement-key");

    await typeInto(keyField(view.container), "");
    expect(keyField(view.container).value).toBe("");
    expect(keyField(view.container).placeholder).toBe(STORED_PLACEHOLDER);

    await typeInto(keyField(view.container), "sk-replacement-key");
    await click(buttons(view.container, "Replace API key")[0]);
    expect(models.connect).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "deepseek", apiKey: "sk-replacement-key" }),
    );
    // The connection's page stays open and shows the stored key again.
    expect(titles(view.container)).toEqual(["DeepSeek"]);
    expect(keyField(view.container).value).toBe("");
    expect(keyField(view.container).placeholder).toBe(STORED_PLACEHOLDER);

    models.credentials.mockResolvedValue([]);
    await confirmDisconnect(view.container);
    expect(models.disconnect).toHaveBeenCalledWith({
      provider: "deepseek",
      credentialId: "cred-deepseek",
    });
    expect(view.container.querySelector("#model-api-key")).toBeNull();

    await pick("Change Main model", "DeepSeek");
    expect(titles(view.container)).toEqual(["Connect DeepSeek"]);
    expect(keyField(view.container).value).toBe("");
    expect(keyField(view.container).placeholder).toBe("sk-…");
  } finally {
    await view.unmount();
  }
});

it("renaming a connection keeps unsaved form fields", async () => {
  models.credentials.mockResolvedValue([deepseekCredential]);
  models.rename.mockResolvedValue(undefined);

  const view = await renderSettings();
  try {
    await manage();
    await typeInto(keyField(view.container), "sk-half-typed");
    const nameInput = await renameField(view.container);
    await typeInto(nameInput, "Renamed");
    models.credentials.mockResolvedValue([{ ...deepseekCredential, label: "Renamed" }]);
    const nameForm = nameInput.closest("form");
    const nameSave = nameForm?.querySelector('button[type="submit"]');
    if (!(nameSave instanceof HTMLButtonElement)) throw new Error("Missing name save button");
    await click(nameSave);
    await act(async () => {
      for (let index = 0; index < 5; index += 1) await flush();
    });
    expect(models.rename).toHaveBeenCalledWith({
      credentialId: "cred-deepseek",
      label: "Renamed",
    });
    expect(titles(view.container)).toEqual(["DeepSeek (Renamed)"]);
    expect(keyField(view.container).value).toBe("sk-half-typed");
  } finally {
    await view.unmount();
  }
});

it("leaves the key field empty until a key is saved", async () => {
  const view = await renderSettings();
  try {
    await pick("Change Main model", "DeepSeek");
    const input = keyField(view.container);
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("sk-…");
    expect(view.container.textContent).not.toContain(STORED_PLACEHOLDER);
  } finally {
    await view.unmount();
  }
});

it("shows just the connection action when no model is available", async () => {
  vi.mocked(rpc.me).mockResolvedValue({
    ...account("deepseek", "deepseek-chat"),
    needsModel: true,
  });
  const view = await renderSettings();
  try {
    expect(section("main").querySelector('[data-testid="model-role-default"]')?.textContent).toBe(
      "Connect a model",
    );
    expect(view.container.querySelector('[data-testid="model-role-approval"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="model-role-computer"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="model-providers"]')).toBeNull();
  } finally {
    await view.unmount();
  }

  vi.mocked(rpc.me).mockResolvedValue(account("deepseek", "deepseek-chat"));
  models.credentials.mockResolvedValue([deepseekCredential]);
  const connected = await renderSettings();
  try {
    expect(section("main").querySelector('[data-testid="model-role-default"]')).toBeNull();
    expect(
      section("main").querySelector('[data-testid="model-role-row-1"]')?.textContent,
    ).toContain("DeepSeek Chat");
  } finally {
    await connected.unmount();
  }
});

it("shows the approval model only in Auto", async () => {
  const asking = await renderSettings();
  try {
    expect(asking.container.querySelector('[data-testid="model-role-approval"]')).toBeNull();
  } finally {
    await asking.unmount();
  }
  autoReview.get.mockResolvedValue({
    mode: "auto",
    enabled: true,
    skipApprovals: false,
    checkerAvailable: false,
  });
  const auto = await renderSettings();
  try {
    await vi.waitFor(() =>
      expect(
        section("approval").querySelector('[data-testid="model-role-default"]')?.textContent,
      ).toBe("Choose a model"),
    );
  } finally {
    await auto.unmount();
  }
});

it("keeps the computer-use model out of sight while the main model can see", async () => {
  models.credentials.mockResolvedValue([deepseekCredential]);
  const view = await renderSettings();
  try {
    expect(section("main").textContent).toContain("DeepSeek Chat");
    expect(view.container.querySelector('[data-testid="model-role-computer"]')).toBeNull();
    // Someone who wants screen work on another model asks for it from the main model's menu.
    await click(
      section("main").querySelector(
        '[data-testid="model-role-row-1"] button[aria-label$=" options"]',
      ),
    );
    await click(
      [...document.querySelectorAll('[role="menuitem"]')].find(
        (entry) => entry.textContent === "Computer-use model…",
      ),
    );
    expect(
      section("computer").querySelector('[data-testid="model-role-default"]')?.textContent,
    ).toBe("Same as main model");
  } finally {
    await view.unmount();
  }
});

it("shows the computer-use model when the server could not tell whether the main model sees", async () => {
  models.credentials.mockResolvedValue([deepseekCredential]);
  const role = models.role.getMockImplementation()!;
  models.role.mockImplementation(async (input: { role: string }) => {
    const { seesImages: _unknown, ...view } = (await role(input)) as Record<string, unknown>;
    return view;
  });
  const view = await renderSettings();
  try {
    await vi.waitFor(() =>
      expect(view.container.querySelector('[data-testid="model-role-computer"]')).not.toBeNull(),
    );
  } finally {
    await view.unmount();
  }
});

it("shows the computer-use model when the main model cannot read images", async () => {
  models.credentials.mockResolvedValue([deepseekCredential]);
  // The server says whether the main model reads images, as runs decide it.
  const role = models.role.getMockImplementation()!;
  models.role.mockImplementation(async (input: { role: string }) => ({
    ...(await role(input)),
    ...(input.role === "main" ? { seesImages: false } : {}),
  }));
  const view = await renderSettings();
  try {
    await vi.waitFor(() =>
      expect(
        section("computer").querySelector('[data-testid="model-role-default"]')?.textContent,
      ).toBe("Choose a model that can see the screen"),
    );
  } finally {
    await view.unmount();
  }
});

it("connects a provider from Add fallback without replacing the main model, then picks its model", async () => {
  models.list.mockResolvedValue([deepseekEntry, openrouterEntry]);
  models.credentials.mockResolvedValue([deepseekCredential]);
  const view = await renderSettings();
  try {
    await openPicker("Add fallback");
    expect(pickerOptions()).toContain("OpenRouter");
    await choose("OpenRouter");
    expect(titles(view.container)).toEqual(["Connect OpenRouter"]);
    await typeInto(keyField(view.container), "sk-fixture-router");
    models.credentials.mockResolvedValue([
      deepseekCredential,
      {
        id: "cred-openrouter",
        provider: "openrouter",
        label: "OpenRouter",
        hasKey: true,
        isDefault: false,
        modelId: openrouterEntry.id,
      },
    ]);
    await click(buttons(view.container, "Connect API key")[0]);
    expect(models.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openrouter",
        apiKey: "sk-fixture-router",
        modelId: openrouterEntry.id,
        makeDefault: false,
      }),
    );
    // The key belongs to the provider; its models are then chosen in the reopened picker.
    expect(titles(view.container)).toEqual([]);
    expect(models.setRole).not.toHaveBeenCalled();
    expect(pickerOptions()).toEqual([openrouterEntry.label]);
    await choose(openrouterEntry.label);
    expect(models.setRole).toHaveBeenCalledTimes(1);
    // The unchanged main model is left out, so the save cannot rewrite it.
    const [saved] = vi.mocked(models.setRole).mock.calls[0]!;
    expect(saved).toMatchObject({
      role: "main",
      backups: [
        { provider: "openrouter", modelId: openrouterEntry.id, credentialId: "cred-openrouter" },
      ],
    });
    expect(saved).not.toHaveProperty("primary");
  } finally {
    await view.unmount();
  }
});

it("connects the main model from the empty default row as the space default", async () => {
  vi.mocked(rpc.me).mockResolvedValue({
    ...account("deepseek", "deepseek-chat"),
    needsModel: true,
  });
  const view = await renderSettings();
  try {
    await pick("Connect a model", "DeepSeek");
    expect(titles(view.container)).toEqual(["Connect DeepSeek"]);
    await typeInto(keyField(view.container), "sk-fixture-deepseek");
    const loads = models.role.mock.calls.length;
    await click(buttons(view.container, "Connect API key")[0]);
    expect(models.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "deepseek",
        apiKey: "sk-fixture-deepseek",
        makeDefault: true,
        scope: "account",
      }),
    );
    // The connection already made it the main model, so the list reloads instead of writing.
    expect(models.setRole).not.toHaveBeenCalled();
    expect(models.role.mock.calls.length).toBeGreaterThan(loads);
    expect(titles(view.container)).toEqual([]);
  } finally {
    await view.unmount();
  }
});

it("shows a Space only its own role lists and makes a new connection its main model there", async () => {
  vi.mocked(rpc.me).mockResolvedValue({
    ...account("deepseek", "deepseek-chat"),
    needsModel: true,
  });
  const view = await renderSettings(true, testQueryClient(), "space");
  try {
    expect(view.container.querySelector('[data-testid="model-role-main"]')).not.toBeNull();
    // Connections are the account's, so a Space does not list or add them.
    expect(view.container.querySelector('[data-testid="model-providers"]')).toBeNull();
    expect(models.role).toHaveBeenCalledWith(
      expect.objectContaining({ role: "main", scope: "space" }),
      expect.anything(),
    );
    await pick("Change Main model", "DeepSeek");
    await typeInto(keyField(view.container), "sk-fixture-deepseek");
    await click(buttons(view.container, "Connect API key")[0]);
    expect(models.connect).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "deepseek", makeDefault: true, scope: "space" }),
    );
  } finally {
    await view.unmount();
  }
});

function providersSection() {
  const found = document.querySelector('[data-testid="model-providers"]');
  if (!found) throw new Error("Missing Providers section");
  return found as HTMLElement;
}

/** The connection names the Providers list shows, in order. */
function providerNames() {
  return [...providersSection().querySelectorAll('[data-testid="provider-row-name"]')].map(
    (entry) => entry.textContent,
  );
}

/** Opens a connection's page from the Providers list. */
async function openProvider(name: string) {
  await click(
    [...providersSection().querySelectorAll('[data-testid="provider-row-name"]')]
      .find((entry) => entry.textContent === name)
      ?.closest("button"),
  );
}

const workCredential = {
  ...deepseekCredential,
  id: "cred-deepseek-work",
  label: "Work",
  isDefault: false,
};

it("lists every connection under Providers and adds another for a connected provider", async () => {
  models.credentials.mockResolvedValue([deepseekCredential, workCredential]);
  const view = await renderSettings();
  try {
    expect(providerNames()).toEqual(["DeepSeek", "DeepSeek (Work)"]);
    await click(buttons(providersSection() as HTMLElement, "Add provider")[0]);
    expect(pickerOptions()).toContain("DeepSeek");
    await choose("DeepSeek");
    expect(titles(view.container)).toEqual(["Connect DeepSeek"]);
    expect(keyField(view.container).placeholder).toBe("sk-…");
    await typeInto(keyField(view.container), "sk-fixture-personal");
    await click(buttons(view.container, "Connect API key")[0]);
    expect(models.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "deepseek",
        apiKey: "sk-fixture-personal",
        credentialId: null,
        makeDefault: false,
      }),
    );
    expect(models.setRole).not.toHaveBeenCalled();
    expect(titles(view.container)).toEqual([]);
  } finally {
    await view.unmount();
  }
});

it("opens a connection's page and goes back", async () => {
  models.credentials.mockResolvedValue([deepseekCredential]);
  const view = await renderSettings();
  try {
    await openProvider("DeepSeek");
    expect(titles(view.container)).toEqual(["DeepSeek"]);
    await click(view.container.querySelector('button[aria-label="Back"]'));
    expect(providerNames()).toEqual(["DeepSeek"]);
  } finally {
    await view.unmount();
  }
});

it("replaces one connection's key and disconnects only that connection", async () => {
  models.credentials.mockResolvedValue([deepseekCredential, workCredential]);
  const view = await renderSettings();
  try {
    await openProvider("DeepSeek (Work)");
    expect(titles(view.container)).toEqual(["DeepSeek (Work)"]);
    await typeInto(keyField(view.container), "sk-fixture-rotated");
    await click(buttons(view.container, "Replace API key")[0]);
    expect(models.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "deepseek",
        apiKey: "sk-fixture-rotated",
        credentialId: "cred-deepseek-work",
      }),
    );

    await confirmDisconnect(view.container);
    expect(models.disconnect).toHaveBeenCalledWith({
      provider: "deepseek",
      credentialId: "cred-deepseek-work",
    });
  } finally {
    await view.unmount();
  }
});

it("keeps another connection's form when an earlier save finishes", async () => {
  models.list.mockResolvedValue([deepseekEntry, openrouterEntry]);
  models.credentials.mockResolvedValue([deepseekCredential]);
  const finishSave = deferred<unknown>();
  models.connect.mockImplementationOnce(() => finishSave.promise);
  const view = await renderSettings();
  try {
    await openPicker("Add fallback");
    await choose("OpenRouter");
    await typeInto(keyField(view.container), "sk-fixture-router");
    await click(buttons(view.container, "Connect API key")[0]);
    // Fields wait for the save, so it cannot overwrite edits made meanwhile.
    expect(keyField(view.container).closest("fieldset")?.disabled).toBe(true);
    // The main model's connection opens while the first key still saves.
    await manage();
    expect(titles(view.container)).toEqual(["DeepSeek"]);
    await act(async () => {
      finishSave.resolve({ ...deepseekCredential, id: "cred-openrouter", provider: "openrouter" });
    });
    expect(titles(view.container)).toEqual(["DeepSeek"]);
    // The finished save's slot picker does not take over.
    expect(pickerOptions()).toEqual([]);
  } finally {
    await view.unmount();
  }
});

it("renames a connection", async () => {
  models.rename.mockResolvedValue({ ok: true });
  models.credentials.mockResolvedValue([deepseekCredential, workCredential]);
  const view = await renderSettings();
  try {
    await openProvider("DeepSeek (Work)");
    const input = await renameField(view.container);
    expect(input.value).toBe("Work");
    await typeInto(input, "Client work");
    await act(async () => {
      input.form?.requestSubmit();
    });
    expect(models.rename).toHaveBeenCalledWith({
      credentialId: "cred-deepseek-work",
      label: "Client work",
    });
  } finally {
    await view.unmount();
  }
});

it("renames once, holds Save meanwhile, then reads the connections again", async () => {
  const renaming = deferred<{ ok: true }>();
  models.rename.mockReturnValue(renaming.promise);
  models.credentials.mockResolvedValue([deepseekCredential, workCredential]);
  const view = await renderSettings();
  try {
    await openProvider("DeepSeek (Work)");
    const input = await renameField(view.container);
    await typeInto(input, "Client work");
    const save = () => input.form?.querySelector<HTMLButtonElement>('button[type="submit"]');
    await act(async () => {
      input.form?.requestSubmit();
      input.form?.requestSubmit();
    });
    expect(models.rename).toHaveBeenCalledTimes(1);
    expect(save()?.disabled).toBe(true);
    expect(save()?.textContent).toBe("Saving…");

    const reads = models.credentials.mock.calls.length;
    models.credentials.mockResolvedValue([
      deepseekCredential,
      { ...workCredential, label: "Client work" },
    ]);
    await act(async () => renaming.resolve({ ok: true }));
    // A saved name closes its field.
    await vi.waitFor(() => expect(input.isConnected).toBe(false));
    expect(models.credentials.mock.calls.length).toBeGreaterThan(reads);
  } finally {
    await view.unmount();
  }
});

it("says why a rename failed and offers Save again", async () => {
  models.rename.mockRejectedValue({ code: "INTERNAL_SERVER_ERROR" });
  models.credentials.mockResolvedValue([deepseekCredential, workCredential]);
  const view = await renderSettings();
  try {
    await openProvider("DeepSeek (Work)");
    const input = await renameField(view.container);
    await typeInto(input, "Client work");
    await act(async () => {
      input.form?.requestSubmit();
    });
    await vi.waitFor(() =>
      expect(vi.mocked(toast.error)).toHaveBeenCalledWith("Could not rename connection"),
    );
    const save = input.form?.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(save?.disabled).toBe(false);
    expect(save?.textContent).toBe("Save");
  } finally {
    await view.unmount();
  }
});

it("shows what a disconnect left, not a read sent before it", async () => {
  models.credentials.mockResolvedValue([deepseekCredential, workCredential]);
  const queryClient = testQueryClient();
  const first = await renderSettings(true, queryClient);
  await first.unmount();

  // The revisit's background read still lists Work when the disconnect lands.
  let releaseStale: () => void = () => undefined;
  models.credentials
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseStale = () => resolve([deepseekCredential, workCredential]);
        }),
    )
    .mockResolvedValue([deepseekCredential]);
  const view = await renderSettings(true, queryClient);
  try {
    expect(providerNames()).toContain("DeepSeek (Work)");
    await openProvider("DeepSeek (Work)");
    await confirmDisconnect(view.container);
    await act(async () => releaseStale());
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(providerNames()).not.toContain("DeepSeek (Work)");
  } finally {
    await view.unmount();
  }
});

it("shows localized errorText guidance instead of raw error.message when saving a media model fails", async () => {
  models.credentials.mockResolvedValue([deepseekCredential]);
  models.media.mockResolvedValue({
    image: {
      options: [
        {
          provider: "deepseek",
          connectionLabel: "DeepSeek",
          credentialId: deepseekCredential.id,
          modelId: "image-1",
          label: "Image One",
        },
        {
          provider: "deepseek",
          connectionLabel: "DeepSeek",
          credentialId: deepseekCredential.id,
          modelId: "image-2",
          label: "Image Two",
        },
      ],
      selected: { credentialId: deepseekCredential.id, modelId: "image-1" },
    },
    video: { options: [], selected: null },
  });
  models.setMedia.mockRejectedValueOnce(new TypeError("Failed to fetch"));

  const view = await renderSettings();
  try {
    const imageSection = await vi.waitFor(() => {
      const section = view.container.querySelector('[data-testid="model-role-image"]');
      expect(section).not.toBeNull();
      return section!;
    });
    await click(imageSection.querySelector('button[aria-label="Change Image model"]'));
    await choose("Image Two");
    await act(flush);

    expect(vi.mocked(toast.error)).toHaveBeenCalledWith("Could not reach the server");
  } finally {
    await view.unmount();
  }
});
