import { test, expect } from "./guarded-test";
import { buildSeedState } from "./seed";
import { FIRESTORE_REST, gotoClean, loginAsFirstAdmin, switchToStore, waitForRestDoc, writeEmulatorDocAsOwner } from "./helpers";

for (const width of [390, 1280]) {
  test(`@functions #859 historical reservation at ${width}px`, async ({ browser }) => {
    test.setTimeout(90000);
    const context = await browser.newContext({ viewport: { width, height: 844 } });
    const page = await context.newPage();
    await loginAsFirstAdmin(page);
    await switchToStore(page, "Joyería");
    // #877: publicStores/joyeria is written by the app's fire-and-forget
    // first-snapshot migration, not by this fixture. On a freshly started
    // emulator the REST read below raced that background write and failed
    // both widths of run 49578424599 attempt 1. Make the precondition
    // explicit instead of trusting timing.
    await waitForRestDoc("publicStores/joyeria");
    const storeId = "store_joyeria", orderId = "hold859", productId = "prod_joyeria_1";
    const createdAt = new Date().toISOString();
    const fields = async (path: string) => {
      const result = await fetch(`${FIRESTORE_REST}/${path}`, { headers: { Authorization: "Bearer owner" } });
      expect(result.ok).toBe(true);
      return (await result.json()).fields;
    };
    const detailPath = async () => {
      const version = (await fields("publicStores/joyeria")).catalogVersion?.stringValue;
      return "publicProducts/store_joyeria__cadena" + (version ? "__" + version : "");
    };
    const product = buildSeedState().products.find(p => p.id === productId)!;
    await writeEmulatorDocAsOwner("products", productId, {
      ...product, slug: "cadena", status: "published", quantityOnHand: 8, lowStockAt: 8,
    });
    await writeEmulatorDocAsOwner("slugs", "joyeria", { storeId, ownerUid: "fixture", claimedAt: 0 });
    const summary = { storeId, productSlug: "cadena", price: 900, stockSignal: "pocas" };
    await writeEmulatorDocAsOwner("publicCatalogs", "joyeria", { storeId, storeSlug: "joyeria", products: [summary] });
    await writeEmulatorDocAsOwner("publicProducts", (await detailPath()).split("/")[1], summary);
    await writeEmulatorDocAsOwner("orders", orderId, {
      storeId, customerName: "Reserva Test", customerId: "fixture", deposit: 0, revision: 2, orderStatus: "cancelled",
      paymentsReceivedCents: 0, paymentsRevision: 2, lastPaymentId: "refund", installmentsReservedAt: createdAt,
      createdAt, updatedAt: createdAt, schemaVersion: 2,
      items: [{ lineId: "one", productName: "Cadena de plata 925", productId, quantity: 1, unitPrice: 100, subtotal: 100 }],
    });
    for (const amount of [100, -100]) {
      const id = amount > 0 ? "paid" : "refund";
      await writeEmulatorDocAsOwner(`orders/${orderId}/payments`, id, {
        id, storeId, orderId, amount, amountCents: amount * 100, method: "cash", createdAt, createdBy: "fixture",
        kind: amount > 0 ? "payment" : "adjustment", date: createdAt.slice(0, 10), note: "Cancelación",
      });
    }
    const open = async () => {
      await gotoClean(page, "/pedidos");
      await page.getByLabel("Buscar pedidos").fill("OLD859", { timeout: 30000 });
      await page.getByRole("button", { name: "Cobros", exact: true }).first().click();
    };
    await open();
    await page.getByText("Revisar piezas").click();
    await expect(page.getByText(/Disponibles 8 → 9/)).toBeVisible();
    await expect(page.getByText("Confirmar y liberar")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: test.info().outputPath("confirmation.png") });
    await page.getByText("Confirmar y liberar").click();
    await expect(page.getByText("Piezas liberadas al disponible", { exact: true })).toBeVisible();
    await open();
    await expect(page.getByText(/Reserva liberada ·/)).toBeVisible();
    await expect(page.getByText("Revisar piezas")).toHaveCount(0);
    expect((await fields(`products/${productId}`)).quantityOnHand.integerValue).toBe("9");
    expect((await fields(await detailPath())).stockSignal.stringValue).toBe("disponible");
    const catalog = await fields("publicCatalogs/joyeria");
    expect(catalog.products.arrayValue.values[0].mapValue.fields.stockSignal.stringValue).toBe("disponible");
    await context.close();
  });
}
