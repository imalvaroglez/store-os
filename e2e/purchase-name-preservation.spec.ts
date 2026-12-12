import { test, expect } from "@playwright/test";
import { adminToken, ensureStoreActive, FIRESTORE_REST, gotoClean, loginAsFirstAdmin, writeEmulatorDoc } from "./helpers";

// #690 (P0 reporte 2-dic): al guardar un ticket con altas nuevas cuyos nombres
// comerciales fueron editados, el nombre visible pasaba a ser la clave
// sintética (p. ej. PROV-A1805). Este recorrido aserta el NOMBRE PERSISTIDO
// en el documento — el hueco que el E2E existente no cubría.
test("#690: los nombres editados de altas nuevas persisten tras guardar, reabrir y recibir", async ({ page }) => {
  test.setTimeout(120_000);
  await loginAsFirstAdmin(page);

  // Una ficha preexistente que NO debe renombrarse por efecto del guardado.
  await writeEmulatorDoc("products", "p690_existing", {
    storeId: "store_joyeria", name: "Collar Existente QA", sku: "QA-690-EX",
    category: "jewelry", cost: 40, quantityOnHand: 5, prices: { t_retail: 90 }, status: "draft", slug: "collar-existente-qa",
    createdAt: "2026-12-01T12:00:00Z", updatedAt: "2026-12-01T12:00:00Z",
  });

  // Borrador como lo dejaría la captura por ticket: nombres = claves
  // sintéticas del proveedor, tres líneas sin vínculo y una existente.
  const ticket = { id: "t690", folio: "PROV-690", supplierName: "Proveedor 690", totalConfirmed: 100 };
  const lines = [
    { lineId: "l690-1", ticketId: "t690", productId: "", name: "PROV-A1805", quantity: 1, unitCost: 10 },
    { lineId: "l690-2", ticketId: "t690", productId: "", name: "PROV-B1406", quantity: 2, unitCost: 15 },
    { lineId: "l690-3", ticketId: "t690", productId: "", name: "PROV-C9021", quantity: 1, unitCost: 20 },
    { lineId: "l690-4", ticketId: "t690", productId: "p690_existing", name: "Collar Existente QA", quantity: 1, unitCost: 40 },
  ];
  await writeEmulatorDoc("purchases", "p690_ticket", {
    storeId: "store_joyeria", name: "Ticket 690 — nombres", date: "2026-12-02", status: "draft",
    costingMethod: "latest_purchase", tickets: [ticket], lines, subtotal: 100, totalConfirmed: 100,
    createdAt: "2026-12-02T12:00:00Z", updatedAt: "2026-12-02T12:00:00Z",
  });

  await gotoClean(page, "/productos/compras");
  await ensureStoreActive(page, "Joyería");
  await page.getByRole("heading", { name: "Ticket 690 — nombres", exact: true }).click();

  const product = page.getByLabel(/^Producto(?: del ticket)?$/);
  await expect(product).toHaveCount(4);

  // La operadora edita el nombre comercial de cada alta (acentos y espacios)
  // y crea la ficha desde el propio renglón: el mini formulario abre con el
  // nombre EDITADO prellenado.
  const commercialNames = ["Aretes Órbita azul", "Anillo Brisa dorada", "Collar Nube blanca"];
  const storeSearch = page.getByLabel("Producto en Store OS");
  for (let index = 0; index < 3; index++) {
    await product.nth(index).fill(commercialNames[index]);
    // El alta nace del buscador de la propia línea («Producto en Store OS»).
    await storeSearch.nth(index).fill(commercialNames[index]);
    await page.getByRole("button", { name: "+ Crear nuevo producto" }).first().click();
    const dialog = page.getByRole("dialog", { name: "Nuevo producto" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel("Nombre", { exact: true })).toHaveValue(commercialNames[index]);
    await dialog.getByRole("button", { name: "Crear producto" }).click();
    await expect(dialog).not.toBeVisible();
  }

  await page.getByRole("button", { name: "Guardar borrador" }).click();
  await expect(page.getByText("Borrador guardado.")).toBeVisible({ timeout: 15000 });

  // Reabrir: los nombres editados siguen en las líneas.
  await gotoClean(page, "/productos/compras");
  await ensureStoreActive(page, "Joyería");
  await page.getByRole("heading", { name: "Ticket 690 — nombres", exact: true }).click();
  await expect(product.nth(0)).toHaveValue("Aretes Órbita azul");
  await expect(product.nth(1)).toHaveValue("Anillo Brisa dorada");
  await expect(product.nth(2)).toHaveValue("Collar Nube blanca");

  // Recibir la compra completa.
  await page.getByRole("button", { name: "Recibir mercancía" }).click();
  await expect(page.getByText(/el inventario se actualizó|ya había sido recibida/)).toBeVisible({ timeout: 30000 });

  // El documento persistido conserva el nombre exacto — nunca la clave.
  const auth = await adminToken("admin@store.os", "password123");
  const headers = { Authorization: `Bearer ${auth.token}` };
  type FirestoreValue = {
    stringValue?: string;
    integerValue?: string;
    doubleValue?: number;
    arrayValue?: { values?: FirestoreValue[] };
    mapValue?: { fields?: Record<string, FirestoreValue> };
  };
  const purchaseResponse = await fetch(`${FIRESTORE_REST}/purchases/p690_ticket`, { headers });
  expect(purchaseResponse.status).toBe(200);
  const purchaseFields = (await purchaseResponse.json()).fields as Record<string, FirestoreValue>;
  const savedLines = purchaseFields.lines?.arrayValue?.values?.map((value) => {
    const fields = value.mapValue?.fields ?? {};
    return {
      name: fields.name?.stringValue ?? "",
      productId: fields.productId?.stringValue ?? "",
    };
  }) ?? [];
  expect(savedLines).toHaveLength(4);

  async function readProduct(productId: string) {
    const response = await fetch(`${FIRESTORE_REST}/products/${encodeURIComponent(productId)}`, { headers });
    expect(response.status, `se conserva la ficha vinculada ${productId}`).toBe(200);
    const fields = (await response.json()).fields as Record<string, FirestoreValue>;
    return fields;
  }

  function numeric(fields: Record<string, FirestoreValue>, key: string): number {
    const value = fields[key];
    return Number(value?.integerValue ?? value?.doubleValue ?? NaN);
  }

  for (const name of commercialNames) {
    const matchingLines = savedLines.filter((line) => line.name === name);
    expect(matchingLines, `una sola línea conserva «${name}»`).toHaveLength(1);
    const [line] = matchingLines;
    expect(line.productId).not.toBe("");
    const productFields = await readProduct(line.productId);
    expect(productFields.name?.stringValue).toBe(name);
    expect(numeric(productFields, "quantityOnHand"), `existencia recibida para ${name}`).toBe(name === "Anillo Brisa dorada" ? 2 : 1);
    expect(numeric(productFields, "cost"), `costo unitario recibido para ${name}`).toBe(name === "Anillo Brisa dorada" ? 15 : name === "Aretes Órbita azul" ? 10 : 20);
  }

  const existingLine = savedLines.find((line) => line.name === "Collar Existente QA");
  expect(existingLine?.productId).toBe("p690_existing");
  const existingProduct = await readProduct("p690_existing");
  expect(existingProduct.name?.stringValue).toBe("Collar Existente QA");
  expect(existingProduct.sku?.stringValue).toBe("QA-690-EX");
  expect(numeric(existingProduct, "quantityOnHand"), "la ficha existente suma solo las piezas recibidas").toBe(6);
  expect(numeric(existingProduct, "cost"), "el costo existente conserva el promedio ponderado aprobado").toBe(40);

  // Reload the operator-facing catalog after the receipt. This confirms the
  // saved product names and stock are usable after StoreProvider rehydrates.
  await gotoClean(page, "/productos");
  await ensureStoreActive(page, "Joyería");
  await expect(page.getByRole("heading", { name: "Catálogo", exact: true })).toBeVisible();
  for (const name of [...commercialNames, "Collar Existente QA"]) {
    await expect(page.getByText(name, { exact: true }), `producto visible tras recargar: ${name}`).toBeVisible();
  }
});
