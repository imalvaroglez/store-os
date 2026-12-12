import { test as base, expect, type Page } from "@playwright/test";
import { FIRESTORE_REST, gotoClean, loginAsFirstAdmin, switchToStore, writeEmulatorDocAsOwner } from "./helpers";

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

test.beforeAll(async ({ browser }) => {
  const ctx = await browser.newContext();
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
