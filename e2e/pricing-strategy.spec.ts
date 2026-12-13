import { test as base, expect, type Page } from "@playwright/test";
import {
  ADMIN_EMAIL,
  FIRESTORE_REST,
  adminToken,
  gotoClean,
  loginAsFirstAdmin,
  switchToStore,
  toFields,
  writeEmulatorDoc,
} from "./helpers";

// #280 — Estrategia de precios, against the Firebase Emulator: propose →
// edit → save a category table, verify it SURVIVES a reload, verify deleting
// it survives a reload too, and verify saving never touches product prices.
// Runs in both the mobile (390px) and desktop projects — Fer edits on a phone.

const STORE_NAME = "Estrategia E2E";
const STORE_ID = "estrategia_e2e";
const CAT_ID = `${STORE_ID}__relojes`;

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
  // Self-contained fixture: one tiered store, one category, two cost clusters
  // (cheap 20/22 ×12, pricey 95 ×8) with consistent per-tier prices — the
  // generator must propose 2 bands with a $60 boundary.
  const uid = (await adminToken(ADMIN_EMAIL, "password123")).uid;
  const now = new Date().toISOString();
  await writeEmulatorDoc("stores", STORE_ID, {
    name: STORE_NAME,
    slug: STORE_ID,
    type: "inventory_tiered",
    ownerUid: uid,
    memberUids: [uid],
    defaultTierId: "t_retail",
    packaging: {
      materials: [{ id: "bolsa", name: "Bolsa", estimatedCost: 0.57 }],
      byTier: Object.fromEntries(["t_retail", "t_girly", "t_iconic"].map((id) => [id, { perPiece: [{ materialId: "bolsa", units: 1 }], perOrder: [] }])),
    },
    priceTiers: [
      { id: "t_retail", label: "Regular", order: 1 },
      { id: "t_girly", label: "Girly", order: 2 },
      { id: "t_iconic", label: "Iconic", order: 3 },
    ],
    createdAt: now,
    updatedAt: now,
  });
  await writeEmulatorDoc("adminStores", STORE_ID, { storeId: STORE_ID, ownerUid: uid, memberUids: [uid] });
  await writeEmulatorDoc("categories", CAT_ID, {
    storeId: STORE_ID,
    name: "Relojes",
    slug: "relojes",
    sortOrder: 1,
    active: true,
    createdAt: now,
    updatedAt: now,
  });
  const cheap = { t_retail: 290, t_girly: 230, t_iconic: 160 };
  const pricey = { t_retail: 310, t_girly: 260, t_iconic: 170 };
  let index = 0;
  for (const [cost, prices] of [
    ...Array.from({ length: 8 }, () => [20, cheap] as const),
    ...Array.from({ length: 4 }, () => [22, cheap] as const),
    ...Array.from({ length: 8 }, () => [95, pricey] as const),
  ]) {
    index += 1;
    await writeEmulatorDoc("products", `estrategia_p${index}`, {
      storeId: STORE_ID,
      name: `Reloj e2e ${index}`,
      category: "other",
      categoryIds: [CAT_ID],
      isPublic: true,
      status: "published",
      cost,
      prices,
      quantityOnHand: 1,
      createdAt: now,
      updatedAt: now,
    });
  }
  await writeEmulatorDoc("products", "estrategia_alessandra", {
    storeId: STORE_ID,
    name: "Alessandra",
    category: "other",
    categoryIds: [CAT_ID],
    isPublic: true,
    status: "published",
    cost: 27.63,
    prices: { t_retail: 125, t_girly: 95, t_iconic: 45 },
    quantityOnHand: 1,
    createdAt: now,
    updatedAt: now,
  });
  // #289: representative volume — a real catalog, not a convenient 2-object
  // fixture. 260 extra pieces (200 Relojes with the same two cost clusters,
  // every 5th sold out; 60 in another category) on top of the 20 above.
  const now2 = new Date().toISOString();
  const auth = await adminToken(ADMIN_EMAIL, "password123");
  const batchWrite = async (id: string, data: Record<string, unknown>) => {
    const response = await fetch(`${FIRESTORE_REST}/products/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.token}` },
      body: JSON.stringify({ fields: toFields(data) }),
    });
    if (!response.ok) throw new Error(`seed ${id}: ${response.status}`);
  };
  const cycle = [20, 22, 95];
  for (let i = 1; i <= 200; i += 1) {
    const cost = cycle[i % 3];
    const prices = cost < 60 ? { t_retail: 290, t_girly: 230, t_iconic: 160 } : { t_retail: 310, t_girly: 260, t_iconic: 170 };
    await batchWrite(`estrategia_vol_r${i}`, {
      storeId: STORE_ID, name: `Reloj volumen ${i}`, category: "other", categoryIds: [CAT_ID],
      isPublic: true, status: "published", cost, prices, quantityOnHand: i % 5 === 0 ? 0 : 1,
      createdAt: now2, updatedAt: now2,
    });
  }
  for (let i = 1; i <= 60; i += 1) {
    await batchWrite(`estrategia_vol_a${i}`, {
      storeId: STORE_ID, name: `Arete volumen ${i}`, category: "other", categoryIds: [`${STORE_ID}__aretes`],
      isPublic: true, status: "published", cost: 30, prices: { t_retail: 150, t_girly: 100, t_iconic: 60 },
      quantityOnHand: 1, createdAt: now2, updatedAt: now2,
    });
  }
  await writeEmulatorDoc("categories", `${STORE_ID}__aretes`, {
    storeId: STORE_ID, name: "Aretes", slug: "aretes", sortOrder: 2, active: true, createdAt: now2, updatedAt: now2,
  });
  sharedPage.on("pageerror", (error) => console.error(`[pageerror] ${error.message}\n${error.stack ?? ""}`));
  await switchToStore(sharedPage, STORE_NAME);
});

