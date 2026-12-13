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
  await writeEmulatorDoc("suppliers", "sup690_a", { storeId: "store_joyeria", name: "Proveedor A 690", createdAt: "2026-12-01T12:00:00Z", updatedAt: "2026-12-01T12:00:00Z" });
  await writeEmulatorDoc("suppliers", "sup690_b", { storeId: "store_joyeria", name: "Proveedor B 690", createdAt: "2026-12-01T12:00:00Z", updatedAt: "2026-12-01T12:00:00Z" });
  await writeEmulatorDoc("products", "p690_color", {
    storeId: "store_joyeria", name: "Aro Sol", sku: "QA-690-SOL", category: "jewelry", status: "draft", slug: "aro-sol-qa",
    variants: [{ id: "v690_gold", color: "Dorado", sku: "QA-690-SOL-D", cost: 25, photos: [], createdAt: "2026-12-01T12:00:00Z", updatedAt: "2026-12-01T12:00:00Z",
      sizes: [{ id: "s690_6", size: "6", sku: "QA-690-SOL-D-6", cost: 25, quantityOnHand: 2, createdAt: "2026-12-01T12:00:00Z", updatedAt: "2026-12-01T12:00:00Z" }] }],
    createdAt: "2026-12-01T12:00:00Z", updatedAt: "2026-12-01T12:00:00Z",
  });
  const tickets = [
    { id: "t690", supplierId: "sup690_a", folio: "PROV-690-A", supplierName: "Proveedor A 690", totalConfirmed: 100 },
    { id: "t690b", supplierId: "sup690_b", folio: "PROV-690-B", supplierName: "Proveedor B 690", totalConfirmed: 86 },
  ];
  const lines = [
    { lineId: "l690-1", ticketId: "t690", productId: "", name: "PROV-A1805", quantity: 1, unitCost: 10 },
    { lineId: "l690-2", ticketId: "t690", productId: "", name: "PROV-B1406", quantity: 2, unitCost: 15 },
    { lineId: "l690-3", ticketId: "t690", productId: "", name: "PROV-C9021", quantity: 1, unitCost: 20 },
    { lineId: "l690-4", ticketId: "t690", productId: "p690_existing", name: "Collar Existente QA", quantity: 1, unitCost: 40 },
    // The same supplier code is deliberately present under another provider;
    // it must remain a distinct product identity after the operator names it.
    { lineId: "l690-5", ticketId: "t690b", productId: "", name: "PROV-A1805", quantity: 3, unitCost: 12 },
    { lineId: "l690-6", ticketId: "t690b", productId: "p690_color", variantId: "v690_gold", variantSizeId: "s690_6", name: "Aro Sol · Dorado · 6", quantity: 2, unitCost: 25 },
  ];
  await writeEmulatorDoc("purchases", "p690_ticket", {
    storeId: "store_joyeria", name: "Ticket 690 — nombres", date: "2026-12-02", status: "draft",
    costingMethod: "latest_purchase", tickets, lines, subtotal: 186, totalConfirmed: 186,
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
    await expect(product.nth(index)).toHaveValue(commercialNames[index]);
  }

  // The relationship remains explicit after linking: changing the captured
  // line name does not rewrite the product master or detach its product ID.
  await product.nth(0).fill("Aretes Órbita azul · nombre del ticket");
  await product.nth(1).fill("Anillo Brisa dorada · nombre del ticket");
  await product.nth(2).fill("Collar Nube blanca · nombre del ticket");
  await page.getByRole("tab", { name: "#PROV-690-B · Proveedor B 690" }).click();
  await expect(product).toHaveCount(2);
  // Choose the commercial name on the ticket line before creating its linked
  // product; the mini form intentionally initializes from the captured line.
  await product.nth(0).fill("Aretes Órbita magenta");
  await page.getByLabel("Producto en Store OS").nth(0).fill("Aretes Órbita magenta");
  await page.getByRole("button", { name: "+ Crear nuevo producto" }).first().click();
  const secondSupplierDialog = page.getByRole("dialog", { name: "Nuevo producto" });
  await expect(secondSupplierDialog.getByLabel("Nombre", { exact: true })).toHaveValue("Aretes Órbita magenta");
  await secondSupplierDialog.getByRole("button", { name: "Crear producto" }).click();
  await expect(secondSupplierDialog).not.toBeVisible();
  await product.nth(0).fill("Aretes Órbita magenta · nombre del ticket");
  await product.nth(1).fill("Aro Sol · compra confirmada");
  await expect(page.getByLabel("Color comprado")).toHaveValue("v690_gold");
  await expect(page.getByLabel("Talla comprada")).toHaveValue("s690_6");

  await page.getByRole("button", { name: "Guardar borrador" }).click();
  await expect(page.getByText("Borrador guardado.")).toBeVisible({ timeout: 15000 });

  // Reabrir: los nombres editados siguen en las líneas.
  await gotoClean(page, "/productos/compras");
  await ensureStoreActive(page, "Joyería");
  await page.getByRole("heading", { name: "Ticket 690 — nombres", exact: true }).click();
  await expect(product.nth(0)).toHaveValue("Aretes Órbita azul · nombre del ticket");
  await expect(product.nth(1)).toHaveValue("Anillo Brisa dorada · nombre del ticket");
  await expect(product.nth(2)).toHaveValue("Collar Nube blanca · nombre del ticket");
  // A second save must not create another product or replace the explicit
  // line names. This also exercises an edit made after each new-product link.
  await page.getByRole("tab", { name: "#PROV-690-B · Proveedor B 690" }).click();
  await expect(product.nth(0)).toHaveValue("Aretes Órbita magenta · nombre del ticket");
  await expect(product.nth(1)).toHaveValue("Aro Sol · compra confirmada");
  await page.getByRole("button", { name: "← Compras" }).click();
  await page.getByRole("heading", { name: "Ticket 690 — nombres", exact: true }).click();
  await page.getByRole("button", { name: "Guardar borrador" }).click();
  await expect(page.getByText("Borrador guardado.")).toBeVisible({ timeout: 15000 });
  await gotoClean(page, "/productos/compras");
  await ensureStoreActive(page, "Joyería");
  await page.getByRole("heading", { name: "Ticket 690 — nombres", exact: true }).click();
  await expect(product.nth(0)).toHaveValue("Aretes Órbita azul · nombre del ticket");
  await page.getByRole("tab", { name: "#PROV-690-B · Proveedor B 690" }).click();
  await expect(product.nth(0)).toHaveValue("Aretes Órbita magenta · nombre del ticket");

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
      ticketId: fields.ticketId?.stringValue ?? "",
      name: fields.name?.stringValue ?? "",
      productId: fields.productId?.stringValue ?? "",
      variantId: fields.variantId?.stringValue ?? "",
      variantSizeId: fields.variantSizeId?.stringValue ?? "",
      quantity: Number(fields.quantity?.integerValue ?? fields.quantity?.doubleValue ?? NaN),
      unitCost: Number(fields.unitCost?.integerValue ?? fields.unitCost?.doubleValue ?? NaN),
    };
  }) ?? [];
  expect(savedLines).toHaveLength(6);
  const capturedLinesTotal = savedLines.reduce((sum, line) => sum + line.quantity * line.unitCost, 0);
  expect(capturedLinesTotal, "el desglose original reconcilia exactamente con el total del ticket").toBe(186);
  expect(numeric(purchaseFields, "totalConfirmed")).toBe(186);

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

  const ticketProductLines = [
    { lineName: "Aretes Órbita azul · nombre del ticket", productName: commercialNames[0], ticketId: "t690", quantity: 1, cost: 10 },
    { lineName: "Anillo Brisa dorada · nombre del ticket", productName: commercialNames[1], ticketId: "t690", quantity: 2, cost: 15 },
    { lineName: "Collar Nube blanca · nombre del ticket", productName: commercialNames[2], ticketId: "t690", quantity: 1, cost: 20 },
    { lineName: "Aretes Órbita magenta · nombre del ticket", productName: "Aretes Órbita magenta", ticketId: "t690b", quantity: 3, cost: 12 },
  ];
  const productIds = new Set<string>();
  for (const expected of ticketProductLines) {
    const matchingLines = savedLines.filter((line) => line.name === expected.lineName);
    expect(matchingLines, `una sola línea conserva «${expected.lineName}»`).toHaveLength(1);
    const [line] = matchingLines;
    expect(line.ticketId).toBe(expected.ticketId);
    expect(line.productId).not.toBe("");
    expect(productIds.has(line.productId), `identidad de producto única para «${expected.lineName}»`).toBe(false);
    productIds.add(line.productId);
    expect(line.quantity).toBe(expected.quantity);
    expect(line.unitCost).toBe(expected.cost);
    const productFields = await readProduct(line.productId);
    expect(productFields.name?.stringValue).toBe(expected.productName);
    expect(numeric(productFields, "quantityOnHand"), `existencia recibida para ${expected.productName}`).toBe(expected.quantity);
    expect(numeric(productFields, "cost"), `costo unitario recibido para ${expected.productName}`).toBe(expected.cost);
  }

  const productsResponse = await fetch(`${FIRESTORE_REST}/products?pageSize=100`, { headers });
  expect(productsResponse.status).toBe(200);
  const productDocuments = (await productsResponse.json()).documents as Array<{ fields: Record<string, FirestoreValue> }>;
  for (const productName of [...commercialNames, "Aretes Órbita magenta"]) {
    expect(productDocuments.filter((document) => document.fields.name?.stringValue === productName), `guardado repetido no duplica «${productName}»`).toHaveLength(1);
  }

  const existingLine = savedLines.find((line) => line.name === "Collar Existente QA");
  expect(existingLine?.productId).toBe("p690_existing");
  const existingProduct = await readProduct("p690_existing");
  expect(existingProduct.name?.stringValue).toBe("Collar Existente QA");
  expect(existingProduct.sku?.stringValue).toBe("QA-690-EX");
  expect(numeric(existingProduct, "quantityOnHand"), "la ficha existente suma solo las piezas recibidas").toBe(6);
  expect(numeric(existingProduct, "cost"), "el costo existente conserva el promedio ponderado aprobado").toBe(40);

  const variantLine = savedLines.find((line) => line.ticketId === "t690b" && line.productId === "p690_color");
  expect(variantLine).toMatchObject({ name: "Aro Sol · compra confirmada", variantId: "v690_gold", variantSizeId: "s690_6", quantity: 2, unitCost: 25 });
  const variantProduct = await readProduct("p690_color");
  const variants = variantProduct.variants?.arrayValue?.values ?? [];
  const gold = variants.map((value) => value.mapValue?.fields ?? {}).find((fields) => fields.id?.stringValue === "v690_gold");
  const sizes = gold?.sizes?.arrayValue?.values ?? [];
  const size6 = sizes.map((value) => value.mapValue?.fields ?? {}).find((fields) => fields.id?.stringValue === "s690_6");
  expect(Number(size6?.quantityOnHand?.integerValue ?? size6?.quantityOnHand?.doubleValue)).toBe(4);
  expect(Number(size6?.cost?.integerValue ?? size6?.cost?.doubleValue)).toBe(25);

  // Reload the operator-facing catalog after the receipt. This confirms the
  // saved product names and stock are usable after StoreProvider rehydrates.
  await gotoClean(page, "/productos");
  await ensureStoreActive(page, "Joyería");
  await expect(page.getByRole("heading", { name: "Catálogo", exact: true })).toBeVisible();
  for (const name of [...commercialNames, "Aretes Órbita magenta", "Collar Existente QA", "Aro Sol"]) {
    await expect(page.getByText(name, { exact: true }), `producto visible tras recargar: ${name}`).toBeVisible();
  }
});
