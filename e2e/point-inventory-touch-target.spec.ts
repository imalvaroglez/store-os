import { test, expect, type Page } from "./guarded-test";
import {
  ADMIN_EMAIL,
  adminToken,
  ensureStoreActive,
  gotoClean,
  signIn,
  signUp,
  writeEmulatorDoc,
  writeEmulatorDocAsOwner,
} from "./helpers";

const STORE_ID = "store_605_touch_target";
const STORE_NAME = "Bodega táctil 605";
const POINT_ID = `${STORE_ID}__vitrina`;
const POINT_NAME = "Vitrina de prueba";
const PRODUCT_ID = "product_605_touch_target";
const ENTRY_ID = "entry_605_touch_target";
const PRODUCT_NAME = "Anillo de cobre martillado";
const PASSWORD = "password123";
const NOW = new Date().toISOString();

test.beforeAll(async ({ browser }) => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    try {
      await signIn(page, ADMIN_EMAIL, PASSWORD);
    } catch {
      await signUp(page, ADMIN_EMAIL, PASSWORD);
    }
  } finally {
    await context.close();
  }

  const { uid } = await adminToken(ADMIN_EMAIL, PASSWORD);
  const membership = { ownerUid: uid, memberUids: [uid], pendingInvites: [] };
  await writeEmulatorDoc("stores", STORE_ID, {
    id: STORE_ID,
    name: STORE_NAME,
    slug: "bodega-tactil-605",
    type: "inventory_tiered",
    ...membership,
    createdAt: NOW,
    updatedAt: NOW,
  });
  await writeEmulatorDoc("adminStores", STORE_ID, {
    storeId: STORE_ID,
    name: STORE_NAME,
    slug: "bodega-tactil-605",
    type: "inventory_tiered",
    ...membership,
    retainedPrivacyRequestCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
  });
  await writeEmulatorDoc("products", PRODUCT_ID, {
    id: PRODUCT_ID,
    storeId: STORE_ID,
    name: PRODUCT_NAME,
    sku: "A605-ANILLO",
    category: "jewelry",
    isPublic: false,
    status: "published",
    availability: "available",
    cost: 150,
    prices: { t_retail: 420 },
    quantityOnHand: 1,
    createdAt: NOW,
    updatedAt: NOW,
  });
  await writeEmulatorDocAsOwner("points", POINT_ID, {
    id: POINT_ID,
    storeId: STORE_ID,
    name: POINT_NAME,
    active: true,
    priceTierId: "t_retail",
    commissionRate: 0.2,
    createdAt: NOW,
    updatedAt: NOW,
  });
  await writeEmulatorDocAsOwner("pointEntries", ENTRY_ID, {
    id: ENTRY_ID,
    storeId: STORE_ID,
    pointId: POINT_ID,
    productId: PRODUCT_ID,
    productName: PRODUCT_NAME,
    entryDate: "2026-11-30",
    quantity: 1,
    consumedQty: 0,
    markedPriceCents: 42000,
    unitCostCents: 15000,
    createdAt: NOW,
    updatedAt: NOW,
  });
});

async function openInventory(page: Page) {
  await signIn(page, ADMIN_EMAIL, PASSWORD);
  await gotoClean(page, "/ventas/puntos");
  await ensureStoreActive(page, STORE_NAME);
  await page.getByRole("button", { name: new RegExp(POINT_NAME) }).click();
  await expect(page.getByRole("region", { name: "Inventario del punto" })).toBeVisible();
}

test("la fila frecuente ofrece 40 px para toque y conserva la selección por teclado", async ({ browser }) => {
  const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  try {
    const page = await mobileContext.newPage();
    await openInventory(page);
    const checkbox = page.getByRole("checkbox", { name: PRODUCT_NAME });
    await expect(checkbox).toBeVisible();
    const label = checkbox.locator("xpath=..");
    const box = await label.boundingBox();
    expect(box, "etiqueta visible de la fila").not.toBeNull();
    expect(box!.height, "área táctil de la fila a 390 px").toBeGreaterThanOrEqual(40);
    await label.tap({ position: { x: box!.width - 6, y: box!.height - 2 } });
    await expect(checkbox).toBeChecked();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    ).toBeLessThanOrEqual(1);
  } finally {
    await mobileContext.close();
  }

  const desktopContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await desktopContext.newPage();
    await openInventory(page);
    const checkbox = page.getByRole("checkbox", { name: `Seleccionar ${PRODUCT_NAME}` });
    await expect(checkbox).toBeVisible();
    await checkbox.focus();
    await checkbox.press("Space");
    await expect(checkbox).toBeChecked();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    ).toBeLessThanOrEqual(1);
  } finally {
    await desktopContext.close();
  }
});

