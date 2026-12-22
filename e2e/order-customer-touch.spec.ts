import { test, expect, type Page, type BrowserContext } from "./guarded-test";
import { FIRESTORE_REST, gotoClean, mintUserToken, openSettings, wipeEmulator, writeEmulatorDocAsOwner } from "./helpers";

const PASSWORD = "password123";
const STORE_ID = "store_943_touch";
const CUSTOMER_ONE = "customer_943_maria";
const CUSTOMER_TWO = "customer_943_carlos";
const PRODUCT_ID = "product_943_touch";
const NOW = "2026-12-22T12:00:00.000Z";

let context: BrowserContext | null = null;
let page: Page | null = null;

test.beforeAll(async ({ browser }, testInfo) => {
  const isTouchProject = testInfo.project.name !== "desktop";
  context = await browser.newContext({
    viewport: isTouchProject ? { width: 390, height: 844 } : { width: 1280, height: 800 },
    hasTouch: isTouchProject,
    isMobile: isTouchProject,
  });
  await context.route((url) => [
    "firestore.googleapis.com", "identitytoolkit.googleapis.com", "securetoken.googleapis.com",
    "firebasestorage.googleapis.com", "storage.googleapis.com",
  ].includes(url.hostname) || url.hostname.endsWith(".firebaseio.com") || url.hostname.endsWith(".firebasestorage.app"), (route) => route.abort());
  page = await context.newPage();
  await wipeEmulator();

  // Fer's effective access is a normal authenticated member who owns the
  // selected store. This fixture deliberately does not use the platform admin.
  const email = "fer-selector-943@store-os.test";
  const owner = await mintUserToken(email, PASSWORD);
  const membership = { ownerUid: owner.uid, memberUids: [owner.uid], pendingInvites: [] };
  await writeEmulatorDocAsOwner("stores", STORE_ID, {
    id: STORE_ID, name: "Tienda de prueba 943", slug: "tienda-prueba-943", type: "on_demand",
    ...membership, createdAt: NOW, updatedAt: NOW,
  });
  await writeEmulatorDocAsOwner("adminStores", STORE_ID, {
    storeId: STORE_ID, name: "Tienda de prueba 943", slug: "tienda-prueba-943", type: "on_demand",
    ...membership, retainedPrivacyRequestCount: 0, createdAt: NOW, updatedAt: NOW,
  });
  await writeEmulatorDocAsOwner("customers", CUSTOMER_ONE, {
    id: CUSTOMER_ONE, storeId: STORE_ID, name: "María López", phone: "5511112222", createdAt: NOW, updatedAt: NOW,
  });
  await writeEmulatorDocAsOwner("customers", CUSTOMER_TWO, {
    id: CUSTOMER_TWO, storeId: STORE_ID, name: "Carlos Ruiz", phone: "5533334444", createdAt: NOW, updatedAt: NOW,
  });
  await writeEmulatorDocAsOwner("products", PRODUCT_ID, {
    id: PRODUCT_ID, storeId: STORE_ID, name: "Anillo de prueba táctil", sku: "E2E-943-ANILLO",
    category: "jewelry", price: 400, cost: 200, quantityOnHand: 0,
    status: "published", createdAt: NOW, updatedAt: NOW,
  });
  await gotoClean(page);
  if (await page.getByRole("heading", { name: "Entrar", exact: true }).count() === 0) {
    await openSettings(page);
    await page.getByRole("button", { name: /Entrar \/ Crear cuenta/ }).click();
  }
  await expect(page.getByRole("heading", { name: "Entrar", exact: true })).toBeVisible();
  await page.getByLabel("Correo").fill(email);
  await page.getByLabel("Contraseña").fill(PASSWORD);
  await page.getByRole("button", { name: "Entrar", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Entrar", exact: true })).toHaveCount(0);
  const profile = await fetch(`${FIRESTORE_REST}/users/${owner.uid}`, {
    headers: { Authorization: `Bearer ${owner.token}` },
  }).then((response) => response.json() as Promise<{ fields?: { role?: { stringValue?: string } } }>);
  expect(profile.fields?.role?.stringValue).toBe("member");
});

test.afterAll(async () => {
  await context?.close();
  context = null;
  page = null;
});

test("Fer-equivalent can select, change, reopen and save a complete order by touch", async ({}, testInfo) => {
  if (!page) throw new Error("test page was not initialized");
  const activate = async (locator: ReturnType<Page["getByRole"]>) => {
    if (testInfo.project.name !== "desktop") await locator.tap();
    else await locator.click();
  };
  await page.goto("http://localhost:5174/pedidos/nuevo");
  await page.evaluate(() => {
    document.documentElement.dataset.touchPointers = "0";
    document.addEventListener("pointerdown", (event) => {
      if (event.pointerType !== "touch") return;
      const root = document.documentElement;
      root.dataset.touchPointers = String(Number(root.dataset.touchPointers ?? "0") + 1);
    }, { passive: true });
  });
  const customer = page.getByRole("combobox", { name: "Cliente", exact: true });
  await expect(customer).toBeVisible();
  await activate(customer);
  await customer.fill("María");
  const maria = page.getByRole("option").filter({ hasText: "María López" });
  await expect(maria).toBeVisible();
  await activate(maria);
  await expect(customer).toHaveValue("María López");

  await activate(customer);
  await customer.fill("Carlos");
  const carlos = page.getByRole("option").filter({ hasText: "Carlos Ruiz" });
  await expect(carlos).toBeVisible();
  await activate(carlos);
  await expect(customer).toHaveValue("Carlos Ruiz");

  await activate(customer);
  await page.keyboard.press("Escape");
  await expect(customer).toHaveAttribute("aria-expanded", "false");
  await activate(customer);
  await expect(customer).toHaveAttribute("aria-expanded", "true");
  await customer.fill("María");
  await activate(page.getByRole("option").filter({ hasText: "María López" }));
  await expect(customer).toHaveValue("María López");

  const product = page.getByRole("combobox", { name: "Producto", exact: true }).first();
  await activate(product);
  await product.fill("Anillo de prueba táctil");
  await activate(page.getByRole("option").filter({ hasText: "Anillo de prueba táctil" }));
  await expect(product).toHaveValue("Anillo de prueba táctil");
  await page.getByLabel("Cantidad").first().fill("1");
  await page.getByLabel("Precio unitario").first().fill("400");
  const save = page.getByRole("button", { name: "Guardar pedido", exact: true });
  await expect(save).toBeEnabled();
  await activate(save);
  await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible();
  const orderHeading = page.getByRole("heading", { name: /María López/ });
  await expect(orderHeading).toBeVisible();
  const orderCard = page.locator("div.bg-surface").filter({ has: orderHeading }).first();
  await expect(orderCard).toContainText("Anillo de prueba táctil");
  await expect(orderCard).toContainText("Faltan 1 piezas");
  await expect(orderCard).toContainText("$400.00");

  if (testInfo.project.name !== "desktop") {
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    expect(Number(await page.locator("html").getAttribute("data-touch-pointers"))).toBeGreaterThan(0);
  }
});
