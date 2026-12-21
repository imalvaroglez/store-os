import { test as base, expect, type Page } from "./guarded-test";
import { FIRESTORE_REST, gotoClean, loginAsFirstAdmin, openSettings, switchToStore, writeEmulatorDocAsOwner } from "./helpers";

// Firestore REST PATCH without updateMask REPLACES the document, so a tier
// change must round-trip the full current store doc (read → merge → write),
// never a bare patch that would drop name/ownerUid/memberUids.
function decodeValue(value: Record<string, unknown>): unknown {
  if ("nullValue" in value) return null;
  if ("stringValue" in value) return value.stringValue;
  if ("booleanValue" in value) return value.booleanValue;
  if ("integerValue" in value) return Number(value.integerValue);
  if ("doubleValue" in value) return value.doubleValue;
  if ("arrayValue" in value) return (((value.arrayValue as { values?: unknown[] }).values) ?? []).map(decodeValue);
  if ("mapValue" in value) {
    const fields = (value.mapValue as { fields?: Record<string, unknown> }).fields ?? {};
    return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, decodeValue(v as Record<string, unknown>)]));
  }
  return undefined;
}

async function patchStoreTiers() {
  const response = await fetch(`${FIRESTORE_REST}/stores/store_joyeria`, {
    headers: { Authorization: "Bearer owner" },
  });
  if (!response.ok) throw new Error(`store read failed: ${response.status}`);
  const doc = (await response.json()) as { fields: Record<string, unknown> };
  const current = Object.fromEntries(Object.entries(doc.fields).map(([k, v]) => [k, decodeValue(v)]));
  await writeEmulatorDocAsOwner("stores", "store_joyeria", {
    ...current,
    // Joyería ships the canonical tiers (no minimums). Configure the story's
    // scenario: Mayoreo unlocks at 5 total pieces — data, not code.
    priceTiers: [
      { id: "t_retail", label: "Menudeo", order: 0 },
      { id: "t_wholesale", label: "Mayoreo", order: 1, minPieces: 5 },
    ],
    defaultTierId: "t_retail",
  });
}

// #701 — the admin order form recommends the content-qualified tier (shared
// qualification rules of the public cart) and only reprices on explicit
// confirmation. Synthetic fixtures on the local Firebase Emulator only.
let sharedPage: Page | null = null;
const test = base.extend<{ sharedPage: Page }>({
  sharedPage: async ({}, use) => {
    if (!sharedPage) throw new Error("sharedPage not initialized in beforeAll");
    await use(sharedPage);
  },
});

test.beforeAll(async ({ browser }, info) => {
  const ctx = await browser.newContext({ hasTouch: info.project.name === "mobile" });
  sharedPage = await ctx.newPage();
  await loginAsFirstAdmin(sharedPage);
  await switchToStore(sharedPage, "Joyería");
  await patchStoreTiers();
});

test.afterAll(async () => {
  await sharedPage?.context().close();
  sharedPage = null;
});