test.afterAll(async () => {
  await sharedPage?.context().close();
  sharedPage = null;
});

// #402: the explanation prose (supportReason/chosenReason) lives INSIDE a
// closed native <details> — open it before asserting on its text.
async function openHowComputed(page: Page) {
  await page.getByText("Cómo se calculó").click();
}

async function openStrategy(page: Page) {
  await gotoClean(page, "/productos/estrategia");
  await expect(page.getByRole("heading", { name: "Estrategia de precios" })).toBeVisible();
  const select = page.getByLabel("Categoría");
  await expect(select.locator(`option[value="${CAT_ID}"]`)).toBeAttached({ timeout: 15000 });
  await select.selectOption(CAT_ID);
  // The category summary card must be live before any interaction.
  await expect(page.getByText(/piezas en la categoría/)).toBeVisible({ timeout: 15000 });
}

test("propone dos bandas, Fer edita y guarda; la tabla persiste tras recargar", async ({ sharedPage: page }) => {
  await openStrategy(page);
  await openHowComputed(page);
  await expect(page.getByText(/Elegidas 2 bandas/)).toBeVisible();
  await page.getByRole("button", { name: /Editar esta propuesta/ }).click();
  await page.getByLabel("Iconic (pesos)").first().fill("165");
  await page.getByRole("button", { name: /Guardar tabla/ }).click();
  // #335 r4: saving now also records the rule-change event (one extra
  // emulator round-trip in the same action) — CI runners need headroom over
  // the default actionTimeout (#386 budget precedent).
  await expect(page.getByRole("button", { name: "Sin cambios" })).toBeVisible({ timeout: 20000 });

  // Reload: the saved table must come back exactly as saved.
  await openStrategy(page);
  await expect(page.getByLabel("Hasta $").first()).toHaveValue("60");
  await expect(page.getByLabel("Iconic (pesos)").first()).toHaveValue("165");
  await expect(page.getByText(/Si adoptaras esta tabla/)).toBeVisible();
});

test("guardar la tabla no cambia ningún precio de producto", async ({ sharedPage: page }) => {
  const auth = await adminToken(ADMIN_EMAIL, "password123");
  const response = await fetch(`${FIRESTORE_REST}/products/estrategia_p1`, {
    headers: { Authorization: `Bearer ${auth.token}` },
  });
  expect(response.ok).toBeTruthy();
  const doc = (await response.json()) as { fields: { prices: { mapValue: { fields: Record<string, { integerValue: string }> } } } };
  const prices = Object.fromEntries(
    Object.entries(doc.fields.prices.mapValue.fields).map(([k, v]) => [k, Number(v.integerValue)])
  );
  expect(prices).toEqual({ t_retail: 290, t_girly: 230, t_iconic: 160 });
});

