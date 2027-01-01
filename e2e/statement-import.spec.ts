// #654 — E2E of the assisted statement import inside the monthly close.
// Contract under test (issue #654, fin:F3): a readable CSV shows exact control
// totals and named coverage; match proposals are review-only suggestions
// against the period's real cobros; confirmation stamps who/when on immutable
// evidence; an unreadable file stays unconfirmed with its errors visible
// (unknown ≠ 0); a confirmed import is never rewritten.
import { test as base, expect, type Page } from "./guarded-test";
import { FIRESTORE_REST, ADMIN_EMAIL, adminToken, ensureStoreActive, gotoClean, loginAsFirstAdmin, writeEmulatorDoc, writeEmulatorDocAsOwner } from "./helpers";
import { cdmxMonthKey } from "../src/lib/monthlyClose";

const STORE_ID = "store_654_statement";
const POINT_ID = `${STORE_ID}__mostrador`;
const PASSWORD = "password123";
const now = new Date().toISOString();

// The close screen opens on the CURRENT month (offset 0) — computed in
// America/Mexico_City (cdmxCurrentMonth), NOT the UTC month. Between 18:00Z
// and 00:00Z on a month's last day the two disagree (run 53066142105:
// 01:18Z del 1-ene = 19:18 del 31-dic en CDMX), and a UTC fixture dates its
// CSV lines outside the app's period → the parser rejects every line as
// «fuera del periodo», the preview never renders and both totals tests die.
// Deriving the fixture month from the app's own clock keeps the spec valid
// any month AND any hour of that month's last day.
const month = cdmxMonthKey(now);
const day = (n: number) => `${month}-${String(n).padStart(2, "0")}`;

const STATEMENT_CSV = [
  "fecha,descripcion,referencia,monto",
  `${day(3)},Cobro mostrador,REF-654,1500.00`,
  `${day(5)},Comisión banco,REF-655,-58.30`,
].join("\n");

const BROKEN_CSV = [
  "fecha,descripcion,referencia,monto",
  `${day(3)},Cobro mostrador,REF-654,1500.00`,
  "2020-01-05,Fuera de periodo,REF-656,-58.30",
].join("\n");

let sharedPage: Page | null = null;
const test = base.extend<{ sharedPage: Page }>({
  sharedPage: async ({}, use) => {
    if (!sharedPage) throw new Error("sharedPage not initialized");
    await use(sharedPage);
  },
});

let ownerUid = "";

test.beforeAll(async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  sharedPage = await context.newPage();
  await loginAsFirstAdmin(sharedPage, PASSWORD);
  const auth = await adminToken(ADMIN_EMAIL, PASSWORD);
  ownerUid = auth.uid;
  await writeEmulatorDoc("stores", STORE_ID, {
    id: STORE_ID, name: "Tienda estados QA", slug: "tienda-estados-qa", type: "inventory_tiered",
    memberUids: [auth.uid], ownerUid: auth.uid, createdAt: now, updatedAt: now,
  });
  await writeEmulatorDoc("adminStores", STORE_ID, { ownerUid: auth.uid, memberUids: [auth.uid] });
  await writeEmulatorDocAsOwner("points", POINT_ID, {
    id: POINT_ID, storeId: STORE_ID, name: "Mostrador QA", active: true, priceTierId: "t_retail",
    commissionRate: 0.2, createdAt: now, updatedAt: now,
  });
  // A real point collection in the SAME period: the +1500.00 CSV line must be
  // proposed against it (exact amount, ±3 days); the −58.30 line stays unknown.
  await writeEmulatorDocAsOwner("pointOperations", "cobro654_transfer", {
    id: "cobro654_transfer", storeId: STORE_ID, pointId: POINT_ID, kind: "cobro",
    date: day(2), amountCents: 150000, method: "transfer", createdAt: now, updatedAt: now,
  });
});

test.beforeEach(async ({ sharedPage: page }) => {
  await ensureStoreActive(page, "Tienda estados QA");
  await gotoClean(page, "/productos/cierre");
  // Enter review once per visit. Re-importing uses the already open review.
  const review = page.getByRole("button", { name: "Revisar conciliación", exact: true });
  await expect(review).toBeVisible();
  await expect(page.getByRole("button", { name: "Importar estado de cuenta" })).toHaveCount(0);
  await review.click();
  await expect(page.getByRole("region", { name: "Detalle de conciliación" })).toBeVisible();
});

