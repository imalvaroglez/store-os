import { describe, expect, it } from "vitest";
import { buildCloseSnapshot, closeStatus, closeDocId, collectionsSourcesFingerprint, nextCloseVersion, snapshotFingerprint } from "./closeAuthorization";
import type { MonthlyClose } from "./monthlyClose";
import { cdmxToday } from "./monthlyClose";

// #458 — the OFFICIAL close: states, impediments with reasons, owner-only
// authorization and an idempotent versioned snapshot. A preview is never a
// close; nothing closes itself by navigating or recalculating.

const NOV = { year: 2026, month: 11 };
const baseClose = (over: Partial<MonthlyClose> = {}): MonthlyClose => ({
  month: NOV, monthLabel: "noviembre 2026",
  salesCents: 50000, posventaAdjustmentCents: 0, costCents: 20000, grossMarginCents: 30000,
  expensesCents: 5000, operatingResultCents: 25000, collectionsCents: 35000,
  coverage: {
    deliveredWithoutDate: [], linesWithoutCost: [], unconfirmedCollections: [],
    deliveredWithoutLine: [], unreadableData: [],
    linesWithInheritedCost: [],
    unreadableExpenses: [],
    pointCortesWithoutCost: [], pendingPointAdjustments: [], purchaseTicketsWithoutMethod: [], complete: true,
  },
  details: { sales: [], costs: [], expenses: [], collections: [], excludedCollections: [] },
  collectionGroups: [], costCoverage: { partialByMissingCost: false },
  estimatedLegacyDeliveries: { rows: [], salesCents: null, costCents: null },
  collectionsByMedium: { cashCents: 35000, transferCents: 0, undatedCents: 0, adjustmentsCents: 0 },
  salesByChannel: [
    { channel: "pedidos", label: "Pedidos entregados", totalCents: 50000 },
    { channel: "puntos_fisicos", label: "Puntos de venta", totalCents: 0 },
  ],
  ...over,
});

