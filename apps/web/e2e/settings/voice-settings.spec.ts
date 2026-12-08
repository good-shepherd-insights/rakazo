import { expect, test } from "@playwright/test";
import { AI_DISCLOSURE_VERSION, AI_PRIVACY_URL } from "@rakazo/contracts";
import {
  captureScreenshot,
  completeOnboarding,
  openUserSettings,
  rpc,
  signup,
} from "../helpers/helpers";

test("automatic call language is opt-in and persists on this device", async ({
  page,
}, testInfo) => {
  await signup(page, `voice-language-${Date.now()}@rakazo.test`, "password12", "Voice Preview");
  await completeOnboarding(page);
  await openUserSettings(page, "voice");
  const setting = page.getByRole("switch", { name: "Detect call language automatically" });
  await expect(setting).not.toBeChecked();
  await setting.click();
  await expect(setting).toBeChecked();
  await setting.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "voice-automatic-language");
  await page.reload();
  await expect(setting).toBeChecked();
});

test("read-aloud asks before sharing voice data and cancel sends no speech", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(
    page,
    `voice-consent-${stamp}@rakazo.test`,
    "password12",
    "Voice Disclosure Preview",
  );
  await completeOnboarding(page);
  const composer = page.getByRole("combobox", { name: /Message/ });
  await composer.fill(`voice-consent-${stamp}`);
  await composer.press("Enter");
  const reply = page
    .getByTestId("message-bot-bubble")
    .filter({ hasText: `i handled: voice-consent-${stamp}` });
  await expect(reply).toBeVisible({ timeout: 20_000 });
  await rpc(page, "voice/connect", { provider: "scripted", apiKey: "fake-voice-key" });
  await page.goto("/app");
  await page.waitForURL(/\/app\/[^/]+$/);
  await expect(page.getByTestId("call-button")).toHaveAttribute("data-voice-ready", "");
  const recipient = {
    key: "voice-fixture",
    name: "Example speech server",
    detail: "https://speech.example.test",
    use: "voice",
    allowed: false,
  };
  await page.route("**/rpc/aiConsent/status", (route) =>
    route.fulfill({
      json: {
        json: { scope: "account-space", version: AI_DISCLOSURE_VERSION, recipients: [recipient] },
      },
    }),
  );
  let speechRequests = 0;
  let grants = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/voice/speak") speechRequests += 1;
    if (new URL(request.url()).pathname === "/rpc/aiConsent/allow") grants += 1;
  });
  const message = page.locator("[data-message-id]").filter({ has: reply }).last();
  const readAloud = page.getByRole("menuitem", { name: "Read aloud" });
  await message.hover();
  await message.getByRole("button", { name: "More" }).click();
  await expect(readAloud).toBeEnabled();
  await readAloud.click();
  const disclosure = page.getByRole("alertdialog");
  await expect(
    disclosure.getByRole("heading", { name: "Share voice data with Example speech server?" }),
  ).toBeVisible();
  await expect(disclosure.getByRole("link", { name: "Privacy policy" })).toHaveAttribute(
    "href",
    AI_PRIVACY_URL,
  );
  expect(speechRequests).toBe(0);
  expect(grants).toBe(0);
  await captureScreenshot(page, testInfo, "voice-data-sharing-disclosure");
  await disclosure.getByRole("button", { name: "Cancel" }).click();
  await expect(disclosure).toBeHidden();
  await message.hover();
  await message.getByRole("button", { name: "More" }).click();
  await expect(readAloud).toBeEnabled();
  expect(speechRequests).toBe(0);
  expect(grants).toBe(0);
});
