import { test as base, expect, type Page } from "./guarded-test";
import { orderReference } from "../src/lib/orders";
import {
  adminToken,
  FIRESTORE_REST,
  PROJECT,
  toFields,
  ensureStoreActive,
  gotoClean,
  gotoSantiHome,
  loginAsFirstAdmin,
  openCatalog,
  seedOliviaPublicProjection,
  switchToStore,
  writeEmulatorDoc,
  writeEmulatorDocAsOwner,
} from "./helpers";

// Real end-to-end smoke against the Firebase Emulator. Firebase Auth persists to
// indexedDB, which Playwright's storageState does NOT capture — so the session
// can't be shared across separate contexts via storageState. Instead, each spec
// file creates ONE browser context in beforeAll, logs in once (wipe + signUp +
// seed), and reuses that same context's page for every test (indexedDB stays
// alive). This keeps the total seed invocations low (seedCloudIfEmpty flakes
// under repeated wipe+seed cycles).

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
});

test.afterAll(async () => {
  await sharedPage?.context().close();
  sharedPage = null;
});

test("store owner edits Olivia's storefront in place and the public projection survives reload", async ({ sharedPage: page }) => {
  const body = `Mensaje WYSIWYG ${Date.now()}`;
  await gotoClean(page);
  await ensureStoreActive(page, "Olivia");
  // Admin fixtures contain private records only; seed the two public docs this
  // route reads so it does not depend on unrelated migration side effects.
  await seedOliviaPublicProjection();
  await gotoClean(page, "/catalogo/olivia/editar");
  await page.getByRole("button", { name: "Editar sitio" }).click();
  // #386 family: the editor renders asynchronously after "Editar sitio"; under
  // emulator load the default 10s click budget is not always enough.
  const mainMessage = page.getByRole("button", { name: "Editar Mensaje principal" });
  await expect(mainMessage).toBeVisible({ timeout: 40000 });
  await mainMessage.click();
  await page.getByLabel("Mensaje principal").fill(body);
  await page.getByRole("button", { name: "Listo" }).click();
  await page.getByRole("button", { name: /^Guardar$/ }).click();
  await expect(page.getByRole("status").filter({ hasText: "Sitio público actualizado" })).toBeVisible();
  await expect(page.getByText(body)).toBeVisible();

  await page.reload();
  await expect(page.getByText(body)).toBeVisible();

  await gotoClean(page, "/catalogo/olivia");
  await expect(page.getByRole("button", { name: "Editar sitio" })).toHaveCount(0);
});

test("home renders seeded store with primary action", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await expect(page.getByRole("heading", { name: "Inicio", exact: true })).toBeVisible();
  await expect(page.getByText("¿Qué necesitas hacer hoy en Santi?")).toBeVisible();
  await expect(page.getByRole("button", { name: /Nuevo pedido/ })).toBeVisible();
  await expect(page.getByText("Tenis Jordan 1 Retro")).toBeVisible();
});

test("#664 el toast no tapa la acción de preparar del pedido en Inicio", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  const prepare = page.getByRole("button", { name: "Preparar", exact: true }).first();
  await prepare.scrollIntoViewIfNeeded();
  await prepare.click();

  const dialog = page.getByRole("dialog", { name: "¿Preparar este pedido?" });
  const confirm = dialog.getByRole("button", { name: "Preparar pedido", exact: true });
  await expect(confirm).toBeEnabled({ timeout: 3000 });
  await confirm.click();
  await expect(page.getByRole("status").filter({ hasText: "avanzado a «Preparando»" })).toBeVisible();

  // Contrato r2 (#664): la ausencia de solape se defiende para el escenario
  // canónico, pero a mitad de scroll el aviso PUEDE quedar sobre una acción —
  // el toque debe atravesar la píldora. Se verifica el estilo efectivo que
  // gobierna el hit-testing en el navegador real (jsdom no lo computa).
  const pillPointerEvents = await page
    .getByRole("status")
    .filter({ hasText: "avanzado a" })
    .last()
    .evaluate((node) => getComputedStyle(node).pointerEvents);
  expect(pillPointerEvents).toBe("none");

  const markReady = page.getByRole("button", { name: "Marcar listo", exact: true }).first();
  await expect(markReady).toBeVisible();
  const assertDoesNotOverlapToast = async (action: typeof markReady) => {
    const toast = page.getByRole("status").filter({ hasText: "avanzado a" }).last();
    const [actionBox, toastBox] = await Promise.all([action.boundingBox(), toast.boundingBox()]);
    expect(actionBox).toBeTruthy();
    expect(toastBox).toBeTruthy();
    expect(actionBox!.y + actionBox!.height <= toastBox!.y || actionBox!.y >= toastBox!.y + toastBox!.height).toBe(true);
  };
  await assertDoesNotOverlapToast(markReady);

  // A second success exercises the stacked-toast layout while the next action
  // remains visible and usable in the same card.
  await markReady.click();
  await expect(page.getByRole("status").filter({ hasText: "avanzado a «Listo»" })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "avanzado a" })).toHaveCount(2);
  await assertDoesNotOverlapToast(page.getByRole("button", { name: "Entregar", exact: true }).first());

  // A toast must not cover the controls in a real modal either. #664 r3:
  // pass-through pointer events do not make covered fields visible.
  await page.getByRole("button", { name: /^Ventas/ }).click();
  await page.getByRole("menuitem", { name: "Pedidos", exact: true }).or(page.getByRole("button", { name: "Pedidos", exact: true })).click();
  await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Cobros", exact: true }).first().click();
  const paymentsSheet = page.getByRole("dialog", { name: /^Cobros del pedido #/ });
  await expect(paymentsSheet).toBeVisible();
  await expect(paymentsSheet.getByLabel("Monto").first()).toBeVisible();
  const hostBox = await page.locator("[data-toast-host='true']").boundingBox();
  const sheetBox = await paymentsSheet.boundingBox();
  expect(hostBox).toBeTruthy();
  expect(sheetBox).toBeTruthy();
  // The provider measures the modal in a MutationObserver and applies the
  // placement on the next React commit. Wait for that layout state to settle
  // rather than sampling the frame immediately after the sheet opens.
  const host = page.locator("[data-toast-host='true']");
  const activeToasts = host.getByRole("status");
  if (await activeToasts.count()) {
    await expect(activeToasts.last()).toBeVisible();
    await expect.poll(() => host.evaluate((node) => {
      const sheet = document.querySelector<HTMLElement>('[role="dialog"][aria-label^="Cobros del pedido #"]');
      if (!sheet) return false;
      const boxes = (root: Element, selector: string) => [...root.querySelectorAll<HTMLElement>(selector)]
        .filter((element) => element.getClientRects().length > 0)
        .map((element) => element.getBoundingClientRect());
      const toastBoxes = boxes(node, '[role="status"]');
      const controlBoxes = boxes(sheet, "button, input, select, textarea, [role=button]");
      return !toastBoxes.some((toast) => controlBoxes.some((control) =>
        toast.left < control.right && toast.right > control.left && toast.top < control.bottom && toast.bottom > control.top
      ));
    }), { timeout: 5000 }).toBe(true);
  }
});

test("store isolation: Santi product never appears on Joyería catalog", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await openCatalog(page);
  // Switch Santi -> Joyería via the in-app switcher.
  await page.locator("header button, aside button").filter({ hasText: "▾" }).filter({ visible: true }).first().click();
  await page.getByText("Joyería", { exact: true }).first().click();
  await page.waitForTimeout(500);
  await expect(page.getByText("Cadena de plata 925").first()).toBeVisible({ timeout: 10000 });
  await expect(page.getByText("Tenis Jordan 1 Retro")).toHaveCount(0);
});

test("store isolation: an order from another store cannot open by deep link", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await page.goto("/pedidos/order_joyeria_1", { waitUntil: "domcontentloaded" });
  await expect(page.getByText("Pedido no encontrado")).toBeVisible();
  await expect(page.getByText("Cadena de plata 925")).toHaveCount(0);
});

test("create a customer via the sheet form", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  const name = `Cliente E2E ${Date.now()}`;
  await gotoClean(page, "/clientes"); // #454: la hoja vive dentro del área Ventas — los flujos navegan por ruta
  await expect(page.getByRole("heading", { name: "Clientes", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "+ Agregar" }).click();
  await expect(page.getByRole("heading", { name: "Agregar cliente" })).toBeVisible();
  await page.getByRole("textbox", { name: "Nombre", exact: true }).fill(name);
  await page.getByLabel("Teléfono").fill("5500000000");
  await page.getByRole("button", { name: "Guardar cliente" }).click();
  await expect(page.getByText(name)).toBeVisible();
});

test("create a product and it appears in the catalog", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  const name = `Producto E2E ${Date.now()}`;
  await openCatalog(page);
  await page.getByRole("button", { name: "+ Agregar" }).click();
  await page.getByRole("textbox", { name: "Nombre", exact: true }).fill(name);
  await page.getByLabel("Precio de venta").fill("999");
  // Publish validation requires a primary category. Santi has seeded categories
  // (Perfumes/Tenis/Gorras) after migration; pick one to satisfy it.
  // getByRole, no getByLabel: el label "Categoría" del catálogo envuelve su <select>
  // y su texto incluye los nombres de las categorías — el rol checkbox evita el falso match.
  await page.getByRole("checkbox", { name: /Perfumes|Tenis|Gorras/ }).first().check();
  await page.getByRole("button", { name: "Guardar producto" }).click();
  await expect(page.getByText(name)).toBeVisible();
});

