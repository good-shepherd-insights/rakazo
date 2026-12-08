import { expect, test } from "@playwright/test";
import type { MediaModelsView } from "@rakazo/contracts";
import {
  captureScreenshot,
  completeOnboarding,
  openModelConnection,
  openUserSettings,
  pickReopenedModel,
  rpc,
  signup,
} from "../helpers/helpers";

test.afterEach(async ({ page }) => {
  // Finish intercepted responses before the browser context is disposed.
  await page.unrouteAll({ behavior: "wait" });
});

test("model settings cleanup frames", { tag: "@nightly" }, async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const stamp = Date.now();
  await signup(page, `model-cleanup-${stamp}@rakazo.test`, "password12", "Model Preview");
  await completeOnboarding(page);

  // Keep account persistence real; the harness supplies offline provider verification.
  // Hide the deployment default so the first frame exercises the empty-provider state.
  let providerConnected = false;
  await page.route("**/rpc/me", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { json: Record<string, unknown> };
    body.json.needsModel = !providerConnected;
    await route.fulfill({ response, json: body });
  });
  await openUserSettings(page, "models");
  const mainList = page.getByTestId("model-role-main");
  await expect(mainList.getByTestId("model-role-default")).toContainText("Connect a model");
  const dialog = await openModelConnection(page, "OpenRouter");
  await expect(dialog.getByLabel("API key")).toBeVisible();
  await captureScreenshot(page, testInfo, "model-settings-cleanup-1-not-connected");

  await dialog.getByLabel("API key").fill("rejected-fixture-key");
  await dialog.getByRole("button", { name: "Connect API key", exact: true }).click();
  await expect(
    dialog.getByText("API key was rejected by the provider.", { exact: true }),
  ).toBeVisible();
  const rejected = await rpc<Array<{ provider: string }>>(page, "models/credentials", {});
  expect(rejected.some((credential) => credential.provider === "openrouter")).toBe(false);
  await captureScreenshot(page, testInfo, "model-settings-cleanup-1a-rejected-key");

  // Connecting from the empty first slot makes the provider's model the main model.
  await dialog.getByLabel("API key").fill("fake-cleanup-api-key");
  providerConnected = true;
  await dialog.getByRole("button", { name: "Connect API key", exact: true }).click();
  await expect(dialog).toBeHidden();
  await pickReopenedModel(page);
  const primary = mainList.getByTestId("model-role-row-1");
  await expect(primary).toContainText("OpenRouter");
  const addFallback = mainList.getByRole("button", { name: "Add fallback", exact: true });
  await expect(addFallback).toBeVisible();
  await captureScreenshot(page, testInfo, "model-settings-cleanup-2-connected");

  const model = primary.getByRole("button", { name: /^Change / });
  await model.click();
  const options = page.getByRole("listbox", { name: "Model options" });
  await expect(options).toBeVisible();
  await captureScreenshot(page, testInfo, "model-settings-cleanup-3-model-dropdown-open");

  // The popup must paint above the settings scroll pane, including its lower edge.
  const popup = page.locator('[data-slot="popover-content"]');
  await expect(popup).toBeVisible();
  expect(
    await popup.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      const hit = document.elementFromPoint(bounds.x + bounds.width / 2, bounds.bottom - 2);
      return hit !== null && element.contains(hit);
    }),
  ).toBe(true);
  const search = page.getByRole("combobox", { name: "Search models" });
  await expect(search).toBeFocused();
  await search.fill("gpt");
  const firstModel = await options.getByRole("option").first().locator("span").first().innerText();
  await search.press("Home");
  await search.press("Enter");
  await expect(popup).toBeHidden();
  await expect(primary).toContainText(firstModel);
  await primary.getByRole("button", { name: /^Change / }).click();
  await expect(search).toBeFocused();
  await search.press("Escape");
  await expect(popup).toBeHidden();
  await primary.getByRole("button", { name: /^Change / }).click();
  await expect(search).toBeFocused();
  await mainList.getByRole("heading", { name: "Main model", exact: true }).click();
  await expect(popup).toBeHidden();

  // Choosing a fallback saves it at once; there is no separate save step.
  await addFallback.click();
  await expect(options).toBeVisible();
  await captureScreenshot(page, testInfo, "model-settings-cleanup-4-backup-menu-open");
  const backupItem = options.getByRole("option").first();
  const backupLabel = (await backupItem.innerText()).trim();
  await backupItem.click();
  await expect(options).toBeHidden();
  await expect(mainList.getByTestId("model-role-row-2")).toContainText(backupLabel);
  await expect.poll(async () => (await rpc<unknown[]>(page, "models/backups", {})).length).toBe(1);
  await mainList.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "model-settings-cleanup-5-backup-added");

  // A bot that keeps its own model sits behind a small count by the Main model heading.
  await page.route("**/rpc/bots/list", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { json: Array<Record<string, unknown>> };
    const [first, ...rest] = body.json;
    const pinned = first ? [{ ...first, modelProvider: "openrouter", modelId: firstModel }] : [];
    await route.fulfill({ response, json: { ...body, json: [...pinned, ...rest] } });
  });
  await page.reload();
  await openUserSettings(page, "models");
  const bots = page.getByTestId("space-bots-model");
  await expect(bots).toHaveText("1");
  await captureScreenshot(page, testInfo, "model-settings-cleanup-6-bot-own-model");
  await bots.click();
  await expect(page.getByRole("button", { name: "Use main model", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "model-settings-cleanup-7-bot-own-model-open");
});