async function openDialog(page: Page) {
  await page.getByRole("button", { name: "Importar estado de cuenta" }).click();
  const dialog = page.getByRole("dialog", { name: "Importar estado de cuenta (opcional)" });
  await expect(dialog).toBeVisible();
  return dialog;
}

test("archivo legible: totales exactos, cobertura declarada y propuestas de solo revisión", async ({ sharedPage: page }) => {
  const dialog = await openDialog(page);
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "estado.csv", mimeType: "text/csv", buffer: Buffer.from(STATEMENT_CSV, "utf8"),
  });
  // Exact control totals, to the cent.
  await expect(dialog.getByText("Cargos")).toBeVisible();
  await expect(dialog.getByText("$58.30").first()).toBeVisible();
  await expect(dialog.getByText("Abonos")).toBeVisible();
  await expect(dialog.getByText("$1,500.00").first()).toBeVisible();
  await expect(dialog.getByText("Neto del periodo")).toBeVisible();
  await expect(dialog.getByText("$1,441.70").first()).toBeVisible();
  // No declared balances → coverage stays un-reconciled, never invents a zero.
  await expect(dialog.getByText(/Sin saldos declarados/)).toBeVisible();
  // Review-only proposals: one exact proposal against the seeded cobro, one unknown.
  await expect(dialog.getByText(/1 propuesta · 0 por revisar · 1 sin coincidencia/)).toBeVisible();
  await expect(dialog.getByText("Coincidencia propuesta").first()).toBeVisible();
  await expect(dialog.getByText("Sin coincidencia").first()).toBeVisible();
  await expect(dialog.getByText(/no se aplican ni clasifican solas/)).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Confirmar importación" })).toBeEnabled();
});

test("confirmar sella quién y cuándo, persiste evidencia inmutable y no se reescribe", async ({ sharedPage: page }) => {
  const dialog = await openDialog(page);
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "estado.csv", mimeType: "text/csv", buffer: Buffer.from(STATEMENT_CSV, "utf8"),
  });
  await expect(dialog.getByText("$1,441.70").first()).toBeVisible();
  await dialog.getByRole("button", { name: "Confirmar importación" }).click();
  await expect(dialog).toBeHidden();

  // Persisted evidence in the private temporary area, confirmed by its owner.
  const { token } = await adminToken(ADMIN_EMAIL, PASSWORD);
  const list = await (await fetch(`${FIRESTORE_REST}/statementImports?pageSize=100`, {
    headers: { Authorization: `Bearer ${token}` },
  })).json();
  const doc = (list.documents ?? []).map((d) => ({
    id: d.fields.id?.stringValue, storeId: d.fields.storeId?.stringValue, status: d.fields.status?.stringValue,
    confirmedBy: d.fields.confirmedBy?.stringValue,
  })).find((d) => d.storeId === STORE_ID);
  expect(doc).toBeDefined();
  expect(doc.status).toBe("confirmada");
  expect(doc.confirmedBy).toBe(ownerUid);

  // Re-importing the SAME file is rejected: confirmed evidence never rewrites.
  const again = await openDialog(page);
  await again.locator('input[type="file"]').setInputFiles({
    name: "estado.csv", mimeType: "text/csv", buffer: Buffer.from(STATEMENT_CSV, "utf8"),
  });
  await again.getByRole("button", { name: "Confirmar importación" }).click();
  await expect(again.getByText(/ya fue confirmado; la evidencia confirmada no se reescribe/)).toBeVisible();
});

test("archivo con filas ilegibles queda sin confirmar con sus errores visibles", async ({ sharedPage: page }) => {
  const dialog = await openDialog(page);
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "roto.csv", mimeType: "text/csv", buffer: Buffer.from(BROKEN_CSV, "utf8"),
  });
  await expect(dialog.getByText(/no se pudo leer completo; queda sin confirmar/)).toBeVisible();
  await expect(dialog.getByText(/fuera del periodo/).first()).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Confirmar importación" })).toHaveCount(0);
});