test("create an order and advance its status", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await gotoClean(page, "/pedidos"); // #454: la hoja vive dentro del área Ventas — los flujos navegan por ruta
  await page.getByRole("button", { name: "+ Nuevo" }).click();
  await expect(page.getByRole("heading", { name: "Nuevo pedido" })).toBeVisible();
  await page.getByLabel("Cliente").fill("María López");
  await page.getByLabel("Producto").fill("Perfume Baccarat Rouge 540");
  await page.getByRole("button", { name: "Guardar pedido" }).click();

  // The new order lands at "Preguntó"; the action starts the quoted state.
  const advance = page
    .getByRole("button", { name: /^(Cotizar|Confirmar|Preparar|Marcar listo|Entregar)$/ })
    .first();
  await expect(advance).toBeVisible();
  await advance.click();
  await page.waitForTimeout(200);

  // Persistence: gotoSantiHome reloads + normalizes; return to Pedidos.
  await gotoSantiHome(page);
  await gotoClean(page, "/pedidos"); // #454: la hoja vive dentro del área Ventas — los flujos navegan por ruta
  await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible();
  await expect(page.locator("h3").first()).toBeVisible();
});

test("#714 invalid order quantities stay out of summaries and block saving", async ({ sharedPage: page }, testInfo) => {
  await gotoSantiHome(page);
  await gotoClean(page, "/pedidos/nuevo");
  await expect(page.getByRole("heading", { name: "Nuevo pedido", exact: true })).toBeVisible();
  await page.getByLabel("Cliente", { exact: true }).fill("Carlos Ruiz");
  await page.getByLabel("Producto", { exact: true }).first().fill("Perfume Baccarat Rouge 540");
  const quantity = page.getByLabel(/Cantidad/).first();
  const price = page.getByLabel("Precio unitario", { exact: true }).first();
  await price.fill("300");
  const save = page.getByRole("button", { name: "Guardar pedido", exact: true });
  const detailedSummary = page.getByRole("group", { name: "Resumen detallado del pedido" });

  await quantity.fill("0");
  await expect(save).toBeDisabled();
  await expect(page.getByText("Corrige la cantidad a un entero positivo o elimina esta línea.")).toBeVisible();
  await expect(detailedSummary).toContainText("$0.00");
  if (testInfo.project.name === "mobile") {
    await expect(page.locator('[aria-label="Acciones del pedido"] [aria-label="Resumen del pedido"]')).toContainText("Total $0.00");
  }

  await quantity.fill("2");
  await expect(save).toBeEnabled();
  await expect(detailedSummary).toContainText("$600.00");
  await quantity.fill("");
  await expect(save).toBeDisabled();
  await expect(page.getByText("Corrige la cantidad a un entero positivo o elimina esta línea.")).toBeVisible();
  await expect(detailedSummary).toContainText("$0.00");
  if (testInfo.project.name === "mobile") {
    await expect(page.locator('[aria-label="Acciones del pedido"] [aria-label="Resumen del pedido"]')).toContainText("Total $0.00");
  }

  // This shared-page smoke suite reuses the browser context. Invalid captures
  // are intentionally recoverable, so discard this test's local draft before
  // the next editor scenario runs with its own customer.
  await page.reload({ waitUntil: "domcontentloaded" });
  const recoveredDraft = page.getByText(/Borrador recuperado/);
  await expect(recoveredDraft).toBeVisible();
  await page.getByRole("button", { name: "Descartar", exact: true }).click();
  await expect(recoveredDraft).toHaveCount(0);
});

test("@functions #568 entrega la última pieza desde Pedidos y la incorpora al primer surtido", async ({ sharedPage: page }, testInfo) => {
  await gotoSantiHome(page);
  await switchToStore(page, "Olivia");
  const suffix = Date.now();
  const customer = `Surtido ${suffix}`;
  const pointId = `store_olivia__e2e-${suffix}`;
  await writeEmulatorDocAsOwner("points", pointId, {
    id: pointId, storeId: "store_olivia", name: `Punto E2E ${suffix}`, active: true,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });

  await gotoClean(page, "/pedidos/nuevo");
  await page.getByRole("button", { name: "+ Nuevo cliente" }).click();
  await page.getByLabel("Nombre", { exact: true }).fill(customer);
  await page.getByLabel("Teléfono").fill("5500000000");
  await page.getByRole("button", { name: "Guardar cliente" }).click();
  await expect(page.getByRole("combobox", { name: "Cliente", exact: true })).toHaveValue(customer);
  await page.getByLabel("Producto").first().fill("Anillo de plata 925");
  await page.getByLabel("Cantidad").first().fill("1");
  await page.getByLabel("Precio unitario").first().fill("800");
  await page.getByRole("button", { name: "Guardar pedido" }).click();
  await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible();

  const heading = page.getByRole("heading", { name: new RegExp(customer) });
  const card = page.locator("div.bg-surface").filter({ has: heading }).first();
  await expect(card).toBeVisible();
  for (const action of ["Cotizar", "Confirmar"]) {
    await card.getByRole("button", { name: action, exact: true }).click();
  }
  await card.getByRole("button", { name: "Preparar", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Preparar pedido" }).click();
  await expect(card.getByRole("button", { name: "Marcar listo", exact: true })).toBeVisible();
  await card.getByRole("button", { name: "Marcar listo", exact: true }).click();
  await expect(card.getByRole("button", { name: "Entregar", exact: true })).toBeVisible();
  await card.getByRole("button", { name: "Entregar", exact: true }).click();
  const delivery = page.getByRole("dialog", { name: /entrega/i });
  const deliveryGeometry = await delivery.evaluate((dialog) => {
    const date = dialog.querySelector<HTMLInputElement>('input[type="date"]');
    const action = [...dialog.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Registrar entrega");
    const rect = dialog.getBoundingClientRect();
    return {
      dialogWidth: rect.width,
      dateWidth: date?.getBoundingClientRect().width ?? 0,
      actionWidth: action?.getBoundingClientRect().width ?? 0,
      clientWidth: dialog.clientWidth,
      scrollWidth: dialog.scrollWidth,
    };
  });
  expect(deliveryGeometry.dialogWidth).toBeLessThanOrEqual(page.viewportSize()?.width ?? 1280);
  expect(deliveryGeometry.dateWidth).toBeGreaterThan(0);
  expect(deliveryGeometry.dateWidth).toBeLessThanOrEqual(360);
  expect(deliveryGeometry.scrollWidth).toBeLessThanOrEqual(deliveryGeometry.clientWidth);
  if (testInfo.project.name === "mobile") expect(deliveryGeometry.actionWidth).toBeGreaterThanOrEqual(200);
  else expect(deliveryGeometry.actionWidth).toBeLessThan(deliveryGeometry.dialogWidth / 2);
  await delivery.getByLabel("Entregar").fill("1");
  await delivery.getByRole("button", { name: "Registrar entrega" }).click();
  await expect(card.getByText("Entregado", { exact: true })).toBeVisible();

  await gotoClean(page, "/ventas/puntos");
  await page.getByText(`Punto E2E ${suffix}`, { exact: true }).click();
  await page.getByRole("button", { name: "Usar como surtido inicial" }).click();
  const candidate = page.getByRole("button", { name: /Listo para surtir/ }).filter({ hasText: customer });
  await expect(candidate).toBeVisible();
  await candidate.click();
  const preview = page.getByRole("dialog", { name: "Vista previa del surtido inicial" });
  await preview.getByRole("checkbox", { name: /quedaron en este punto para venderse después/ }).check();
  await preview.getByRole("button", { name: /Surtir 1 pieza/ }).click();
  await expect(preview).toBeHidden();
  // Verify the durable result in the already-open point inventory. The success
  // toast is transient and can expire while emulator listeners settle.
  await expect(page.locator("p:visible").filter({ hasText: /^Anillo de plata 925$/ }).first()).toBeVisible({ timeout: 15000 });
});

test("order editor uses styled pickers and strict numeric fields", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await page.goto("/pedidos/nuevo", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(500);

  const customer = page.getByRole("combobox", { name: "Cliente", exact: true });
  await customer.click();
  await expect(page.getByRole("listbox")).toBeVisible();
  const seededCustomer = page.getByRole("option", { name: /María López/ });
  await expect(seededCustomer).toBeVisible({ timeout: 15000 });
  await seededCustomer.click();
  await expect(customer).toHaveValue("María López");

  const product = page.getByRole("combobox", { name: "Producto", exact: true }).first();
  await product.click();
  await expect(page.getByRole("listbox")).toBeVisible();
  await page.getByRole("option", { name: /Perfume Baccarat Rouge 540/ }).click();
  await expect(product).toHaveValue("Perfume Baccarat Rouge 540");
  await expect(page.locator("datalist")).toHaveCount(0);

  const quantity = page.getByLabel("Cantidad").first();
  await quantity.fill("2a.5");
  await expect(quantity).toHaveValue("25");
  const price = page.getByLabel("Precio unitario").first();
  await price.fill("175a.2.9");
  await expect(price).toHaveValue("175.29");
  const deposit = page.getByLabel("Anticipo");
  await deposit.fill("1000x.5");
  await expect(deposit).toHaveValue("1000.5");
});

test("inline customer creation keeps the order draft", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  // Earlier editor smoke tests intentionally leave an unsaved local draft.
  // This scenario starts a fresh capture so the editor does not restore that
  // prior customer/line state over the new inline-customer selection.
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith("store_os_order_draft_v3::")) localStorage.removeItem(key);
    }
  });
  await page.goto("/pedidos/nuevo", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(500);
  await page.getByLabel("Producto").first().fill("Tenis Jordan 1 Retro");
  await page.getByLabel("Cantidad").first().fill("2");
  await page.getByRole("button", { name: "+ Nuevo cliente" }).click();
  await expect(page.getByRole("heading", { name: "Nuevo cliente" })).toBeVisible();
  const name = `Cliente inline ${Date.now()}`;
  await page.getByLabel("Nombre", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Guardar cliente" }).click();
  await expect(page.getByRole("heading", { name: "Nuevo cliente" })).toHaveCount(0, { timeout: 20000 });
  await expect(page.getByRole("combobox", { name: "Cliente", exact: true })).toHaveValue(name);
  await expect(page.getByLabel("Cantidad").first()).toHaveValue("2");
  await expect(page.getByLabel("Producto").first()).toHaveValue("Tenis Jordan 1 Retro");
  await page.getByRole("button", { name: "Guardar pedido" }).click();
  await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible();
});