test("image and video models are chosen from the connections that make them", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `media-models-${stamp}@rakazo.test`, "password12", "Media Models");
  await completeOnboarding(page);
  // A media-capable key connection, without a real key or the provider's live catalog.
  await page.route("**/rpc/models/credentials", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { json: unknown[] };
    await route.fulfill({
      response,
      json: {
        json: [
          ...body.json,
          {
            id: "media-key",
            provider: "openrouter",
            label: "OpenRouter",
            hasKey: true,
            isDefault: false,
          },
        ],
      },
    });
  });
  const option = (modelId: string, label: string) => ({
    credentialId: "media-key",
    modelId,
    label,
    provider: "openrouter",
    connectionLabel: "OpenRouter",
  });
  let view: MediaModelsView = {
    image: {
      options: [
        option("openai/gpt-image-2", "OpenAI: GPT Image 2"),
        option("google/gemini-2.5-flash-image", "Google: Gemini 2.5 Flash Image"),
      ],
      selected: { credentialId: "media-key", modelId: "openai/gpt-image-2" },
    },
    video: {
      options: [option("openai/sora-2", "OpenAI: Sora 2")],
      selected: { credentialId: "media-key", modelId: "openai/sora-2" },
    },
  };
  await page.route("**/rpc/models/media", (route) => route.fulfill({ json: { json: view } }));
  await page.route("**/rpc/models/setMedia", async (route) => {
    const { json } = route.request().postDataJSON() as {
      json: { role: "image" | "video"; credentialId: string; modelId: string };
    };
    view = {
      ...view,
      [json.role]: {
        ...view[json.role],
        selected: { credentialId: json.credentialId, modelId: json.modelId },
      },
    };
    await route.fulfill({ json: { json: view } });
  });
  await page.reload();
  await openUserSettings(page, "models");
  const image = page.getByRole("button", { name: "Change Image model" });
  await expect(image).toHaveText("OpenAI: GPT Image 2OpenRouter");
  await expect(page.getByRole("button", { name: "Change Video model" })).toHaveText(
    "OpenAI: Sora 2OpenRouter",
  );
  await image.click();
  await page.getByRole("option", { name: "Google: Gemini 2.5 Flash Image" }).click();
  await expect(image).toHaveText("Google: Gemini 2.5 Flash ImageOpenRouter");
  expect(view.image.selected).toEqual({
    credentialId: "media-key",
    modelId: "google/gemini-2.5-flash-image",
  });
  await page.getByTestId("model-role-video").scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "model-settings-media-models");
});