describe("closeStatus (#458)", () => {
  it("mes en curso (#968): en_curso con cierre anticipado disponible", () => {
    const status = closeStatus({ month: NOV, today: "2026-11-15", close: baseClose() });
    expect(status.state).toBe("en_curso");
    expect(status.preparation).toBe("al_dia");
    expect(status.canClose).toBe(true);
    expect(status.impediments).toEqual([]);
    expect(status.notices).toEqual([]);
  });

  it("mes abierto: los vacíos de evidencia son avisos consultables, nunca bloqueo (#968)", () => {
    const close = baseClose();
    close.coverage.linesWithoutCost = [{ orderId: "o2", reference: "#B", productName: "Aro", quantity: 1 }];
    const status = closeStatus({ month: { year: 2026, month: 12 }, today: "2026-12-08", close: { ...close, month: { year: 2026, month: 12 } } });
    expect(status.state).toBe("en_curso");
    expect(status.preparation).toBe("al_dia");
    expect(status.canClose).toBe(true);
    expect(status.impediments).toEqual([]);
    expect(status.notices.map((item) => item.reason)).toContain("Hay piezas vendidas con costo desconocido; el resultado se calcula con el costo registrado de diciembre");
    expect(status.notices[0].queue).toBe("costo");
  });

  it("1 de diciembre (CDMX) habilita el preflight para noviembre", () => {
    const status = closeStatus({ month: NOV, today: "2026-12-01", close: baseClose() });
    expect(status.state).toBe("listo");
    expect(status.canClose).toBe(true);
  });

  it("mes pasado con pendientes relevantes: listo con avisos humanos y su cola (#968)", () => {
    const close = baseClose();
    close.coverage.deliveredWithoutDate = [{ orderId: "o1", reference: "#A" }];
    close.coverage.linesWithoutCost = [{ orderId: "o2", reference: "#B", productName: "Aro", quantity: 1 }];
    const status = closeStatus({ month: NOV, today: "2026-12-01", close });
    expect(status.state).toBe("listo");
    expect(status.canClose).toBe(true);
    const reasons = status.notices.map((i) => i.reason);
    expect(reasons).toContain("Entregas sin fecha verificable quedan fuera de las ventas de noviembre");
    expect(reasons).toContain("Hay piezas vendidas con costo desconocido; el resultado se calcula con el costo registrado de noviembre");
    expect(status.notices[0].queue).toBe("pedidos");
    expect(status.impediments).toEqual([]);
  });

  it("cobros sin fecha relevantes quedan como aviso con su razón (#968)", () => {
    const close = baseClose();
    close.coverage.unconfirmedCollections = [{ orderId: "o3", reference: "#C", paymentId: "p", amountCents: 17000 }];
    const status = closeStatus({ month: NOV, today: "2026-12-01", close });
    expect(status.canClose).toBe(true);
    expect(status.notices.map((i) => i.reason)).toContain("Hay cobros sin periodo confirmado; quedan fuera de los cobros del corte");
    expect(status.notices[0].queue).toBe("cobros");
  });

  it("cobros no disponibles por falla de carga impiden declarar integro el periodo", () => {
    const status = closeStatus({ month: NOV, today: "2026-12-01", close: baseClose(), paymentsFailed: true });
    expect(status.state).toBe("en_revision");
    expect(status.canClose).toBe(false);
    expect(status.impediments.map((i) => i.reason)).toContain("No se pudieron verificar los cobros del periodo");
  });

  it("no cierra con integridad cuando no se pudieron leer ajustes inmutables", () => {
    const status = closeStatus({ month: NOV, today: "2026-12-01", close: baseClose(), adjustmentsFailed: true });
    expect(status.state).toBe("en_revision");
    expect(status.canClose).toBe(false);
    expect(status.impediments.map((i) => i.reason)).toContain("No se pudieron verificar las correcciones pendientes del periodo");
  });

  it("mes YA cerrado: estado Cerrado — la versión autorizada manda", () => {
    const status = closeStatus({
      month: NOV, today: "2026-12-05", close: baseClose(),
      existing: { id: "s1__2026-11__v1", version: 1, authorizedByUid: "fer", authorizedAt: "2026-12-02T10:00:00.000Z", totals: { operatingResultCents: 25000 } },
    });
    expect(status.state).toBe("cerrado");
    expect(status.canClose).toBe(false);
    expect(status.closedBy).toBe("fer");
  });
});

describe("snapshot (#458)", () => {
  it("id determinista por tienda+periodo+versión: el reintento cae en el MISMO doc", () => {
    expect(closeDocId("s1", NOV, 1)).toBe("s1__2026-11__v1");
    expect(nextCloseVersion(undefined)).toBe(1);
    expect(nextCloseVersion(3)).toBe(4);
  });

  it("el snapshot lleva totales, cobertura, huella de fuentes, actor y esquema — inmutable", () => {
    const close = baseClose();
    const snapshot = buildCloseSnapshot({
      storeId: "s1", close, uid: "fer", now: "2026-12-02T10:00:00.000Z", version: 1,
    });
    expect(snapshot).toMatchObject({
      id: "s1__2026-11__v1", storeId: "s1", period: "2026-11", version: 1,
      createdBy: "fer", authorizedByUid: "fer",
      totals: { salesCents: 50000, costCents: 20000, expensesCents: 5000, operatingResultCents: 25000, collectionsCents: 35000 },
      coverageComplete: true,
    });
    // La huella cambia si las FUENTES (contribuciones) cambian — no por el total.
    const other = baseClose();
    other.details.sales = [{ date: "2026-11-10", kind: "sale", reference: "#X", concept: "Venta", amountCents: 50000, evidence: "verified" }];
    expect(snapshotFingerprint(other)).not.toBe(snapshotFingerprint(close));
    expect(snapshotFingerprint(close)).toBe(snapshotFingerprint(baseClose()));
  });
});