test("product history opens the exact received purchase without reading another store", async ({ sharedPage: page }) => {
  const suffix = Date.now().toString();
  const productId = `history_product_${suffix}`;
  const purchaseId = `history_purchase_${suffix}`;
  const orderIds = [`order_history_a_${suffix}_DC1597`, `order_history_b_${suffix}_AB1077`];
  const auth = await adminToken("admin@store.os", "password123");
  const writes = [
    { update: { name: `projects/${PROJECT}/databases/(default)/documents/products/${productId}`, fields: toFields({
      id: productId, storeId: "store_joyeria", name: "Reloj historial E2E", sku: "HIST-E2E", category: "jewelry",
      status: "draft", isPublic: false, prices: { t_retail: 100 }, quantityOnHand: 3, createdAt: "2026-12-01T12:00:00Z", updatedAt: "2026-12-01T12:00:00Z",
    }) } },
    { update: { name: `projects/${PROJECT}/databases/(default)/documents/purchases/${purchaseId}`, fields: toFields({
      id: purchaseId, storeId: "store_joyeria", name: "Recepción de reloj E2E", date: "2026-12-01", status: "received", receivedAt: "2026-12-02T12:00:00Z",
      lines: [{ productId, name: "Reloj historial E2E", quantity: 3, unitCost: 50 }], subtotal: 150, totalConfirmed: 150, createdAt: "2026-12-01T12:00:00Z", updatedAt: "2026-12-02T12:00:00Z",
    }) } },
  ];
  const seeded = await fetch(`${FIRESTORE_REST}:commit`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.token}` }, body: JSON.stringify({ writes }),
  });
  expect(seeded.ok, await seeded.text()).toBe(true);
  await Promise.all(orderIds.map((id, index) => writeEmulatorDocAsOwner("orders", id, {
    id, storeId: "store_joyeria", customerId: `history_customer_${index}`, customerName: `Clienta ${index + 1}`,
    items: [{ lineId: `line_${index}`, productId, productName: "Reloj historial E2E", quantity: 1, unitPrice: 100, subtotal: 100 }],
    deposit: 0, orderStatus: "delivered", paymentStatus: "unpaid", createdAt: "2026-12-02T12:00:00Z", updatedAt: "2026-12-02T12:00:00Z",
    deliveries: [{ id: `delivery_${index}`, orderId: id, storeId: "store_joyeria", deliveredAt: "2026-12-02", recordedAt: "2026-12-02T12:00:00Z", by: auth.uid, lines: [{ productId, quantity: 1 }] }],
  })));

  await gotoSantiHome(page);
  await switchToStore(page, "Joyería");
  await openCatalog(page);
  const card = page.getByRole("heading", { name: "Reloj historial E2E", exact: true }).locator("xpath=ancestor::*[contains(@class,'p-4')][1]");
  // exact:true — the card's sr-only keyboard action ("Editar Reloj historial
  // E2E") contains "historial", and role-name matching is substring by default.
  await card.getByRole("button", { name: "Historial", exact: true }).click();
  const purchaseLink = page.getByRole("link", { name: "Recepción de reloj E2E" });
  await expect(purchaseLink).toHaveAttribute("href", `/productos/compras?abrir=${purchaseId}`);
  await expect(page.getByRole("link", { name: "Pedido #DC1597" })).toHaveAttribute("href", `/pedidos/${orderIds[0]}/ver`);
  await expect(page.getByRole("link", { name: "Pedido #AB1077" })).toHaveAttribute("href", `/pedidos/${orderIds[1]}/ver`);
  const historyWidth = await page.evaluate(() => ({ viewport: window.innerWidth, document: document.documentElement.scrollWidth }));
  expect(historyWidth.document).toBeLessThanOrEqual(historyWidth.viewport);
  const [purchasePage] = await Promise.all([page.context().waitForEvent("page"), purchaseLink.click()]);
  await expect(purchasePage.getByRole("heading", { name: "Compra recibida" })).toBeVisible();
  await expect(purchasePage.getByRole("textbox", { name: "Nombre de la compra" })).toHaveValue("Recepción de reloj E2E");
  await expect(purchasePage.getByRole("textbox", { name: "Producto" })).toHaveValue("Reloj historial E2E");
  await purchasePage.close();
});

test("create a multi-line order with live totals", async ({ sharedPage: page }, testInfo) => {
  await gotoSantiHome(page);
  await page.goto("/pedidos/nuevo", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(500);
  await page.getByLabel("Cliente").fill("Carlos Ruiz");
  await page.getByLabel("Producto").first().fill("Perfume Baccarat Rouge 540");

  for (let index = 1; index <= 10; index++) {
    await page.getByRole("button", { name: "+ Agregar línea" }).click();
    const productFields = page.getByLabel("Producto");
    await productFields.first().fill(`Producto especial ${index}`);
    await page.getByLabel("Cantidad").first().fill(String(index + 1));
    await page.getByLabel("Precio unitario").first().fill("2000");
  }

  // .first(): the fixed action bar (#234) renders a second Total/Saldo on
  // mobile (hidden on desktop) — the summary's value is the first match.
  await expect(page.getByText("$132,200").first()).toBeVisible();
  if (testInfo.project.name === "mobile") {
    const actionBar = page.locator('[aria-label="Acciones del pedido"]');
    const summaryRows = actionBar.locator('[role="group"][aria-label="Resumen del pedido"] p');
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(actionBar).toBeVisible();
      await expect(page.getByRole("group", { name: "Resumen detallado del pedido" })).toBeVisible();
      expect(await page.getByRole("group", { name: "Resumen detallado del pedido" }).evaluate((element) => getComputedStyle(element).position)).toBe("static");
      await expect(summaryRows).toHaveText(["Piezas 66", "Total $132,200.00", "Saldo $132,200.00"]);
      for (const row of await summaryRows.all()) {
        await expect(row).toBeVisible();
        expect(await row.evaluate((element) => element.getBoundingClientRect().width)).toBeGreaterThan(0);
      }
      const geometry = await page.evaluate(() => {
        const bar = document.querySelector('[aria-label="Acciones del pedido"]')!.getBoundingClientRect();
        const nav = document.querySelector('nav[aria-label="Navegación principal"]')!.getBoundingClientRect();
        const saveButton = [...document.querySelectorAll('[aria-label="Acciones del pedido"] button')].find((button) => button.textContent?.trim() === "Guardar pedido")!;
        const save = saveButton.getBoundingClientRect();
        return { barBottom: bar.bottom, navTop: nav.top, saveBottom: save.bottom, overflow: document.documentElement.scrollWidth - innerWidth };
      });
      expect(Math.abs(geometry.barBottom - geometry.navTop)).toBeLessThanOrEqual(1);
      expect(geometry.saveBottom).toBeLessThanOrEqual(geometry.navTop);
      expect(geometry.overflow).toBeLessThanOrEqual(0);
    }
    const notes = page.getByLabel("Notas", { exact: true });
    for (const viewport of [{ width: 320, height: 568 }, { width: 320, height: 844 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      await notes.scrollIntoViewIfNeeded();
      await expect(notes).toBeInViewport();
      const geometry = await page.evaluate(() => {
        const notes = document.querySelector("main textarea")!.getBoundingClientRect();
        const bar = document.querySelector('[aria-label="Acciones del pedido"]')!.getBoundingClientRect();
        return { noteTop: notes.top, noteBottom: notes.bottom, barTop: bar.top, noteHeight: notes.height, overflow: document.documentElement.scrollWidth - innerWidth };
      });
      expect(geometry.noteHeight).toBeGreaterThan(0);
      expect(geometry.noteTop).toBeGreaterThanOrEqual(0);
      expect(geometry.noteBottom).toBeLessThanOrEqual(geometry.barTop + 1);
      expect(geometry.overflow).toBeLessThanOrEqual(0);
    }
  } else {
    // #971: en escritorio la franja sticky también muestra el resumen (una sola vez).
    await expect(page.locator('[aria-label="Acciones del pedido"] [aria-label="Resumen del pedido"]')).toBeVisible();
    await expect(page.locator('[aria-label="Acciones del pedido"] [aria-label="Resumen del pedido"]')).toContainText("Total $132,200.00");
    expect(await page.getByRole("group", { name: "Resumen detallado del pedido" }).evaluate((element) => getComputedStyle(element).position)).toBe("static");
  }
  await page.getByLabel("Anticipo").fill("132200");
  await expect(page.getByText("$0").first()).toBeVisible();
  if (testInfo.project.name === "mobile") {
    await expect(page.locator('[aria-label="Acciones del pedido"] [aria-label="Resumen del pedido"] p').nth(2)).toHaveText("Saldo $0.00");
  }
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).resolves.toBe(true);
  await page.getByRole("button", { name: "Guardar pedido" }).click();
  await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible();
});

test("orders can be searched and filtered by KPI", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await gotoClean(page, "/pedidos"); // #454: la hoja vive dentro del área Ventas — los flujos navegan por ruta
  await expect(page.getByRole("button", { name: /Activos/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Pendientes/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Completados/ })).toBeVisible();
  await page.getByRole("button", { name: /Pendientes/ }).click();
  // Seed-backed assertion (order_santi_2: Carlos Ruiz, status "asked" →
  // pending): independent of whether an earlier test created a customer.
  await expect(page.getByRole("heading", { name: /#SANTI2 · Carlos Ruiz/ })).toBeVisible();
  await page.getByLabel("Buscar pedidos").fill("Tenis Jordan");
  await expect(page.getByText(/Tenis Jordan 1 Retro/).first()).toBeVisible();

  const searchBox = await page.getByLabel("Buscar pedidos").boundingBox();
  const firstTitle = await page.locator("h3").first().boundingBox();
  expect(searchBox).toBeTruthy();
  expect(firstTitle).toBeTruthy();
  expect(firstTitle!.y - (searchBox!.y + searchBox!.height)).toBeGreaterThanOrEqual(16);
});

test("#806 repeated order-list hydration keeps each payment total with its source order", async ({ sharedPage: page }) => {
  const suffix = `qa806-${Date.now()}`;
  const targetId = `e2e_806_target_${suffix}1`;
  const neighborId = `e2e_806_neighbor_${suffix}2`;
  const targetName = `Objetivo ${suffix}`;
  const now = new Date().toISOString();
  const order = (id: string, customerName: string, unitPrice: number, receivedCents: number, orderStatus: "confirmed" | "cancelled") => ({
    id,
    storeId: "store_santi",
    customerId: "cust_santi_1",
    customerName,
    items: [{ lineId: `${id}-line`, productName: `Producto ${suffix}`, quantity: 1, unitPrice, subtotal: unitPrice }],
    deposit: 0,
    paymentsReceivedCents: receivedCents,
    paymentsRevision: 1,
    orderStatus,
    paymentStatus: "paid",
    createdAt: now,
    updatedAt: now,
    schemaVersion: 2,
  });

  await gotoSantiHome(page);
  await writeEmulatorDocAsOwner("orders", targetId, order(targetId, targetName, 900, 30000, "confirmed"));
  await writeEmulatorDocAsOwner("orders", neighborId, order(neighborId, `Vecino ${suffix}`, 500, 50000, "cancelled"));

  const auth = await adminToken("admin@store.os", "password123");
  const sourceResponse = await fetch(`${FIRESTORE_REST}/orders/${targetId}`, {
    headers: { Authorization: `Bearer ${auth.token}` },
  });
  const sourceText = await sourceResponse.text();
  expect(sourceResponse.ok, sourceText).toBe(true);
  const source = JSON.parse(sourceText) as { fields?: Record<string, { integerValue?: string }> };
  expect(source.fields?.paymentsReceivedCents?.integerValue).toBe("30000");
  expect(source.fields?.paymentsRevision?.integerValue).toBe("1");

  for (let load = 0; load < 5; load += 1) {
    await gotoSantiHome(page);
    await page.evaluate((marker: string) => {
      const windowWithSamples = window as Window & { __qa806TargetCardSamples?: string[] };
      windowWithSamples.__qa806TargetCardSamples = [];
      const capture = () => {
        for (const heading of document.querySelectorAll("h3")) {
          if (!heading.textContent?.includes(marker)) continue;
          const card = heading.closest(".bg-surface");
          if (card?.textContent && /recibido/i.test(card.textContent)) {
            windowWithSamples.__qa806TargetCardSamples?.push(card.innerText);
          }
        }
      };
      new MutationObserver(capture).observe(document.body, {
        subtree: true,
        childList: true,
        characterData: true,
      });
      capture();
    }, targetName);
    await page.getByRole("button", { name: /^Ventas/ }).click();
    await page.getByRole("menuitem", { name: "Pedidos", exact: true }).or(page.getByRole("button", { name: "Pedidos", exact: true })).click();
    await page.getByLabel("Buscar pedidos").fill(suffix);
    const targetHeading = page.getByRole("heading", {
      name: `#${orderReference(targetId)} · ${targetName}`,
    });
    const neighborHeading = page.getByRole("heading", {
      name: `#${orderReference(neighborId)} · Vecino ${suffix}`,
    });
    await expect(targetHeading).toBeVisible();
    const targetCard = targetHeading.locator("xpath=ancestor::div[contains(@class, 'bg-surface')][1]");
    const neighborCard = neighborHeading.locator("xpath=ancestor::div[contains(@class, 'bg-surface')][1]");
    // Tren 13-dic (#689/#742 × #806): la tarjeta cancelada aprobada muestra
    // Total + Total recibido + Por devolver — el vecino pagado suma $500.00
    // tres veces. La intención del guard (aislamiento por hidratación entre
    // tarjetas) se conserva: el objetivo jamás muestra el $500 del vecino.
    await expect(neighborCard.getByText("$500.00", { exact: true })).toHaveCount(3);
    await expect(targetCard.getByText("$300.00", { exact: true })).toBeVisible();
    await expect(targetCard.getByText("$600.00", { exact: true })).toBeVisible();
    await expect(targetCard.getByText("$500.00", { exact: true })).toHaveCount(0);

    const samples = await page.evaluate(() =>
      (window as Window & { __qa806TargetCardSamples?: string[] }).__qa806TargetCardSamples ?? []
    );
    expect(samples.length, `load ${load + 1} should capture the target card after its payment rows render`).toBeGreaterThan(0);
    for (const sample of samples) {
      expect(sample, `load ${load + 1} transient card sample`).toContain("$300.00");
      expect(sample, `load ${load + 1} transient card sample`).toContain("$600.00");
      expect(sample, `load ${load + 1} transient card sample`).not.toContain("$500.00");
    }
  }
});