test("el control Piezas sigue accesible cuando la barra de selección aparece en móvil", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  try {
    const page = await context.newPage();
    await openInventory(page);
    const checkbox = page.getByRole("checkbox", { name: PRODUCT_NAME });
    await checkbox.check();
    const pieces = page.locator(`input[aria-label="Piezas de ${PRODUCT_NAME}"]:visible`).first();
    await expect(pieces).toBeVisible();
    await pieces.evaluate((element) => {
      const targetTop = 611;
      const currentTop = element.getBoundingClientRect().top;
      window.scrollBy(0, currentTop - targetTop);
    });
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const box = await pieces.boundingBox();
    expect(box, "control Piezas con barra activa").not.toBeNull();
    const hit = await page.evaluate(({ x, y, selector }) => {
      const target = document.elementFromPoint(x, y);
      const control = [...document.querySelectorAll<HTMLInputElement>(selector)].find((element) => element.getClientRects().length > 0);
      return {
        reachesControl: !!target && !!control && (target === control || control.contains(target)),
        target: target?.outerHTML.slice(0, 180) ?? "none",
      };
    }, { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2, selector: `input[aria-label="Piezas de ${PRODUCT_NAME}"]` });
    expect(hit.reachesControl, `la barra no debe interceptar Piezas; recibió ${hit.target}`).toBe(true);
  } finally {
    await context.close();
  }
});

// #622 — criterio 2: la misma fila, su captura y la barra de selección deben
// caber y seguir siendo operables en el teléfono más angosto (320 px), sin
// scroll horizontal ni controles tapados por la barra o el nav. La segunda
// fila usa un nombre largo con variante: su presentación tampoco puede abrir
// scroll horizontal ni encoger su área táctil (#622, hallazgo de nombres y
// variantes largas).
const LONG_PRODUCT_NAME = "Collar artesanal de piedras semipreciosas con engaste de latón pulido y cierre ajustable";
const LONG_VARIANT = { color: "Verde jade con vetas doradas", size: "Talla única extralarga" };

