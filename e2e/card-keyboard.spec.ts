import { test as base, expect, type Page } from "@playwright/test";
import { gotoClean, gotoSantiHome, loginAsFirstAdmin } from "./helpers";

let sharedPage: Page | null = null;
const test = base.extend<{ sharedPage: Page }>({
  sharedPage: async ({}, use) => {
    if (!sharedPage) throw new Error("sharedPage not initialized in beforeAll");
    await use(sharedPage);
  },
});

test.beforeAll(async ({ browser }) => {
  const context = await browser.newContext();
  sharedPage = await context.newPage();
  await loginAsFirstAdmin(sharedPage);
});

test.afterAll(async () => {
  await sharedPage?.context().close();
  sharedPage = null;
});

test("#667 abre una tarjeta de pedido con teclado y conserva la acción accesible", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await gotoClean(page, "/pedidos");
  // #715 (1.30.0) replaced the whole-card keyboard action with an explicit
  // «Editar pedido» button per card — a real Button: focusable, announced by
  // name, Enter-activatable. The #667 keyboard contract rides that control.
  const openOrder = page.getByRole("button", { name: "Editar pedido", exact: true }).first();
  await openOrder.focus();
  await expect(openOrder).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Editar pedido", exact: true })).toBeVisible();
});