test("una zona vacía de una tarjeta cancelada no ejecuta la acción del pedido vecino (#715)", async ({ sharedPage: page }, testInfo) => {
  const suffix = `hitbox-${Date.now()}`;
  const cancelledId = `e2e_715_cancelled_${Date.now()}`;
  const neighborId = `e2e_715_neighbor_${Date.now()}`;
  const now = new Date().toISOString();
  const makeOrder = (id: string, orderStatus: "cancelled" | "confirmed", customerId: string) => ({
    id,
    storeId: "store_santi",
    customerId,
    customerName: customerId === "cust_santi_1" ? "María López" : "Carlos Ruiz",
    items: [{ lineId: `${id}-line`, productName: `Pulsera ${suffix}`, quantity: 1, unitPrice: 100, subtotal: 100 }],
    deposit: 0,
    orderStatus,
    paymentStatus: "unpaid",
    createdAt: now,
    updatedAt: now,
    schemaVersion: 2,
  });
  await gotoSantiHome(page);
  await writeEmulatorDoc("orders", cancelledId, makeOrder(cancelledId, "cancelled", "cust_santi_1"));
  await writeEmulatorDoc("orders", neighborId, makeOrder(neighborId, "confirmed", "cust_santi_2"));
  await gotoClean(page, "/pedidos");
  await page.getByLabel("Buscar pedidos").fill(suffix);

  const cancelledTitle = page.getByRole("heading", { name: `#${orderReference(cancelledId)} · María López` });
  const neighborTitle = page.getByRole("heading", { name: `#${orderReference(neighborId)} · Carlos Ruiz` });
  await expect(cancelledTitle).toBeVisible();
  await expect(neighborTitle).toBeVisible();
  const cancelledCard = cancelledTitle.locator("xpath=ancestor::div[contains(@class, 'bg-surface')][1]");
  const neighborCard = neighborTitle.locator("xpath=ancestor::div[contains(@class, 'bg-surface')][1]");
  const cancelledBox = await cancelledCard.boundingBox();
  const neighborBox = await neighborCard.boundingBox();
  const neighborIncident = neighborCard.getByRole("button", { name: "Incidencia" });
  const incidentBox = await neighborIncident.boundingBox();
  expect(cancelledBox).toBeTruthy();
  expect(neighborBox).toBeTruthy();
  expect(incidentBox).toBeTruthy();
  await expect(cancelledCard.getByRole("button", { name: "Incidencia" })).toHaveCount(0);

  // Aim where the incident action sits on a full card, using the next order's
  // action row as the reference. On mobile this used to land on the shorter
  // cancelled card's neighbor; on desktop it lands within that card's blank
  // stretch. In either case, blank card surface must not open any order.
  const targetX = cancelledBox!.x + (incidentBox!.x - neighborBox!.x) + incidentBox!.width / 2;
  const targetY = cancelledBox!.y + (incidentBox!.y - neighborBox!.y) + incidentBox!.height / 2;
  await page.mouse.click(targetX, targetY);
  await expect(page).toHaveURL(/\/pedidos$/);
  await testInfo.attach("hitbox-cards", { body: await page.screenshot(), contentType: "image/png" });

  await cancelledCard.getByRole("button", { name: "Editar pedido" }).click();
  await expect(page).toHaveURL(new RegExp(`/pedidos/${cancelledId}$`));
});