test("a 320 px la fila, la captura y la barra de selección quedan completas y operables", async ({ browser }) => {
  await writeEmulatorDoc("products", "product_622_long_name", {
    id: "product_622_long_name",
    storeId: STORE_ID,
    name: LONG_PRODUCT_NAME,
    sku: "A622-COLLAR",
    category: "jewelry",
    isPublic: false,
    status: "published",
    availability: "available",
    cost: 200,
    prices: { t_retail: 560 },
    quantityOnHand: 1,
    createdAt: NOW,
    updatedAt: NOW,
  });
  await writeEmulatorDocAsOwner("pointEntries", "entry_622_long_name", {
    id: "entry_622_long_name",
    storeId: STORE_ID,
    pointId: POINT_ID,
    productId: "product_622_long_name",
    productName: LONG_PRODUCT_NAME,
    variantColor: LONG_VARIANT.color,
    variantSize: LONG_VARIANT.size,
    entryDate: "2026-11-30",
    quantity: 2,
    consumedQty: 0,
    markedPriceCents: 56000,
    unitCostCents: 20000,
    createdAt: NOW,
    updatedAt: NOW,
  });
  const context = await browser.newContext({ viewport: { width: 320, height: 568 }, hasTouch: true });
  try {
    const page = await context.newPage();
    await openInventory(page);
    const longCheckbox = page.getByRole("checkbox", { name: new RegExp("Collar artesanal") });
    await expect(longCheckbox).toBeVisible();
    const longLabel = longCheckbox.locator("xpath=..");
    const longBox = await longLabel.boundingBox();
    expect(longBox, "etiqueta de la fila larga visible").not.toBeNull();
    expect(longBox!.height, "área táctil de la fila larga a 320 px").toBeGreaterThanOrEqual(40);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    ).toBeLessThanOrEqual(1);
    const checkbox = page.getByRole("checkbox", { name: PRODUCT_NAME });
    await expect(checkbox).toBeVisible();
    const label = checkbox.locator("xpath=..");
    const box = await label.boundingBox();
    expect(box, "etiqueta visible de la fila a 320 px").not.toBeNull();
    expect(box!.height, "área táctil de la fila a 320 px").toBeGreaterThanOrEqual(40);
    expect(box!.x, "la fila no se sale de la pantalla").toBeGreaterThanOrEqual(0);

    await label.tap({ position: { x: box!.width - 6, y: box!.height - 2 } });
    await expect(checkbox).toBeChecked();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    ).toBeLessThanOrEqual(1);

    // La barra de selección: sus tres acciones quedan visibles y dentro del
    // viewport, sin recorte horizontal.
    for (const name of ["Limpiar", "Retirar al almacén", "Registrar corte"]) {
      const action = page.getByRole("button", { name, exact: true });
      await expect(action).toBeVisible();
      const actionBox = await action.boundingBox();
      expect(actionBox, `${name} con caja medible`).not.toBeNull();
      expect(actionBox!.x, `${name} no recortado a la izquierda`).toBeGreaterThanOrEqual(0);
      expect(actionBox!.x + actionBox!.width, `${name} no recortado a la derecha`).toBeLessThanOrEqual(320);
    }

    // El control Piezas sigue alcanzable con la barra activa (la barra no lo
    // intercepta), igual que a 390 px.
    const pieces = page.locator(`input[aria-label="Piezas de ${PRODUCT_NAME}"]:visible`).first();
    await expect(pieces).toBeVisible();
    const piecesBox = await pieces.boundingBox();
    expect(piecesBox, "control Piezas con barra activa a 320 px").not.toBeNull();
    const hit = await page.evaluate(({ x, y, selector }) => {
      const target = document.elementFromPoint(x, y);
      const control = [...document.querySelectorAll<HTMLInputElement>(selector)].find((element) => element.getClientRects().length > 0);
      return {
        reachesControl: !!target && !!control && (target === control || control.contains(target)),
        target: target?.outerHTML.slice(0, 180) ?? "none",
      };
    }, { x: piecesBox!.x + piecesBox!.width / 2, y: piecesBox!.y + piecesBox!.height / 2, selector: `input[aria-label="Piezas de ${PRODUCT_NAME}"]` });
    expect(hit.reachesControl, `la barra no debe interceptar Piezas a 320 px; recibió ${hit.target}`).toBe(true);
  } finally {
    await context.close();
  }
});

// #622 — criterio 2, flujo de retiro a 320 px. Etiquetada @functions: corre
// en la sesión de CI que levanta el emulador de Functions; sin él, la
// comprobación fail-closed de operaciones pendientes deshabilita
// «Retirar al almacén» por diseño y este flujo no es ejercitable.
test("a 320 px el diálogo de retiro abre completo y cancelable @functions", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 320, height: 568 }, hasTouch: true });
  try {
    const page = await context.newPage();
    await openInventory(page);
    const checkbox = page.getByRole("checkbox", { name: PRODUCT_NAME });
    await checkbox.check();
    await page.getByRole("button", { name: "Retirar al almacén", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("heading", { name: "Retirar al almacén" })).toBeVisible();
    await expect(dialog.getByText(new RegExp(PRODUCT_NAME))).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    ).toBeLessThanOrEqual(1);
    const cancel = dialog.getByRole("button", { name: "Cancelar operación" });
    await expect(cancel).toBeVisible();
    const cancelBox = await cancel.boundingBox();
    expect(cancelBox, "acción de cancelar medible").not.toBeNull();
    expect(cancelBox!.x, "la acción de cancelar no se sale a la izquierda").toBeGreaterThanOrEqual(0);
    expect(cancelBox!.x + cancelBox!.width, "la acción de cancelar no se sale a la derecha").toBeLessThanOrEqual(320);
    await cancel.click();
    // #605: «Cancelar operación» descarta la captura — el diálogo cierra y la
    // fila vuelve a desmarcada. (La expectativa previa exigía la fila marcada
    // y solo pasaba cuando el click caía en el backdrop durante la animación
    // del panel; con tracing el click llega al botón y el fallo era
    // determinista — espécimen :277 del release 1.56.0.)
    await expect(dialog).toBeHidden();
    await expect(checkbox).not.toBeChecked();
  } finally {
    await context.close();
  }
});