test("la 5ª pieza propone Mayoreo y aplicarlo reprices el pedido completo", async ({ sharedPage: page }) => {
  await gotoClean(page, "/pedidos/nuevo");
  await expect(page.getByRole("heading", { name: "Nuevo pedido", exact: true })).toBeVisible({ timeout: 20000 });
  await page.getByLabel("Cliente", { exact: true }).fill("Ana Torres");
  await page.getByLabel("Producto", { exact: true }).first().fill("Cadena de plata 925");

  // 4 pieces: no recommendation.
  const quantity = page.getByLabel(/Cantidad/).first();
  await quantity.fill("4");
  await expect(page.getByRole("status")).toHaveCount(0);

  // The 5th piece crosses the configured minimum → the banner offers Mayoreo.
  await quantity.fill("5");
  const banner = page.getByRole("status");
  await expect(banner).toBeVisible();
  await expect(banner).toContainText("Este pedido ya califica para precio Mayoreo. ¿Deseas aplicarlo a todas las piezas?");

  // Prices only change on confirmation: Menudeo 900 → Mayoreo 700.
  await expect(page.getByLabel("Precio unitario", { exact: true }).first()).toHaveValue("900");
  await page.getByRole("button", { name: "Aplicar precio Mayoreo" }).click();
  await expect(page.getByLabel("Precio unitario", { exact: true }).first()).toHaveValue("700");
  await expect(page.getByRole("status")).toHaveCount(0);

  // The decision survives the save round-trip (5 × 700 = $3,500.00).
  await page.getByRole("button", { name: "Guardar pedido", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible({ timeout: 20000 });
  await expect(page.getByText("$3,500.00").first()).toBeVisible({ timeout: 10000 });
});

test("conservar precios actuales no toca las líneas ni repite el aviso en la banda", async ({ sharedPage: page }) => {
  await gotoClean(page, "/pedidos/nuevo");
  await expect(page.getByRole("heading", { name: "Nuevo pedido", exact: true })).toBeVisible({ timeout: 20000 });
  await page.getByLabel("Cliente", { exact: true }).fill("Ana Torres");
  await page.getByLabel("Producto", { exact: true }).first().fill("Cadena de plata 925");
  const quantity = page.getByLabel(/Cantidad/).first();
  await quantity.fill("5");
  await expect(page.getByRole("status")).toBeVisible();

  await page.getByRole("button", { name: "Conservar precios actuales" }).click();
  await expect(page.getByRole("status")).toHaveCount(0);
  await expect(page.getByLabel("Precio unitario", { exact: true }).first()).toHaveValue("900");

  // Same commercial condition (6 pieces): the rejected offer stays hidden.
  await quantity.fill("6");
  await expect(page.getByRole("status")).toHaveCount(0);
});

test("#923 · Partner conserva el acuerdo al cobrar el neto y al editar su ficha", async ({ sharedPage: page }, info) => {
  test.setTimeout(90000);
  const name = "Distribución de prueba";
  const width = info.project.name === "mobile" ? 390 : 1280;
  const capture = async (state: string, fullPage = false) => {
    await expect(page.locator("[data-toast-host=true]")).toBeHidden({ timeout: 10000 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(state + ".png"), fullPage, animations: "disabled" });
  };
  await writeEmulatorDocAsOwner("products", "partner-product", {
    storeId: "store_joyeria", name: "Pieza partner", sku: "TEST923", category: "jewelry", quantityOnHand: 5,
    cost: 50, prices: { t_retail: 100, t_wholesale: 90 }, status: "published", createdAt: "2026-10-01", updatedAt: "2026-10-01",
  });
  await page.setViewportSize({ width, height: 844 });
  await gotoClean(page, "/clientes");
  await page.getByRole("button", { name: "+ Agregar" }).click();
  await page.getByLabel("Nombre", { exact: true }).fill(name);
  await page.getByLabel("Tipo de cliente").selectOption("partner");
  const suggested = page.getByLabel("Comisión sugerida (%)", { exact: true });
  await suggested.fill("20");
  await capture("customer");
  await page.getByRole("button", { name: "Guardar cliente" }).click();
  await expect(suggested).toHaveCount(0);
  await expect(page.getByText(name, { exact: true })).toBeVisible();
  await gotoClean(page, "/pedidos/nuevo");
  const customer = page.getByLabel("Cliente", { exact: true });
  await expect(customer).toBeVisible();
  const discard = page.getByRole("button", { name: "Descartar", exact: true });
  if (await discard.isVisible()) await discard.click();
  const rate = page.getByLabel("Comisión del partner (%)", { exact: true });
  await customer.fill("Ana Torres");
  await expect(rate).toHaveCount(0);
  await customer.fill(name);
  await expect(rate).toHaveValue("20");
  await page.getByLabel("Producto", { exact: true }).first().fill("Pieza partner");
  await page.getByLabel("Producto", { exact: true }).first().press("Tab");
  await page.getByLabel("Estado del pedido").selectOption("confirmed");
  const summary = page.getByLabel("Resumen detallado del pedido");
  await expect(summary).toContainText("Neto a cobrar$80.00");
  await expect(summary).toContainText("Ganancia$30.00");
  await capture("order", true);
  await summary.evaluate(element => element.scrollIntoView({ block: "center" }));
  await capture("summary");
  if (width === 390) {
    await page.setViewportSize({ width: 320, height: 800 });
    await summary.evaluate(element => element.scrollIntoView({ block: "center" }));
    await capture("order-320");
    await page.setViewportSize({ width, height: 844 });
  }
  const save = page.getByRole("button", { name: "Guardar pedido", exact: true });
  if (width === 390) await save.tap();
  else await save.press("Enter");
  await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible();
  await page.getByLabel("Tipo de cliente").selectOption("partner");
  await page.getByRole("combobox", { name: "Cliente", exact: true }).selectOption({ label: name });
  await expect(page.getByRole("heading", { name: new RegExp(name) })).toBeVisible();
  const button = (label: string) => page.getByRole("button", { name: label, exact: true });
  await expect(page.getByRole("button", { name: /Activos/ })).toContainText("$80.00");
  await capture("filters", true);
  await page.getByRole("heading", { name: new RegExp(name) }).evaluate(element => element.scrollIntoView({ block: "start" }));
  await capture("active");
  if (width === 390) {
    await page.setViewportSize({ width: 320, height: 800 });
    await capture("active-320");
    await page.setViewportSize({ width, height: 844 });
  }
  await button("Preparar").click();
  await button("Preparar pedido").click();
  await button("Marcar listo").click();
  await button("Entregar").click();
  const delivery = page.getByRole("dialog", { name: /entrega/i });
  await delivery.getByLabel("Entregar").fill("1");
  await capture("delivery");
  await button("Registrar entrega").click();
  await expect(delivery).toHaveCount(0);
  await button("Cobros").click();
  const sheet = page.getByRole("dialog", { name: /Cobros del pedido/ });
  for (const amount of ["30", "50"]) {
    const input = sheet.getByLabel("Monto", { exact: true });
    await input.fill(amount);
    await button("Registrar cobro").click();
    await expect(input).toHaveValue("");
    await expect(sheet).toContainText(amount === "30" ? "Saldo$50.00" : "Saldo$0.00");
    await capture("payment-" + amount);
  }
  await sheet.getByRole("button", { name: "Cerrar", exact: true }).click();
  await expect(page.getByText("Pagado", { exact: true }).first()).toBeVisible();
  await button("Ver detalle para compartir").click();
  await expect(page.getByLabel("Detalle del pedido")).toHaveValue(/Comisión retenida.*20%[\s\S]*Neto a cobrar.*80/);
  await capture("receipt");
  await gotoClean(page, "/clientes");
  await expect(page.getByText("Comisión 20%")).toBeVisible();
  await capture("profile", true);
  await page.getByText(name, { exact: true }).click();
  await expect(suggested).toHaveValue("20");
  await suggested.fill("25");
  await button("Guardar cliente").click();
  // The list can receive a local pending-write snapshot before the server
  // acknowledges the edit. Wait for the editor to finish, then reload.
  await expect(suggested).toHaveCount(0);
  await gotoClean(page, "/clientes");
  await expect(page.getByText("Comisión 25%")).toBeVisible();
  await gotoClean(page, "/pedidos");
  await expect(page.getByText("Partner · 20%")).toBeVisible();
  await gotoClean(page, "/pedidos/nuevo");
  await customer.fill(name);
  await expect(rate).toHaveValue("25");
  await openSettings(page);
  await page.locator("button", { hasText: "Lujo" }).first().click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "luxury");
  await gotoClean(page, "/pedidos");
  await page.getByLabel("Tipo de cliente").selectOption("partner");
  await expect(page.getByText("Partner · 20%")).toBeVisible();
  await capture("dark", true);
});