test("data persists across a full reload", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  const name = `Persistente E2E ${Date.now()}`;
  await openCatalog(page);
  await page.getByRole("button", { name: "+ Agregar" }).click();
  await page.getByRole("textbox", { name: "Nombre", exact: true }).fill(name);
  await page.getByLabel("Precio de venta").fill("100");
  await page.getByRole("checkbox", { name: /Perfumes|Tenis|Gorras/ }).first().check();
  await page.getByRole("button", { name: "Guardar producto" }).click();
  await expect(page.getByText(name)).toBeVisible();
  // Give the cloud write (saveEntity -> Firestore) a moment to become durable.
  await page.waitForTimeout(1500);
  // gotoSantiHome reloads to "/" + normalizes activeStore to Santi + Inicio.
  await gotoSantiHome(page);
  await openCatalog(page);
  await expect(page.getByText(name)).toBeVisible({ timeout: 15000 });
});

// The "public catalog shows only public products" scenario (originally in the
// unauthenticated local storage path) is covered by public-catalog.spec against the emulator with a
// deterministic REST seed. Removed from smoke because the app-side public
// projection write (seedCloudIfEmpty -> projectPublicForStore) races under the
// emulator and the anonymous visit intermittently hits "Tienda no encontrada".
// public-catalog.spec is the authoritative cover for that surface.

test("mobile viewport: no horizontal scroll, primary button on-screen", async ({ sharedPage: page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "mobile-geometry assertion");
  await gotoSantiHome(page);
  const scrollX = await page.evaluate(() => window.scrollX);
  expect(scrollX).toBe(0);
  const box = await page.getByRole("button", { name: /Nuevo pedido/ }).boundingBox();
  expect(box).toBeTruthy();
  expect(box!.x + box!.width).toBeLessThanOrEqual(392);
});

test("reload restores the selected store and its order draft", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await page.locator("header button, aside button").filter({ hasText: "▾" }).filter({ visible: true }).first().click();
  await page.getByText("Joyería", { exact: true }).first().click();
  await gotoClean(page, "/pedidos"); // #454: la hoja vive dentro del área Ventas — los flujos navegan por ruta
  await page.getByRole("button", { name: "+ Nuevo" }).click();
  await page.getByLabel("Cliente").fill("Ana Torres");
  await page.getByLabel("Producto").first().fill("Cadena de plata 925");
  await page.getByLabel("Cantidad").first().fill("2");
  await expect.poll(() => page.evaluate(() => {
    const key = Object.keys(localStorage).find((item) => item.startsWith("store_os_order_draft_v3::") && item.endsWith("::store_joyeria::new"));
    if (!key) return false;
    return JSON.parse(localStorage.getItem(key) || "{}").lines?.[0]?.quantityText === "2";
  })).toBe(true);
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByText("Borrador recuperado")).toBeVisible({ timeout: 20000 });
  await expect(page.locator("header button, aside button").filter({ hasText: "Joyería" }).filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByLabel("Producto").first()).toHaveValue("Cadena de plata 925");
  await expect(page.getByLabel("Cantidad").first()).toHaveValue("2");
});

test("customer price level applies to new order lines", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await page.locator("header button, aside button").filter({ hasText: "▾" }).filter({ visible: true }).first().click();
  await page.getByText("Joyería", { exact: true }).first().click();
  await gotoClean(page, "/clientes"); // #454: la hoja vive dentro del área Ventas — los flujos navegan por ruta
  const name = `Precio cliente ${Date.now()}`;
  // Select the freshly created customer EXPLICITLY from the dropdown instead of
  // relying on the exact-name auto-bind: the customer list arrives via cloud
  // sync, and racing the sync made this test flaky when run after other tests.
  const customerOption = page.getByRole("option", { name: new RegExp(name) });
  // #963/#877 (especímenes: tren 49533062725, PR #995 runs 1+rerun) — DOS causas
  // documentadas con trace, cada una con su remedio en el ciclo de reintento:
  // 1. Handshake del watch: el reload inmediato al commit (<30ms, verificado en
  //    el screencast del trace) a veces conecta el watch del emulador antes de
  //    que la clienta sea visible en el índice para targets nuevos — el snapshot
  //    inicial llega sin ella y el delta se pierde para siempre. El doc está
  //    comprometido, así que cada reload posterior reconstruye el snapshot
  //    completo. Reintentar el handshake es determinista; una espera larga no.
  // 2. Wipe-race (run 53011235459, con el reintento ya activo): el emulador es
  //    compartido y el beforeAll de un worker hermano puede wipe+reseed en
  //    pleno vuelo — el doc se BORRA y ningún reload lo trae de vuelta (los 3
  //    intentos cayeron con el dropdown mostrando solo las clientas del seed).
  //    Remedio: verificar en /clientes que siga viva y recrearla si no.
  const ensureCustomer = async () => {
    await gotoClean(page, "/clientes");
    if (await page.getByText(name).isVisible().catch(() => false)) return;
    await page.getByRole("button", { name: "+ Agregar" }).click();
    await page.getByLabel("Nombre", { exact: true }).fill(name);
    await page.getByLabel("Tipo de cliente").selectOption("entrepreneur");
    await page.getByRole("combobox", { name: "Nivel de precio", exact: true }).selectOption("t_wholesale");
    await page.getByRole("button", { name: "Guardar cliente" }).click();
    await expect(page.getByText(name)).toBeVisible();
  };
  test.setTimeout(120_000);
  await ensureCustomer();
  let optionAttached = false;
  for (let attempt = 0; attempt < 3 && !optionAttached; attempt++) {
    await gotoClean(page, "/pedidos"); // #454: la hoja vive dentro del área Ventas — los flujos navegan por ruta
    await page.getByRole("button", { name: "+ Nuevo" }).click();
    // Clear the restored draft's customer query so the FULL customer list
    // shows (the dropdown filters by the current text), then pick the freshly
    // created customer by partial match — the option's accessible name
    // carries the customer's phone as detail.
    await page.getByLabel("Cliente").fill("");
    optionAttached = await customerOption
      .waitFor({ state: "attached", timeout: 8_000 })
      .then(() => true)
      .catch(() => false);
    if (!optionAttached && attempt < 2) await ensureCustomer();
  }
  await expect(customerOption).toBeAttached({ timeout: 8_000 });
  await customerOption.click();
  // A restored draft of another customer turns this first switch into the
  // confirmation dialog; applying the new customer's prices is the point.
  const switchDialog = page.getByRole("dialog", { name: "Cambiar cliente" });
  if (await switchDialog.isVisible({ timeout: 1500 }).catch(() => false)) {
    await switchDialog.getByRole("button", { name: `Aplicar precios de ${name}` }).click();
  }
  await page.getByLabel("Producto").fill("Cadena de plata 925");
  await expect(page.getByLabel("Precio unitario")).toHaveValue("700");
  await page.getByLabel("Precio unitario").fill("650");
  await page.getByLabel("Cliente").fill("Ana Torres");
  const confirmation = page.getByRole("dialog", { name: "Cambiar cliente" });
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole("button", { name: "Aplicar precios de Ana Torres" }).click();
  await expect(page.getByLabel("Precio unitario")).toHaveValue("650");
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).resolves.toBe(true);
  await page.getByRole("button", { name: "Guardar pedido" }).click();
  await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible();
});

test("review order lines by category and edit a selected line", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await page.goto("/pedidos/nuevo", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(500);
  await page.getByLabel("Cliente").fill("Carlos Ruiz");
  await page.getByLabel("Producto").first().fill("Perfume Baccarat Rouge 540");
  await page.getByRole("button", { name: "+ Agregar línea" }).click();
  // Prepend (#91): the fresh line lands on TOP, so it is FIRST, not last.
  await page.getByLabel("Producto").first().fill("Encargo especial");
  await page.getByLabel("Precio unitario").first().fill("50");
  await page.getByRole("button", { name: "Revisar por categoría" }).click();
  await expect(page.getByRole("heading", { name: "Perfumes" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Sin categoría" })).toBeVisible();
  await page.getByRole("button", { name: "Editar Encargo especial" }).click();
  await expect(page.getByLabel("Producto").first()).toBeFocused();
  await page.getByRole("button", { name: "Guardar pedido" }).click();
  await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible();
  const savedOrder = page.getByText(/Encargo especial/).first().locator("xpath=ancestor::*[contains(@class,'p-4')][1]");
  await savedOrder.getByRole("button", { name: "Editar pedido", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Editar pedido", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Revisar por categoría" }).click();
  await expect(page.getByRole("heading", { name: "Perfumes" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Sin categoría" })).toBeVisible();
});
test("copy the saved order detail", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await gotoClean(page, "/pedidos"); // #454: la hoja vive dentro del área Ventas — los flujos navegan por ruta
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { (window as any).__copiedOrder = text; } } });
  });
  // Anchor on payment-less orders: every seeded order except #SANTI2 carries
  // a deposit, and a sibling project worker's beforeAll can wipe + reseed the
  // shared emulator mid-flight — so "first card on the unfiltered list" races.
  // "Tenis Jordan" matches #SANTI2 (and any test-created order of the same
  // product); none of them ever carry payments, so the ticket has Total and
  // NO Saldo regardless of which of them is first.
  await page.getByLabel("Buscar pedidos").fill("Tenis Jordan");
  await page.getByRole("button", { name: "Ver detalle para compartir" }).first().click();
  const detail = page.getByRole("dialog", { name: "Detalle para compartir" });
  await expect(detail.getByLabel("Detalle del pedido")).toHaveValue(/\*Detalle de pedido #.*\*/);
  await expect(detail.getByLabel("Detalle del pedido")).toHaveValue(/\*Total\* \$/);
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).resolves.toBe(true);
  await detail.getByRole("button", { name: "Copiar detalle" }).click();
  // #306: sin abonos el Saldo repetiría el Total — el detalle copiado lleva
  // el Total y OMITE el Saldo (los caminos con Saldo visible viven en
  // orderTicket.test.ts: parcial, incidencias, saldo a favor).
  await expect.poll(() => page.evaluate(() => (window as any).__copiedOrder)).toContain("*Total* $");
  await expect.poll(() => page.evaluate(() => (window as any).__copiedOrder)).not.toContain("*Saldo*");
  await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible();
});