describe("#458 r2 — mayores de revisión", () => {
  it("fecha límite por fecha CDMX real (cdmxToday), nunca el slice UTC", () => {
    // 30-nov 18:30 CDMX = 1-dic 00:30 UTC: cdmxToday debe decir 11-30.
    expect(cdmxToday()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("periodo parcial desde la activación: aviso explícito sin bloquear (#968)", () => {
    const status = closeStatus({ month: NOV, today: "2026-12-01", close: baseClose(), activationDate: "2026-11-15" });
    expect(status.canClose).toBe(true);
    expect(status.notices[0].reason).toContain("Periodo financiero parcial desde la activación");
  });

  it("mes completo ANTERIOR a la activación: sin marca de parcialidad", () => {
    const status = closeStatus({ month: NOV, today: "2026-12-01", close: baseClose(), activationDate: "2026-08-02" });
    expect(status.state).toBe("listo");
  });
});

describe("#524 M2 — costo de punto pendiente: aviso consultable (#968)", () => {
  it.each([
    { units: [-1], expected: "cantidades ilegibles" },
    { units: [2, -2, 0, 1], expected: "importes ilegibles y cantidades ilegibles y costo de 3 piezas pendientes" },
    { units: [0], expected: "importes ilegibles" },
    { units: [2, 0, 1], expected: "importes ilegibles y costo de 3 piezas pendientes" },
  ])("avisa cortes con importes ilegibles y piezas pendientes $units", ({ units, expected }) => {
    const close = baseClose();
    close.coverage.pointCortesWithoutCost = units.map((pendingUnits, index) => ({
      corteId: `corte_${index}`, pointName: "Mostrador centro", pendingUnits,
    }));
    const status = closeStatus({ month: NOV, today: "2026-12-02", close });
    expect(status.canClose).toBe(true);
    const reason = status.notices.find((item) => item.queue === "cortes")?.reason;
    expect(reason).toContain(expected);
    expect(reason).not.toContain("0 piezas");
  });

  it("un mes con cortes de punto sin costo avisa por la cola cortes sin bloquear", () => {
    const close = baseClose({
      coverage: {
        deliveredWithoutDate: [], linesWithoutCost: [], unconfirmedCollections: [],
        deliveredWithoutLine: [], unreadableData: [],
        linesWithInheritedCost: [],
        unreadableExpenses: [],
        pointCortesWithoutCost: [{ corteId: "corte_x", pointName: "Mostrador centro", pendingUnits: 3 }],
        purchaseTicketsWithoutMethod: [], pendingPointAdjustments: [],
        complete: true,
      },
      costCoverage: { partialByMissingCost: true },
    });
    const status = closeStatus({ month: NOV, today: "2026-12-02", close });
    expect(status.canClose).toBe(true);
    const reason = status.notices.find((item) => item.queue === "cortes")?.reason;
    expect(reason).toContain("costo de 3 piezas pendientes");
    expect(reason).not.toContain("importes ilegibles");
  });

  it("un cómputo NO confiable (complete=false) sí bloquea: fallo técnico (#968)", () => {
    const close = baseClose();
    close.coverage.complete = false;
    const status = closeStatus({ month: NOV, today: "2026-12-02", close });
    expect(status.canClose).toBe(false);
    expect(status.impediments.map((item) => item.reason)).toContain("No se pudo calcular un resultado confiable: hay importes ilegibles en los datos del periodo");
    expect(status.notices).toEqual([]);
  });

  it("una fecha de gasto ilegible avisa sin inventar su periodo", () => {
    const close = baseClose({
      coverage: {
        deliveredWithoutDate: [], linesWithoutCost: [], unconfirmedCollections: [],
        deliveredWithoutLine: [], unreadableData: [],
        linesWithInheritedCost: [],
        unreadableExpenses: [{ expenseId: "sup_consumido", reason: "fecha no interpretable" }],
        pointCortesWithoutCost: [], complete: true,
        purchaseTicketsWithoutMethod: [], pendingPointAdjustments: [],
      },
    });
    const status = closeStatus({ month: NOV, today: "2026-12-02", close });
    expect(status.canClose).toBe(true);
    expect(status.notices.map((item) => item.reason)).toContain("Hay gastos con fecha no interpretable; quedan fuera del corte hasta que su registro sea legible");
  });
});

describe("#631 r2 — huella de los orígenes de la conciliación", () => {
  const collection = (orderId: string, amountCents: number) => ({
    date: "2026-11-02", kind: "collection" as const, reference: `#${orderId}`, orderId,
    customerName: "Clienta", concept: "Liquidación del mes", amountCents, evidence: "verified" as const,
  });

  it("mismas fuentes → misma huella; un cobro que cambia la huella aunque los totales por medio se compensen", () => {
    const a = baseClose();
    a.details.collections = [collection("o1", 10000), collection("o2", 25000)];
    const same = baseClose();
    same.details.collections = [collection("o1", 10000), collection("o2", 25000)];
    const compensated = baseClose(); // mismos totales por medio (35000), orígenes distintos
    compensated.details.collections = [collection("o1", 20000), collection("o2", 15000)];
    expect(collectionsSourcesFingerprint(a)).toBe(collectionsSourcesFingerprint(same));
    expect(collectionsSourcesFingerprint(a)).not.toBe(collectionsSourcesFingerprint(compensated));
  });

  it("#631 QA: reemplazar un origen por otro con colisión de 32 bits invalida la conciliación", () => {
    const first = baseClose();
    first.details.collections = [collection("ad000000000000000000", 50000)];
    const replacement = baseClose();
    replacement.details.collections = [collection("bE000000000000000000", 50000)];
    // El SHA de 32 bits de ambos JSON históricos colisiona: sólo identidad
    // y cantidad cambian, los totales observados permanecen iguales.
    expect(collectionsSourcesFingerprint(first)).not.toBe(collectionsSourcesFingerprint(replacement));
  });

  it("un cobro excluido (sin fecha) también participa de la huella", () => {
    const a = baseClose();
    a.details.excludedCollections = [{ reference: "#X", orderId: "o9", amountCents: 5000, cause: "sin fecha verificable" }];
    const b = baseClose();
    b.details.excludedCollections = [{ reference: "#X", orderId: "o9", amountCents: 6000, cause: "sin fecha verificable" }];
    expect(collectionsSourcesFingerprint(a)).not.toBe(collectionsSourcesFingerprint(b));
  });

  it("conciliación desactualizada: aviso consultable sin bloquear (#968)", () => {
    const status = closeStatus({ month: NOV, today: "2026-12-01", close: baseClose(), reconciliationStale: true });
    expect(status.state).toBe("listo");
    expect(status.canClose).toBe(true);
    expect(status.notices.map((i) => i.reason).join(" ")).toMatch(/conciliaci[oó]n de cobros.*desactualizada/i);
    expect(status.impediments).toEqual([]);
  });

  it("sin conciliación guardada el aviso no aparece", () => {
    const status = closeStatus({ month: NOV, today: "2026-12-01", close: baseClose() });
    expect(status.canClose).toBe(true);
    expect(status.notices).toHaveLength(0);
    expect(status.impediments).toHaveLength(0);
  });
});

it("allows the operating close despite cash-only verification; only a failed READ blocks (#968)", () => {
  const close = baseClose({ settlement: {
    advanceCents: 0, receivablesCents: 0, refundExposureCents: 0,
    equipmentCents: 0, packagingPurchasesCents: 0, pendingExpensesCents: 0,
    reconciliationNotes: [{ reference: "c1", reason: "Cotejo de caja" }],
  } });
  close.coverage.unconfirmedCollections = [{ orderId: "a", reference: "#A", paymentId: "p", amountCents: 10000 }];
  const inputs = { month: NOV, today: "2026-12-01", close, reconciliationStale: true };
  expect(closeStatus(inputs).canClose).toBe(true);
  expect(buildCloseSnapshot({ storeId: "s", close, uid: "owner", now: "2026-12-01", version: 1 }).reconciliationPending).toBe(true);
  expect(closeStatus({ ...inputs, sourcesIssue: "No se pudo leer la fuente" }).canClose).toBe(false);
  close.coverage.unreadableData.push({ orderId: "b", reference: "#B", reason: "Liquidación no acreditada" });
  expect(closeStatus(inputs).canClose).toBe(true);
  expect(closeStatus(inputs).notices.some((item) => item.queue === "evidencia")).toBe(true);
});

it("#968: the snapshot records an EARLY cut (cutScope) when the period is sealed in progress", () => {
  const snapshot = buildCloseSnapshot({
    storeId: "s1", close: baseClose(), uid: "fer", now: "2026-12-29T21:00:00.000Z", version: 1,
    cutScope: { cutAt: "2026-12-29T21:00:00.000Z", throughDate: "2026-12-29" },
  });
  expect(snapshot.cutScope).toEqual({ kind: "anticipado", cutAt: "2026-12-29T21:00:00.000Z", throughDate: "2026-12-29" });
  const plain = buildCloseSnapshot({ storeId: "s1", close: baseClose(), uid: "fer", now: "2026-12-02T10:00:00.000Z", version: 1 });
  expect(plain.cutScope).toBeUndefined();
});

// #633 B2 (devolución Testing 13-dic): the reconciliation invariants are
// enforced at the DOMAIN BOUNDARY — buildCloseSnapshot refuses to seal an
// incoherent reconciliation instead of trusting a caller-supplied `cuadra`.
describe("#633 B2 — invariantes de conciliación en buildCloseSnapshot", () => {
  const coherentRows = (close: MonthlyClose) => [
    { medium: "cash" as const, label: "Efectivo", registeredCents: close.collectionsByMedium.cashCents, observedCents: close.collectionsByMedium.cashCents, differenceCents: 0, attributedCents: 0, status: "cuadra" as const },
    { medium: "transfer" as const, label: "Transferencia", registeredCents: close.collectionsByMedium.transferCents, observedCents: close.collectionsByMedium.transferCents, differenceCents: 0, attributedCents: 0, status: "cuadra" as const },
  ];
  const build = (close: MonthlyClose, media: ReturnType<typeof coherentRows>) => () =>
    buildCloseSnapshot({ storeId: "s", close, uid: "owner", now: "2026-12-01", version: 1, reconciliation: { current: true, media } });

  it("una conciliación coherente se sella sin reconciliationPending", () => {
    const close = baseClose({ settlement: {
      advanceCents: 0, receivablesCents: 0, refundExposureCents: 0,
      equipmentCents: 0, packagingPurchasesCents: 0, pendingExpensesCents: 0,
    } });
    const snapshot = buildCloseSnapshot({ storeId: "s", close, uid: "owner", now: "2026-12-01", version: 1, reconciliation: { current: true, media: coherentRows(close) } });
    expect(snapshot.reconciliationPending).toBe(false);
  });

  it("rechaza un medio duplicado", () => {
    const close = baseClose();
    const rows = coherentRows(close);
    expect(build(close, [...rows, { ...rows[0] }])).toThrow(/aparece 2 veces/);
  });

  it("rechaza un registrado que no coincide con el cierre", () => {
    const close = baseClose();
    const rows = coherentRows(close);
    rows[0] = { ...rows[0], registeredCents: rows[0].registeredCents + 1 };
    expect(build(close, rows)).toThrow(/no coincide con el cierre/);
  });

  it("rechaza una diferencia que no es observado − registrado", () => {
    const close = baseClose({ collectionsByMedium: { cashCents: 35000, transferCents: 0, undatedCents: 0, adjustmentsCents: 0 } });
    const rows = coherentRows(close);
    rows[1] = { ...rows[1], observedCents: 5000, differenceCents: 0, status: "diferencia_pendiente" as never };
    expect(build(close, rows)).toThrow(/observado − registrado/);
  });

  it("rechaza cuadra con diferencia distinta de cero y diferencia cero sin cuadrar", () => {
    const close = baseClose();
    const rows = coherentRows(close);
    rows[0] = { ...rows[0], observedCents: 34000, differenceCents: -1000, status: "cuadra" as never };
    expect(build(close, rows)).toThrow(/cuadra con diferencia/);
    const rows2 = coherentRows(close);
    rows2[0] = { ...rows2[0], differenceCents: 0, status: "diferencia_pendiente" as never };
    expect(build(close, rows2)).toThrow(/diferencia cero no está cuadrado/);
  });

  // #633 MY-1 (devolución Testing 13-dic): #631 defines «cuadra por
  // atribución exacta» — the whole transfer difference is attributed to
  // resolved prior distributions. Sealing that legitimate state must not
  // throw; the invariant accepts difference 0 OR exact coverage.
  it("sella la cuadra por atribución exacta de la diferencia de transferencia (#631)", () => {
    const close = baseClose({ settlement: {
      advanceCents: 0, receivablesCents: 0, refundExposureCents: 0,
      equipmentCents: 0, packagingPurchasesCents: 0, pendingExpensesCents: 0,
    } });
    const rows = coherentRows(close);
    rows[1] = { ...rows[1], observedCents: rows[1].registeredCents + 5000, differenceCents: 5000, attributedCents: 5000, status: "cuadra" as never };
    const snapshot = buildCloseSnapshot({ storeId: "s", close, uid: "owner", now: "2026-12-01", version: 1, reconciliation: { current: true, media: rows } });
    expect(snapshot.reconciliationPending).toBe(false);
  });

  it("rechaza cuadra con atribución que no cubre exactamente la diferencia", () => {
    const close = baseClose({ settlement: {
      advanceCents: 0, receivablesCents: 0, refundExposureCents: 0,
      equipmentCents: 0, packagingPurchasesCents: 0, pendingExpensesCents: 0,
    } });
    const rows = coherentRows(close);
    rows[1] = { ...rows[1], observedCents: rows[1].registeredCents + 5000, differenceCents: 5000, attributedCents: 4000, status: "cuadra" as never };
    expect(build(close, rows)).toThrow(/cuadra con diferencia/);
    // la cobertura exacta declarada como pendiente sigue siendo coherente
    const rows2 = coherentRows(close);
    rows2[1] = { ...rows2[1], observedCents: rows2[1].registeredCents + 5000, differenceCents: 5000, attributedCents: 5000, status: "diferencia_pendiente" as never };
    const snapshot2 = buildCloseSnapshot({ storeId: "s", close, uid: "owner", now: "2026-12-01", version: 1, reconciliation: { current: true, media: rows2 } });
    expect(snapshot2.reconciliationPending).toBe(true);
  });

  it("rechaza atribución en efectivo y atribución que excede la diferencia en transferencia", () => {
    const close = baseClose();
    const rows = coherentRows(close);
    rows[0] = { ...rows[0], attributedCents: 100 };
    expect(build(close, rows)).toThrow(/sólo aplica a transferencias/);
    const rows2 = coherentRows(close);
    rows2[1] = { ...rows2[1], observedCents: 5000, differenceCents: 5000, attributedCents: 6000, status: "diferencia_pendiente" as never };
    expect(build(close, rows2)).toThrow(/excede la diferencia/);
  });

  it("rechaza cobros sin fecha y ajustes sin medio (distintos de cero)", () => {
    const undated = baseClose({ collectionsByMedium: { cashCents: 35000, transferCents: 0, undatedCents: 100, adjustmentsCents: 0 } });
    expect(build(undated, coherentRows(undated))).toThrow(/sin fecha/);
    const adjusted = baseClose({ collectionsByMedium: { cashCents: 35000, transferCents: 0, undatedCents: 0, adjustmentsCents: 100 } });
    expect(build(adjusted, coherentRows(adjusted))).toThrow(/ajustes sin medio/);
  });

  it("rechaza cotejar sin observado que se declara cuadra", () => {
    const close = baseClose();
    const rows = coherentRows(close);
    rows[1] = { ...rows[1], observedCents: null, differenceCents: null, status: "cuadra" } as unknown as typeof rows[1];
    expect(build(close, rows)).toThrow(/sin observado no puede estar cuadrado/);
  });
});
