import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  completeOnboarding,
  openUserSettings,
  rpc,
  signup,
} from "../helpers/helpers";

test("computers settings set the account's computer size, and a Space can set its own", async ({
  page,
}, testInfo) => {
  await signup(page, `computer-size-${Date.now()}@rakazo.test`, "password12", "Demo Customer");
  await completeOnboarding(page);
  await rpc(page, "spaces/create", { name: "Work" });
  const available = ["standard", "large", "xlarge"];
  const sizes: Record<string, string | null> = { account: "standard", space: null };
  await page.route("**/rpc/cloudComputers/size/get", (route) => {
    const scope: string = route.request().postDataJSON()?.json?.scope;
    const size = sizes[scope] ?? null;
    return route.fulfill({
      json: { json: { savedSize: size, size, available, canManage: true } },
    });
  });
  let sizedTo: unknown = null;
  await page.route("**/rpc/cloudComputers/size/set", async (route) => {
    sizedTo = route.request().postDataJSON()?.json;
    const { scope, size } = sizedTo as { scope: string; size: string | null };
    sizes[scope] = size;
    await route.fulfill({ json: { json: { ok: true } } });
  });
  await page.reload();
  const settings = await openUserSettings(page, "computer");
  const accountSize = settings.getByRole("combobox", { name: "Size", exact: true });
  await expect(accountSize).toHaveText("Standard");
  await expect(settings.getByText("Team Computer")).toHaveCount(0);
  await accountSize.click();
  await expect(page.getByRole("option", { name: /^Extra large/ })).toBeVisible();
  await captureScreenshot(page, testInfo, "computers-cloud-sizes");
  await page.getByRole("option", { name: /^Large/ }).click();
  await expect.poll(() => sizedTo).toEqual({ scope: "account", size: "large" });
  await expect(accountSize).toHaveText(/^Large/);
  await expect(settings.getByText("Applies on next start.")).toBeVisible();
  await captureScreenshot(page, testInfo, "computers-account-size");

  // A Space follows the account's size until it chooses its own.
  await page.goto("/app?settings=spaces");
  const spaces = page.getByTestId("user-settings");
  await spaces
    .getByRole("button", { name: /^Manage / })
    .first()
    .click();
  const overrides = spaces.getByTestId("space-setting-overrides");
  const spaceSize = overrides.getByRole("combobox", { name: "Computer size" });
  await expect(spaceSize).toHaveText("Same as yours");
  await spaceSize.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "space-computer-size-same");
  await spaceSize.click();
  await page.getByRole("option", { name: /^Large/ }).click();
  await expect.poll(() => sizedTo).toEqual({ scope: "space", size: "large" });
  await expect(spaceSize).toHaveText(/^Large/);
  await captureScreenshot(page, testInfo, "space-computer-size");
});