test("quitar la tabla elimina las reglas y no resucita tras recargar", async ({ sharedPage: page }) => {
  await openStrategy(page);
  // The saved table must load into the editor before the remove button exists.
  await expect(page.getByRole("button", { name: /Guardar tabla|Sin cambios/ })).toBeVisible({ timeout: 15000 });
  await page.getByRole("button", { name: /Quitar tabla de esta categoría/ }).click();
  await page.getByRole("button", { name: "Quitar tabla", exact: true }).click();
  await expect(page.getByText("Tabla eliminada.")).toBeVisible({ timeout: 10000 });

  // Reload: the category is back to proposal mode — no saved table left.
  await openStrategy(page);
  await expect(page.getByRole("button", { name: /Editar esta propuesta/ })).toBeVisible({ timeout: 15000 });
  await expect(page.getByRole("button", { name: /Quitar tabla de esta categoría/ })).toHaveCount(0);
});

test("recorrido completo: revisar y aplicar precios desde Estrategia, sin salir de la categoría (#426)", async ({ sharedPage: page }, testInfo) => {
  // #386 family: this journey legitimately waits up to 60s for the apply
  // confirmation alone; the default 40s test timeout cut it short under
  // emulator load.
  test.setTimeout(120_000);
  // 1) Estrategia: proponer, editar la banda baja para el escenario Alessandra y guardar.
  await openStrategy(page);
  await openHowComputed(page);
  await expect(page.getByText(/Elegidas 2 bandas/)).toBeVisible();
  await page.getByRole("button", { name: /Editar esta propuesta/ }).click();
  await page.getByLabel("Regular (pesos)").first().fill("120");
  await page.getByLabel("Girly (pesos)").first().fill("90");
  await page.getByLabel("Iconic (pesos)").first().fill("60");
  await page.getByRole("button", { name: /Guardar tabla/ }).click();
  // #335 r4: saving now also records the rule-change event (one extra
  // emulator round-trip in the same action) — CI runners need headroom over
  // the default actionTimeout (#386 budget precedent).
  await expect(page.getByRole("button", { name: "Sin cambios" })).toBeVisible({ timeout: 20000 });

  // 2) La revisión se abre en la misma ruta y limita el cálculo a Relojes.
  await expect(page.getByText(/221 piezas en la categoría/)).toBeVisible();
  await page.getByRole("button", { name: /Revisar cambios/ }).click();
  await expect(page.getByRole("region", { name: "Impacto de precios de la categoría" })).toBeVisible();
  await expect(page).toHaveURL(/\/productos\/estrategia/);
  // Las 60 piezas de Aretes no entran en el cálculo de Relojes.
  await expect(page.getByText("Arete volumen 1", { exact: true })).toHaveCount(0);
  const reviewScreenshot = await page.screenshot({ path: testInfo.outputPath(`revision-${testInfo.project.name}.png`) });
  await testInfo.attach(`revision-${testInfo.project.name}`, { body: reviewScreenshot, contentType: "image/png" });

  // 3) Busca Alessandra entre las 221 piezas, selecciona solo esa pieza y confirma.
  await page.getByRole("button", { name: /Limpiar selección/ }).click();
  await page.getByLabel("Buscar producto").fill("Alessandra");
  await expect(page.getByRole("region", { name: "Cambios de la categoría" }).getByText("Alessandra", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Cambios de la categoría" }).getByText(/Costo de compra.*27\.63/)).toBeVisible();
  await page.getByRole("button", { name: /Seleccionar cambios seguros \(1\)/ }).click();
  await page.getByRole("button", { name: /Aplicar 3 precios en 1 producto/ }).click();
  await expect(page.getByRole("dialog", { name: "Confirmar cambios de precio" })).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Confirmar cambios de precio" }).getByText(/No se modifican costos ni existencias/)).toBeVisible();
  await page.getByRole("button", { name: "Confirmar y aplicar" }).click();
  const impactRegion = page.getByRole("region", { name: "Impacto de precios de la categoría" });
  await expect(impactRegion.getByRole("status")).toContainText("1 producto actualizado.", { timeout: 60000 });
  await expect(impactRegion.getByRole("alert")).toHaveCount(0);

  // 4) Verificación REST: SOLO precios autorizados; inventario, costos y otras categorías intactos.
  const auth = await adminToken(ADMIN_EMAIL, "password123");
  const read = async (id: string) => {
    const response = await fetch(`${FIRESTORE_REST}/products/${id}`, { headers: { Authorization: `Bearer ${auth.token}` } });
    expect(response.ok).toBeTruthy();
    const doc = (await response.json()) as { fields: Record<string, { integerValue?: string;doubleValue?: number }> };
    const number = (key: string) => Number(doc.fields[key]?.integerValue ?? doc.fields[key]?.doubleValue);
    return { doc, number };
  };
  const alessandra = await read("estrategia_alessandra");
  const pricey = await read("estrategia_p13"); // costo 95 → banda alta → Iconic 170 SIN cambio
  const other = await read("estrategia_vol_a1"); // otra categoría → intacto
  const prices = (entry: Awaited<ReturnType<typeof read>>) => {
    const map = entry.doc.fields.prices as unknown as { mapValue: { fields: Record<string, { integerValue?: string }> } };
    return Object.fromEntries(Object.entries(map.mapValue.fields).map(([tier, value]) => [tier, Number(value.integerValue)]));
  };
  expect(prices(alessandra)).toMatchObject({ t_retail: 120, t_girly: 90, t_iconic: 60 });
  expect(alessandra.number("quantityOnHand")).toBe(1); // inventario intacto
  expect(alessandra.number("cost")).toBe(27.63); // costo intacto
  expect(prices(pricey).t_iconic).toBe(170); // sin cambio: ya estaba en ese precio
  expect(pricey.number("quantityOnHand")).toBe(1);
  expect(prices(other).t_iconic).toBe(60); // otra categoría: intacta

  // #547: the public catalog publishes as a tiny versioned MANIFEST plus
  // segment docs (publicCatalogSegments/{slug}__{version}__{index}); the old
  // monolithic products field is gone. Read the manifest, then the segments
  // it references, and find Alessandra there — same anonymous contract the
  // storefront reader uses (loadPublicCatalogDoc).
  const publicResponse = await fetch(`${FIRESTORE_REST}/publicCatalogs/${STORE_ID}`, {
    headers: { Authorization: `Bearer ${auth.token}` },
  });
  expect(publicResponse.ok).toBeTruthy();
  type FirestoreValue = {
    stringValue?: string;
    integerValue?: string;
    doubleValue?: number;
    mapValue?: { fields: Record<string, FirestoreValue> };
    arrayValue?: { values?: FirestoreValue[] };
  };
  const publicFields = (await publicResponse.json() as { fields: Record<string, FirestoreValue> }).fields;
  const manifestVersion = publicFields.version?.stringValue;
  const segmentRefs = publicFields.segments?.arrayValue?.values ?? [];
  // Without segments this store never republished after the apply: the
  // manifest is the projection's contract, so its absence fails closed.
  expect(manifestVersion).toBeTruthy();
  expect(segmentRefs.length).toBeGreaterThan(0);
  const segmentDocs = await Promise.all(segmentRefs.map(async (ref) => {
    const response = await fetch(`${FIRESTORE_REST}/publicCatalogSegments/${ref.mapValue?.fields?.id?.stringValue}`, {
      headers: { Authorization: `Bearer ${auth.token}` },
    });
    expect(response.ok).toBeTruthy();
    return (await response.json() as { fields: Record<string, FirestoreValue> }).fields;
  }));
  const segmentProducts = segmentDocs.flatMap((fields) => fields.products?.arrayValue?.values ?? []);
  const publicAlessandra = segmentProducts
    .map((value) => value.mapValue?.fields)
    .find((fields) => fields?.name?.stringValue === "Alessandra");
  expect(publicAlessandra).toBeTruthy();
  const publicPrices = publicAlessandra?.prices?.mapValue?.fields;
  expect(Number(publicPrices?.t_retail?.integerValue ?? publicPrices?.t_retail?.doubleValue)).toBe(120);
  expect(Number(publicPrices?.t_girly?.integerValue ?? publicPrices?.t_girly?.doubleValue)).toBe(90);
  expect(Number(publicPrices?.t_iconic?.integerValue ?? publicPrices?.t_iconic?.doubleValue)).toBe(60);

  const appliedScreenshot = await page.screenshot({ path: testInfo.outputPath(`aplicado-${testInfo.project.name}.png`) });
  await testInfo.attach(`aplicado-${testInfo.project.name}`, { body: appliedScreenshot, contentType: "image/png" });
});