test("recorded payments survive reload and an adjustment updates card and history", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await gotoClean(page, "/pedidos"); // #454: hoja dentro del área Ventas — ruta estable
  const cardHeading = page.getByRole("heading", { name: /^#SANTI1 ·/ });
  const cardIdentity = (await cardHeading.innerText()).trim();
  const card = cardHeading.locator("xpath=ancestor::*[contains(@class,'p-4')][1]");
  await card.getByRole("button", { name: "Cobros", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: `Cobros del pedido ${cardIdentity}` });
  await expect(sheet.getByRole("button", { name: "Registrar cobro", exact: true })).toBeEnabled();
  await expect(sheet.getByText("$1,000.00", { exact: true }).first()).toBeVisible();
  // PO 2026-11-03: the pending inherited deposit demands its (estimated)
  // date/method with the first cobro — the block sits above the payment form.
  await sheet.getByRole("combobox", { name: "Método del anticipo", exact: true }).selectOption("cash");
  await sheet.getByLabel("Fecha del anticipo", { exact: true }).fill("2026-10-31");
  await sheet.getByLabel("Monto", { exact: true }).fill("400");
  await sheet.getByRole("button", { name: "Registrar cobro", exact: true }).click();
  await expect(sheet.getByText("$1,400.00", { exact: true })).toBeVisible();
  await expect(sheet.getByText("$800.00", { exact: true })).toBeVisible();
  await sheet.getByRole("button", { name: "Cerrar", exact: true }).click();
  await expect(card.getByText("$1,400.00", { exact: true })).toBeVisible();
  await gotoSantiHome(page);
  await gotoClean(page, "/pedidos"); // #454: hoja dentro del área Ventas — ruta estable
  await expect(card.getByText("$1,400.00", { exact: true })).toBeVisible();
  await card.getByRole("button", { name: "Cobros", exact: true }).click();
  await expect(sheet.getByRole("button", { name: "Registrar ajuste o devolución", exact: true })).toBeEnabled();
  await sheet.getByRole("button", { name: "Registrar ajuste o devolución", exact: true }).click();
  await sheet.getByRole("combobox", { name: /^Dirección/ }).selectOption("subtract");
  await sheet.getByLabel("Monto del ajuste", { exact: true }).fill("150");
  await sheet.getByLabel("Motivo (obligatorio)", { exact: true }).fill("Corrección de prueba");
  await sheet.getByRole("combobox", { name: "Método de devolución" }).selectOption("transfer");
  await sheet.getByLabel("Fecha de devolución", { exact: true }).fill("2026-10-30");
  // #474: money leaving needs the explicit two-tap confirmation.
  await sheet.getByRole("button", { name: "Guardar ajuste", exact: true }).click();
  await sheet.getByRole("button", { name: /Confirmar devolución de \$150\.00/, exact: true }).click();
  await expect(page.getByText("Devolución registrada", { exact: true })).toBeVisible();
  const adjustment = sheet.getByRole("list", { name: "Cobros registrados" }).getByRole("listitem").filter({ hasText: "Corrección de prueba" });
  const expectedDate = await page.evaluate(() => new Date("2026-10-30T00:00:00").toLocaleDateString("es-MX"));
  await expect(adjustment).toContainText(expectedDate);
  await expect(adjustment).toContainText(/Transferencia\s*Devolución/);
  await expect(sheet.getByText("$1,250.00", { exact: true })).toBeVisible();
  await expect(sheet.getByText("$950.00", { exact: true })).toBeVisible();
  await sheet.getByRole("button", { name: "Cerrar", exact: true }).click();
  await expect(card.getByText("$1,250.00", { exact: true })).toBeVisible();
});

test("cancelled orders show money to return separately from five prior debts", async ({ sharedPage: page }) => {
  const now = new Date().toISOString();
  const customerId = "customer_refund_689";
  const cancelledId = "CXL689";
  const order = (id: string, productName: string, total: number, orderStatus: "confirmed" | "cancelled") => ({
    id,
    storeId: "store_santi",
    customerId,
    customerName: "Clienta prueba 689",
    items: [{ lineId: `${id}_L0`, productName, quantity: 1, unitPrice: total, subtotal: total }],
    deposit: 0,
    orderStatus,
    paymentStatus: orderStatus === "cancelled" ? "partial" : "unpaid",
    paymentsReceivedCents: orderStatus === "cancelled" ? 10000 : 0,
    ...(orderStatus === "cancelled" ? { incidents: [{
      id: "incident_refund_689",
      lineId: `${id}_L0`,
      productName,
      quantity: 1,
      reason: "Devolución previa de incidencia sintética",
      originalUnitPriceCents: 2500,
      resolution: { kind: "refund", saleAdjustmentUnitCents: 2500, refundOwedCents: 2500, destination: "refund_pending" },
      events: [{ id: "incident_refund_executed_689", kind: "confirmed", at: "2026-11-01T10:00:00.000Z", by: "synthetic-e2e", detail: { refundExecutedCents: 2500 } }],
    }] } : {}),
    inheritedDepositMaterialized: true,
    createdAt: now,
    updatedAt: now,
  });
  for (let index = 1; index <= 5; index += 1) {
    const id = `PRE6890${index}`;
    await writeEmulatorDocAsOwner("orders", id, order(id, `Pedido anterior 689 ${index}`, 40, "confirmed"));
  }
  await writeEmulatorDocAsOwner("orders", cancelledId, order(cancelledId, "Pedido cancelado 689", 150, "cancelled"));
  await writeEmulatorDocAsOwner(`orders/${cancelledId}/payments`, "receipt_689", {
    id: "receipt_689",
    orderId: cancelledId,
    storeId: "store_santi",
    date: "2026-11-01",
    method: "cash",
    kind: "payment",
    amount: 100,
    createdAt: "2026-11-01T10:00:00.000Z",
    createdBy: "synthetic-e2e",
  });

  await gotoSantiHome(page);
  await gotoClean(page, "/pedidos");
  const card = page.getByRole("heading", { name: /^#CXL689 ·/ }).locator("xpath=ancestor::*[contains(@class,'p-4')][1]");
  await card.getByRole("button", { name: "Cobros", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: /^Cobros del pedido/ });
  await expect(sheet.getByRole("heading", { name: "Cobros del pedido #CXL689 · Clienta prueba 689", exact: true })).toBeVisible();
  await expect(sheet.getByText("Cliente: Clienta prueba 689", { exact: true })).toBeVisible();
  const refund = sheet.getByText("Por devolver", { exact: true });
  await expect(refund).toBeVisible();
  await expect(refund.locator("..")).toContainText("$75.00");
  await expect(sheet.getByText("Total recibido", { exact: true }).locator("..")).toContainText("$100.00");
  await expect(sheet.getByText("Devuelto", { exact: true }).locator("..")).toContainText("$25.00");
  const priorDebts = sheet.getByRole("group", { name: "Adeudos anteriores de la clienta" });
  await expect(priorDebts).toContainText("Por cobrar en total");
  await expect(priorDebts).toContainText("$200.00");
  await expect(priorDebts).not.toContainText("$250.00");

  const list = priorDebts.locator("ul");
  await expect(list.getByRole("listitem")).toHaveCount(5);
  const listBox = await list.boundingBox();
  const fifthRowBox = await list.getByRole("listitem").nth(4).boundingBox();
  expect(listBox && fifthRowBox).toBeTruthy();
  expect(fifthRowBox!.y + fifthRowBox!.height).toBeLessThanOrEqual(listBox!.y + listBox!.height + 1);

  await sheet.getByRole("button", { name: "Registrar ajuste o devolución", exact: true }).click();
  await sheet.getByLabel("Monto del ajuste", { exact: true }).fill("76");
  await sheet.getByLabel("Motivo (obligatorio)", { exact: true }).fill("Intento de devolución superior a lo disponible");
  await sheet.getByRole("combobox", { name: "Método de devolución" }).selectOption("transfer");
  const refundDate = new Date();
  refundDate.setDate(refundDate.getDate() - 1);
  const effectiveDate = refundDate.toISOString().slice(0, 10);
  await sheet.getByLabel("Fecha de devolución", { exact: true }).fill(effectiveDate);
  await sheet.getByRole("button", { name: "Guardar ajuste", exact: true }).click();
  await expect(page.getByText(/El importe supera lo disponible para devolver/i)).toBeVisible();
  await expect(sheet.getByRole("button", { name: /Confirmar devolución/, exact: true })).toHaveCount(0);

  await sheet.getByLabel("Monto del ajuste", { exact: true }).fill("25");
  await sheet.getByLabel("Motivo (obligatorio)", { exact: true }).fill("Devolución de prueba");
  await sheet.getByRole("button", { name: "Guardar ajuste", exact: true }).click();
  await sheet.getByRole("button", { name: /Confirmar devolución de \$25\.00/, exact: true }).click();
  await expect(page.getByText("Devolución registrada", { exact: true })).toBeVisible();
  const adjustment = sheet.getByRole("list", { name: "Cobros registrados" }).getByRole("listitem").filter({ hasText: "Devolución de prueba" });
  const visibleDate = await page.evaluate((isoDate) => new Date(`${isoDate}T00:00:00`).toLocaleDateString("es-MX"), effectiveDate);
  await expect(adjustment).toContainText(visibleDate);
  await expect(adjustment).toContainText(/Transferencia\s*Devolución/);
  await expect(refund.locator("..")).toContainText("$50.00");
  await expect(sheet.getByText("Total recibido", { exact: true }).locator("..")).toContainText("$100.00");
  await expect(sheet.getByText("Devuelto", { exact: true }).locator("..")).toContainText("$50.00");
  await expect(priorDebts).toContainText("$200.00");
  await sheet.getByRole("button", { name: "Cerrar", exact: true }).click();
  await expect(card.getByText("Por devolver", { exact: true })).toBeVisible();
  await expect(card.getByText("Por devolver", { exact: true }).locator("..")).toContainText("$50.00");
  await expect(card.getByText("Saldo", { exact: true })).toHaveCount(0);
  // #791: la tarjeta muestra el mismo Total recibido BRUTO que la hoja, con
  // el desglose Devuelto/Por devolver y una insignia que describe la devolución.
  await expect(card.getByText("Total recibido", { exact: true }).locator("..")).toContainText("$100.00");
  await expect(card.getByText("Devuelto", { exact: true }).locator("..")).toContainText("$50.00");
  await expect(card.getByText("Devolución parcial", { exact: true })).toBeVisible();
  await expect(card.getByText("Anticipo parcial", { exact: true })).toHaveCount(0);
  await card.getByRole("button", { name: "Cobros", exact: true }).click();

  await page.reload();
  await gotoClean(page, "/pedidos");
  await card.getByRole("button", { name: "Cobros", exact: true }).click();
  await expect(sheet.getByText("Por devolver", { exact: true }).locator("..")).toContainText("$50.00");
  await expect(sheet.getByText("Devuelto", { exact: true }).locator("..")).toContainText("$50.00");

  await sheet.getByRole("button", { name: "Registrar ajuste o devolución", exact: true }).click();
  await sheet.getByLabel("Monto del ajuste", { exact: true }).fill("50");
  await sheet.getByLabel("Motivo (obligatorio)", { exact: true }).fill("Devolución final de prueba");
  await sheet.getByRole("combobox", { name: "Método de devolución" }).selectOption("cash");
  await sheet.getByLabel("Fecha de devolución", { exact: true }).fill(effectiveDate);
  await sheet.getByRole("button", { name: "Guardar ajuste", exact: true }).click();
  await sheet.getByRole("button", { name: /Confirmar devolución de \$50\.00/, exact: true }).click();
  await expect(page.getByText("Devolución registrada", { exact: true })).toBeVisible();
  await expect(sheet.getByText("Total recibido", { exact: true }).locator("..")).toContainText("$100.00");
  await expect(sheet.getByText("Devuelto", { exact: true }).locator("..")).toContainText("$100.00");
  await expect(sheet.getByText("Por devolver", { exact: true }).locator("..")).toContainText("$0.00");
  await expect(priorDebts).toContainText("$200.00");
  await sheet.getByRole("button", { name: "Cerrar", exact: true }).click();
  await expect(card.getByText("Por devolver", { exact: true })).toBeVisible();
  await expect(card.getByText("Por devolver", { exact: true }).locator("..")).toContainText("$0.00");
  await expect(card.getByText("Saldo", { exact: true })).toHaveCount(0);
  // #791: devolución total — bruto conservado y la insignia dice «Devuelto»,
  // nunca «Sin anticipo» (el pedido sí recibió dinero y se devolvió entero).
  await expect(card.getByText("Total recibido", { exact: true }).locator("..")).toContainText("$100.00");
  await expect(card.getByText("Devuelto", { exact: true })).toHaveCount(2); // insignia + fila
  await expect(card.getByText("Sin anticipo", { exact: true })).toHaveCount(0);
});

test("canonical money in the order editor survives a notes save and reload (#225)", async ({ sharedPage: page }, testInfo) => {
  const id = "order_editor225";
  const productName = "Pieza de prueba del saldo";
  const now = new Date().toISOString();
  await writeEmulatorDoc("orders", id, {
    id, storeId: "store_santi", customerId: "cust_santi_1",
    items: [{ productName, quantity: 1, unitPrice: 720, subtotal: 720 }],
    deposit: 0, orderStatus: "asked", paymentStatus: "unpaid", schemaVersion: 2,
    createdAt: now, updatedAt: now,
  });
  await gotoSantiHome(page);
  await gotoClean(page, "/pedidos"); // #454: hoja dentro del área Ventas — ruta estable
  const card = page.getByRole("heading", { name: /^#TOR225 ·/ }).locator("xpath=ancestor::*[contains(@class,'p-4')][1]");
  await card.getByRole("button", { name: "Cobros", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: /^Cobros del pedido/ });
  await sheet.getByLabel("Monto", { exact: true }).fill("590");
  await sheet.getByRole("button", { name: "Registrar cobro", exact: true }).click();
  await expect(sheet.getByText("$590.00", { exact: true }).first()).toBeVisible();
  await expect(sheet.getByText("$130.00", { exact: true })).toBeVisible();
  await sheet.getByRole("button", { name: "Cerrar", exact: true }).click();
  await expect(card.getByText("$130.00", { exact: true })).toBeVisible();

  await card.getByRole("button", { name: "Editar pedido", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Editar pedido", exact: true })).toBeVisible();
  const detailedSummary = page.getByRole("group", { name: "Resumen detallado del pedido" });
  const received = detailedSummary.getByText("Recibido", { exact: true }).locator("..");
  const balance = detailedSummary.getByText("Saldo", { exact: true }).locator("..");
  await expect(received).toContainText("$590.00");
  await expect(balance).toContainText("$130.00");
  await expect(page.getByLabel("Anticipo", { exact: true })).toHaveValue("0");
  await page.getByLabel(/Precio unitario/).fill("800");
  await expect(balance).toContainText("$210.00");
  await page.getByLabel("Cantidad", { exact: true }).fill("2");
  await expect(balance).toContainText("$1,010.00");
  await page.getByLabel(/Precio unitario/).fill("720");
  await page.getByLabel("Cantidad", { exact: true }).fill("1");
  await page.getByRole("textbox", { name: "Notas", exact: true }).fill("Nota conservada sin cambiar cobros");
  await expect(balance).toContainText("$130.00");
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).resolves.toBe(true);
  await page.screenshot({ path: testInfo.outputPath("editor-balance.png"), fullPage: true });
  await page.getByRole("button", { name: "Guardar pedido", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible();
  await page.reload();
  await expect(card.getByText("$590.00", { exact: true })).toBeVisible();
  await expect(card.getByText("$130.00", { exact: true })).toBeVisible();
  await card.getByRole("button", { name: "Cobros", exact: true }).click();
  await expect(sheet.getByText("$590.00", { exact: true }).first()).toBeVisible();
  await expect(sheet.getByText("$130.00", { exact: true })).toBeVisible();
  await sheet.getByRole("button", { name: "Cerrar", exact: true }).click();
  await card.getByRole("button", { name: "Editar pedido", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Editar pedido", exact: true })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Notas", exact: true })).toHaveValue("Nota conservada sin cambiar cobros");
  await expect(received).toContainText("$590.00");
  await expect(balance).toContainText("$130.00");
});





test("choose the exact color when adding a line to an existing order (#394)", async ({ sharedPage: page }, testInfo) => {
  await page.setViewportSize(testInfo.project.use.viewport ?? { width: 1280, height: 800 });
  const now = new Date().toISOString();
  const baseProduct = {
    storeId: "store_santi", name: "Reloj de prueba", category: "jewelry", price: 300, createdAt: now, updatedAt: now,
  };
  await writeEmulatorDoc("products", "clock_plain", { ...baseProduct, sku: "RELOJ-INDIVIDUAL" });
  await writeEmulatorDoc("products", "clock_colors", {
    ...baseProduct, sku: "RELOJ-COLORES",
    variants: [
      { id: "gold", color: "Dorado", sku: "RELOJ-DORADO", quantityOnHand: 4 },
      { id: "silver", color: "Plateado", sku: "RELOJ-PLATEADO", quantityOnHand: 4 },
    ],
  });
  const orderId = "order_color394";
  await writeEmulatorDoc("orders", orderId, {
    storeId: "store_santi", customerId: "cust_santi_1",
    items: [{ lineId: "existing", productName: "Pieza anterior", quantity: 1, unitPrice: 50, subtotal: 50 }],
    deposit: 0, orderStatus: "confirmed", paymentStatus: "unpaid", schemaVersion: 2, createdAt: now, updatedAt: now,
  });

  await gotoSantiHome(page);
  await gotoClean(page, `/pedidos/${orderId}`);
  await expect(page.getByRole("heading", { name: "Editar pedido", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "+ Agregar línea" }).click();
  const product = page.getByRole("combobox", { name: "Producto", exact: true }).first();
  await product.fill(baseProduct.name);
  await expect(page.getByRole("option", { name: /RELOJ-INDIVIDUAL/ })).toBeVisible();
  const design = page.getByRole("option", { name: /RELOJ-COLORES.*Dorado.*Plateado/ });
  await expect(design).toBeVisible();
  if (testInfo.project.name === "desktop") {
    if (await design.getAttribute("aria-selected") !== "true") await product.press("ArrowDown");
    await expect(design).toHaveAttribute("aria-selected", "true");
    await product.press("Enter");
  } else {
    await design.click();
  }
  const color = page.getByRole("combobox", { name: /^Color\b/ });
  await expect(color).toHaveValue("");
  await color.selectOption("silver");
  await page.getByRole("button", { name: "Revisar por categoría" }).click();
  await expect(page.getByText(/Reloj de prueba · Plateado/)).toBeVisible();
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).resolves.toBe(true);
  await page.getByRole("button", { name: "Guardar pedido", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible();

  // #399: the saved color travels with the line — list preview, shared
  // WhatsApp text and receipt keep the exact piece tellable apart from its
  // homonymous ficha after saving.
  const savedCard = page.getByRole("heading", { name: /#LOR394/ }).locator("xpath=ancestor::*[contains(@class,'p-4')][1]");
  await expect(savedCard.getByText(/Reloj de prueba · Plateado/)).toBeVisible();
  await savedCard.getByRole("button", { name: "Ver detalle para compartir" }).click();
  await expect(page.getByLabel("Detalle del pedido")).toHaveValue(/Reloj de prueba · Plateado/);
  await expect(page.getByTestId("receipt-preview").getByText(/Reloj de prueba · Plateado/)).toBeVisible();
  await page.getByRole("button", { name: "Cerrar", exact: true }).click();

  await gotoClean(page, `/pedidos/${orderId}`);
  await expect(page.getByRole("combobox", { name: /^Color\b/ })).toHaveValue("silver");
  await expect(page.getByLabel("Producto", { exact: true }).first()).toHaveValue(baseProduct.name);
});

test("catalog filters search 300 synthetic products by key without horizontal overflow", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await switchToStore(page, "Joyería");
  await openCatalog(page);

  const auth = await adminToken("admin@store.os", "password123");
  const writes = Array.from({ length: 300 }, (_, index) => {
    const suffix = String(index).padStart(3, "0");
    return {
      update: {
        name: `projects/${PROJECT}/databases/(default)/documents/products/filter_volume_${suffix}`,
        fields: toFields({
          id: `filter_volume_${suffix}`,
          storeId: "store_joyeria",
          name: `Muestra de filtro ${suffix}`,
          sku: `FILTRO-${suffix}`,
          category: "jewelry",
          status: "draft",
          isPublic: false,
          prices: { retail: 100 + index },
          quantityOnHand: index % 5,
          createdAt: "2026-12-02T12:00:00.000Z",
          updatedAt: "2026-12-02T12:00:00.000Z",
        }),
      },
    };
  });
  const seeded = await fetch(`${FIRESTORE_REST}:commit`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.token}` },
    body: JSON.stringify({ writes }),
  });
  expect(seeded.ok).toBe(true);
  await expect(page.getByRole("heading", { name: /^Muestra de filtro/ })).toHaveCount(300, { timeout: 20000 });

  await page.getByRole("searchbox", { name: "Buscar productos" }).fill("filtro-299");
  await expect(page.getByRole("heading", { name: "Muestra de filtro 299", exact: true })).toBeVisible();
  // Regression (PO, producción 1.30.0): a REAL Space press used to vanish
  // from the controlled value, turning «Muestra de» into «Muestrade».
  // pressSequentially sends actual key events — the same fingers Fer uses.
  const searchBox = page.getByRole("searchbox", { name: "Buscar productos" });
  await searchBox.click();
  await searchBox.fill("");
  // Subcadena real del nombre (con espacio): «de filtro 042» ⊂ «Muestra de filtro 042».
  await searchBox.pressSequentially("de filtro 042");
  await expect(searchBox).toHaveValue("de filtro 042");
  await expect(page.getByRole("heading", { name: "Muestra de filtro 042", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: /^Muestra de filtro/ })).toHaveCount(1);
  await page.getByRole("button", { name: "Limpiar filtros" }).click();
  await expect(page.getByRole("heading", { name: /^Muestra de filtro/ })).toHaveCount(300, { timeout: 20000 });
  await page.getByRole("combobox", { name: "Disponible" }).selectOption("positive");
  await expect(page.getByRole("heading", { name: "Muestra de filtro 299", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Limpiar filtros" }).click();
  await expect(page.getByRole("heading", { name: /^Muestra de filtro/ })).toHaveCount(300, { timeout: 20000 });

  const widths = await page.evaluate(() => ({ viewport: window.innerWidth, document: document.documentElement.scrollWidth }));
  expect(widths.document).toBeLessThanOrEqual(widths.viewport);
});

test("an order line requires a configured size from its selected color (#695)", async ({ sharedPage: page }, testInfo) => {
  await page.setViewportSize(testInfo.project.use.viewport ?? { width: 1280, height: 800 });
  const now = new Date().toISOString();
  const product = {
    storeId: "store_santi", name: "Anillo talla #695", sku: "ANILLO-695", category: "jewelry",
    price: 300, quantityOnHand: 6, status: "published", createdAt: now, updatedAt: now,
    variants: [
      {
        id: "v_gold", color: "Dorado", sku: "ANILLO-D", cost: 100,
        sizes: [
          { id: "gold-6", size: "6", sku: "ANILLO-D-6", cost: 100, quantityOnHand: 2, createdAt: now, updatedAt: now },
          { id: "gold-5", size: "5", sku: "ANILLO-D-5", cost: 100, quantityOnHand: 0, createdAt: now, updatedAt: now },
        ],
      },
      {
        id: "v_silver", color: "Plateado", sku: "ANILLO-P", cost: 100,
        sizes: [
          { id: "silver-8", size: "8", sku: "ANILLO-P-8", cost: 100, quantityOnHand: 3, createdAt: now, updatedAt: now },
          { id: "silver-6", size: "6", sku: "ANILLO-P-6", cost: 100, quantityOnHand: 1, createdAt: now, updatedAt: now },
        ],
      },
    ],
  };
  await writeEmulatorDoc("products", "ring_sizes695", product);
  const orderId = "order_sizes695_e2e";
  await writeEmulatorDoc("orders", orderId, {
    storeId: "store_santi", customerId: "cust_santi_1",
    items: [{ lineId: "existing", productName: "Pieza anterior", quantity: 1, unitPrice: 50, subtotal: 50 }],
    deposit: 0, orderStatus: "confirmed", paymentStatus: "unpaid", schemaVersion: 2, createdAt: now, updatedAt: now,
  });

  await gotoSantiHome(page);
  await gotoClean(page, `/pedidos/${orderId}`);
  await expect(page.getByRole("heading", { name: "Editar pedido", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "+ Agregar línea" }).click();
  const productField = page.getByRole("combobox", { name: "Producto", exact: true }).first();
  await productField.fill(product.name);
  const design = page.getByRole("option", { name: /Anillo talla #695.*Dorado.*Plateado/ });
  await expect(design).toBeVisible();
  if (testInfo.project.name === "desktop") {
    if (await design.getAttribute("aria-selected") !== "true") await productField.press("ArrowDown");
    await expect(design).toHaveAttribute("aria-selected", "true");
    await productField.press("Enter");
  } else {
    await design.click();
  }

  const color = page.getByRole("combobox", { name: /^Color\b/ }).last();
  const save = page.getByRole("button", { name: "Guardar pedido", exact: true });
  await save.focus();
  await save.press("Enter");
  await expect(page.getByText(/Elige el color del artículo/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Editar pedido", exact: true })).toBeVisible();

  await color.selectOption("v_gold");
  const size = page.getByRole("combobox", { name: /^Talla\b/ }).last();
  await expect(size.locator("option")).toHaveText([
    "Elige la talla de este producto", "6 (existencia 2)", "5 — agotada",
  ]);
  await color.selectOption("v_silver");
  await expect(size).toHaveValue("");
  await expect(size.locator("option")).toHaveText([
    "Elige la talla de este producto", "8 (existencia 3)", "6 (existencia 1)",
  ]);
  await color.selectOption("v_gold");
  await expect(size).toHaveValue("");

  await save.focus();
  await save.press("Enter");
  await expect(page.getByText(/Elige la talla del artículo/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Editar pedido", exact: true })).toBeVisible();

  await size.selectOption("gold-6");
  await expect(size).toHaveValue("gold-6");
  await page.getByRole("button", { name: "Revisar por categoría" }).click();
  await expect(page.getByText(/Anillo talla #695 · Dorado · 6/)).toBeVisible();
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).resolves.toBe(true);
  await save.click();
  await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible();

  await gotoClean(page, `/pedidos/${orderId}`);
  await expect(page.getByRole("combobox", { name: /^Color\b/ }).last()).toHaveValue("v_gold");
  await expect(page.getByRole("combobox", { name: /^Talla\b/ }).last()).toHaveValue("gold-6");
});
