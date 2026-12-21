import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc, updateDoc } from "firebase/firestore";
import { readFileSync } from "node:fs";
import type { ExpenseAssignment, LooseExpense } from "../../types";

const holder = vi.hoisted(() => ({ db: null as any }));
vi.mock("./config", () => ({ getFirebase: () => ({ db: holder.db }) }));
import { assignExpenseTx, consumeSupplyTx , saveEntity } from "./firestoreData";

let env: RulesTestEnvironment;

const expense = (id: string, extra: Partial<LooseExpense> = {}): LooseExpense => ({
  id, storeId: "exp2-store", amount: 15, date: "2026-11-06", category: "operation",
  createdAt: "2026-11-06T10:00:00Z", updatedAt: "2026-11-06T10:00:00Z", ...extra,
});

const assignment = (id: string, amountCents: number, target: ExpenseAssignment["target"], mode: ExpenseAssignment["mode"] = "units"): Omit<ExpenseAssignment, never> => ({
  id, at: "2026-11-06T12:00:00Z", by: "exp2-user", target, mode, amountCents,
});

// Runs in CI's rules job (emulator); skipped locally without FIRESTORE_EMULATOR_HOST.
describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("loose expense transactions with Firestore rules (#184)", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "users/exp2-user"), { role: "member" });
      await setDoc(doc(ctx.firestore(), "adminStores/exp2-store"), { ownerUid: "exp2-user", memberUids: ["exp2-user"] });
      await setDoc(doc(ctx.firestore(), "orders/exp2-order"), {
        storeId: "exp2-store", customerId: "c1",
        items: [{ lineId: "o_L0", productName: "Anillo", quantity: 2, unitPrice: 100, subtotal: 200 }],
        deposit: 0, orderStatus: "confirmed", createdAt: "2026-11-06T10:00:00Z", updatedAt: "2026-11-06T10:00:00Z",
      });
      await setDoc(doc(ctx.firestore(), "purchases/exp2-open"), {
        storeId: "exp2-store", name: "Compra abierta QA", date: "2026-11-06", status: "draft",
        lines: [{ lineId: "p_L0", name: "Pieza", quantity: 5, unitCost: 10 }],
        totalConfirmed: 50, createdAt: "2026-11-06T10:00:00Z", updatedAt: "2026-11-06T10:00:00Z",
      });
      await setDoc(doc(ctx.firestore(), "purchases/exp2-received"), {
        storeId: "exp2-store", name: "Compra recibida QA", date: "2026-11-06", status: "received",
        lines: [{ lineId: "r_L0", name: "Pieza", quantity: 1, unitCost: 10 }],
        totalConfirmed: 10, createdAt: "2026-11-06T10:00:00Z", updatedAt: "2026-11-06T10:00:00Z",
      });
    });
    holder.db = env.authenticatedContext("exp2-user").firestore();
  });
  afterAll(async () => { await env?.cleanup(); });

  it("assigns to an order: the charge lands on the order in the SAME commit", async () => {
    await setDoc(doc(holder.db, "expenses/exp2-1"), { ...expense("exp2-1"), id: "exp2-1" });
    await assignExpenseTx({
      expenseId: "exp2-1", storeId: "exp2-store",
      assignment: assignment("asg1", 1500, { kind: "order", orderId: "exp2-order" }),
    });
    const order = (await getDoc(doc(holder.db, "orders/exp2-order"))).data()!;
    expect(order.saleExpenses).toHaveLength(1);
    expect(order.saleExpenses[0].amountCents).toBe(1500);
    const updated = (await getDoc(doc(holder.db, "expenses/exp2-1"))).data()!;
    expect(updated.assignments).toHaveLength(1);
  });

  it("is idempotent by assignment id and never assigns past the pending balance", async () => {
    await assignExpenseTx({
      expenseId: "exp2-1", storeId: "exp2-store",
      assignment: assignment("asg1", 1500, { kind: "order", orderId: "exp2-order" }),
    });
    await expect(
      assignExpenseTx({ expenseId: "exp2-1", storeId: "exp2-store", assignment: assignment("asg2", 1, { kind: "order", orderId: "exp2-order" }) })
    ).rejects.toThrow(/por asignar/i);
  });

  it("never assigns to a received purchase (historical cost is evidence)", async () => {
    await setDoc(doc(holder.db, "expenses/exp2-2"), { ...expense("exp2-2"), id: "exp2-2" });
    await expect(
      assignExpenseTx({ expenseId: "exp2-2", storeId: "exp2-store", assignment: assignment("asg3", 500, { kind: "purchase", purchaseId: "exp2-received" }) })
    ).rejects.toThrow(/recibida/i);
  });

  it("assigns to an open purchase via the native sourcing path", async () => {
    await assignExpenseTx({
      expenseId: "exp2-2", storeId: "exp2-store",
      assignment: assignment("asg4", 500, { kind: "purchase", purchaseId: "exp2-open" }),
      purchaseExpense: { id: "pexp1", category: "sourcing_transport", amount: 5, description: "Gasolina" },
    });
    const purchase = (await getDoc(doc(holder.db, "purchases/exp2-open"))).data()!;
    expect(purchase.sourcingExpenses).toHaveLength(1);
  });

  it("supplies: consumption charges the order exactly and availability never goes negative", async () => {
    // 100 bolsas por $15 → $0.15 por unidad (criterio 5).
    await setDoc(doc(holder.db, "expenses/exp2-bags"), {
      ...expense("exp2-bags", { amount: 15, category: "supplies", description: "Bolsas" }),
      id: "exp2-bags",
      supply: { quantityInitial: 100, consumptions: [] },
    });
    await consumeSupplyTx({
      expenseId: "exp2-bags", storeId: "exp2-store",
      consumption: { id: "con1", at: "2026-11-06T12:00:00Z", by: "exp2-user", quantity: 1, orderId: "exp2-order" },
    });
    const order = (await getDoc(doc(holder.db, "orders/exp2-order"))).data()!;
    const bagCharge = (order.saleExpenses ?? []).find((charge: { id: string }) => charge.id === "sup_con1");
    expect(bagCharge.amountCents).toBe(15);
    const stash = (await getDoc(doc(holder.db, "expenses/exp2-bags"))).data()!;
    expect(stash.supply.consumptions).toHaveLength(1);
    // 99 disponibles; intentar consumir 100 aborta.
    await expect(
      consumeSupplyTx({ expenseId: "exp2-bags", storeId: "exp2-store", consumption: { id: "con2", at: "2026-11-06T12:00:00Z", by: "exp2-user", quantity: 100 } })
    ).rejects.toThrow(/disponibles/i);
  });

// #840 B6 (devolución Testing 13-dic): a cross-store consumption attempt is
// rejected inside the transaction and writes NOTHING — store isolation is a
// proven unreachable outcome, not an assumed one.
it("#840 B6: consumeSupplyTx nunca cruza tiendas y no escribe nada al intentarlo", async () => {
  await setDoc(doc(holder.db, "expenses/exp2-xstore"), {
    ...expense("exp2-xstore", { amount: 15, category: "supplies", description: "Bolsas ajenas" }),
    id: "exp2-xstore",
    supply: { quantityInitial: 100, consumptions: [] },
  });
  await expect(consumeSupplyTx({
    expenseId: "exp2-xstore", storeId: "foreign-store",
    consumption: { id: "con-xstore", at: "2026-11-06T12:00:00Z", by: "exp2-user", quantity: 1 },
  })).rejects.toThrow(/otra tienda/i);
  const stash = (await getDoc(doc(holder.db, "expenses/exp2-xstore"))).data()!;
  expect(stash.supply.consumptions).toHaveLength(0);
});

// #840 B4 (devolución Testing 13-dic): a cancelled order never admits a
// physical consumption — rejected inside the transaction, nothing written.
it("#840 B4: un pedido cancelado rechaza el consumo de empaques sin escribir nada", async () => {
  await setDoc(doc(holder.db, "expenses/exp2-cancel"), {
    ...expense("exp2-cancel", { amount: 15, category: "supplies", description: "Bolsas cancel" }),
    id: "exp2-cancel",
    supply: { quantityInitial: 100, consumptions: [] },
  });
  await setDoc(doc(holder.db, "orders/exp2-cancelled"), {
    id: "exp2-cancelled", storeId: "exp2-store", orderStatus: "cancelled",
    items: [], createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z",
  });
  await expect(consumeSupplyTx({
    expenseId: "exp2-cancel", storeId: "exp2-store",
    consumption: { id: "con-cancel", at: "2026-11-06T12:00:00Z", by: "exp2-user", quantity: 1, orderId: "exp2-cancelled" },
  })).rejects.toThrow(/cancelado|confirmado/i);
  const stash = (await getDoc(doc(holder.db, "expenses/exp2-cancel"))).data()!;
  expect(stash.supply.consumptions).toHaveLength(0);
  const order = (await getDoc(doc(holder.db, "orders/exp2-cancelled"))).data()!;
  expect(order.saleExpenses ?? []).toHaveLength(0);
});

// #840 N1 (devolución 13-dic): a lot whose charge-relevant cost cannot be
// verified (negative amount / unreadable quantityInitial) is rejected INSIDE
// the transaction — a $0.00 Math.max charge is unreachable, nothing written.
it("#840 N1: un lote con costo ilegible rechaza el consumo sin escribir — cargo $0.00 inalcanzable", async () => {
  for (const [id, amount, qty] of [["exp2-neg", -15, 100], ["exp2-nan", Number.NaN, 100], ["exp2-badqty", 15, 0]] as const) {
    await setDoc(doc(holder.db, `expenses/${id}`), {
      ...expense(id, { amount, category: "supplies", description: "Lote ilegible" }),
      id,
      supply: { quantityInitial: qty, consumptions: [] },
    });
    await expect(consumeSupplyTx({
      expenseId: id, storeId: "exp2-store",
      consumption: { id: `con-${id}`, at: "2026-11-06T12:00:00Z", by: "exp2-user", quantity: 1, orderId: "exp2-order" },
    })).rejects.toThrow(/no es verificable/i);
    const stash = (await getDoc(doc(holder.db, `expenses/${id}`))).data()!;
    expect(stash.supply.consumptions).toHaveLength(0);
  }
  // The shared exp2-order keeps earlier tests' evidence; assert that NONE of
  // THIS test's rejected consumptions produced a supply charge.
  const order = (await getDoc(doc(holder.db, "orders/exp2-order"))).data()!;
  const supCharges = (order.saleExpenses ?? []).filter((charge: { supplyConsumptionId?: string }) =>
    charge.supplyConsumptionId);
  expect(supCharges.every((charge: { supplyConsumptionId: string }) => !charge.supplyConsumptionId.startsWith("con-exp2-n"))).toBe(true);
  expect(supCharges.every((charge: { id: string }) => !charge.id.startsWith("sup_con-exp2-n"))).toBe(true);
});

// #840 N2 (devolución 13-dic): only confirmed|preparing|ready admits a
// physical consumption — asked/quoted reject in-transaction with zero
// writes, including the legacy `status` field inheritance. #915 inc.1: a
// delivered order ALSO admits the forgotten packaging when its delivery
// month is provable and open (below); without verifiable evidence it still
// rejects, with the reason that names what is missing.
it("#840 N2: pedidos asked/quoted y status heredado rechazan el consumo sin escribir nada", async () => {
  await setDoc(doc(holder.db, "expenses/exp2-n2"), {
    ...expense("exp2-n2", { amount: 15, category: "supplies", description: "Bolsas N2" }),
    id: "exp2-n2",
    supply: { quantityInitial: 100, consumptions: [] },
  });
  for (const [orderId, orderDoc] of [
    ["exp2-asked", { orderStatus: "asked" }],
    ["exp2-quoted", { orderStatus: "quoted" }],
    ["exp2-legacy", { status: "asked" }],
  ] as const) {
    await setDoc(doc(holder.db, `orders/${orderId}`), {
      id: orderId, storeId: "exp2-store", items: [], createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z",
      ...orderDoc,
    });
    await expect(consumeSupplyTx({
      expenseId: "exp2-n2", storeId: "exp2-store",
      consumption: { id: `con-${orderId}`, at: "2026-11-06T12:00:00Z", by: "exp2-user", quantity: 1, orderId },
    })).rejects.toThrow(/confirmado/i);
    const order = (await getDoc(doc(holder.db, `orders/${orderId}`))).data()!;
    expect(order.saleExpenses ?? []).toHaveLength(0);
  }
  // #915 inc.1: delivered WITHOUT delivery evidence cannot prove the month
  // to protect — fail closed, zero writes, actionable reason.
  await setDoc(doc(holder.db, "orders/exp2-delivered"), {
    id: "exp2-delivered", storeId: "exp2-store", items: [{ productId: "p1", productName: "Aro", quantity: 1, unitPrice: 100, subtotal: 100 }],
    orderStatus: "delivered", createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z",
  });
  await expect(consumeSupplyTx({
    expenseId: "exp2-n2", storeId: "exp2-store",
    consumption: { id: "con-exp2-delivered", at: "2026-12-21T20:00:00Z", by: "exp2-user", quantity: 1, orderId: "exp2-delivered" },
  })).rejects.toThrow(/fecha de entrega no es verificable/i);
  const bare = (await getDoc(doc(holder.db, "orders/exp2-delivered"))).data()!;
  expect(bare.saleExpenses ?? []).toHaveLength(0);
  const stash = (await getDoc(doc(holder.db, "expenses/exp2-n2"))).data()!;
  expect(stash.supply.consumptions).toHaveLength(0);
});

// #915 inc.1: the forgotten packaging on a DELIVERED order — the charge
// lands as append-only saleExpenses (profit drops) when the delivery month
// is open, and fails closed (zero writes) when that month has an authorized
// close.
describe("#915 inc.1 — empaques en pedido entregado", () => {
  const deliveredOrder = {
    id: "exp2-915order", storeId: "exp2-store",
    items: [{ productId: "p1", productName: "Aro", quantity: 2, unitPrice: 100, subtotal: 200, lineId: "exp2-915order_L0" }],
    deposit: 0, orderStatus: "delivered", paymentStatus: "unpaid",
    deliveries: [{
      id: "d1", orderId: "exp2-915order", storeId: "exp2-store",
      deliveredAt: "2026-12-05", recordedAt: "2026-12-05T20:00:00.000Z", by: "u1",
      lines: [{ productId: "p1", quantity: 2 }],
    }],
    createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-05T00:00:00Z",
  };
  it("mes abierto: el consumo carga el gasto de venta y baja la ganancia exacta", async () => {
    await setDoc(doc(holder.db, "expenses/exp2-915supply"), {
      ...expense("exp2-915supply", { amount: 20, category: "supplies", description: "Cajas" }),
      id: "exp2-915supply",
      supply: { quantityInitial: 10, consumptions: [] },
    });
    // El pedido entregado lleva evidencia de entrega (deny-list de create):
    // se siembra sin reglas, como el cierre del caso sellado.
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "orders/exp2-915order"), deliveredOrder);
    });
    await consumeSupplyTx({
      expenseId: "exp2-915supply", storeId: "exp2-store",
      consumption: { id: "con915-a", at: "2026-12-21T21:00:00Z", by: "u1", quantity: 2, orderId: "exp2-915order" },
    });
    const order = (await getDoc(doc(holder.db, "orders/exp2-915order"))).data()!;
    expect(order.saleExpenses).toHaveLength(1);
    expect(order.saleExpenses[0]).toMatchObject({ supplyConsumptionId: "con915-a", by: "u1", amountCents: 400 });
    const stash = (await getDoc(doc(holder.db, "expenses/exp2-915supply"))).data()!;
    expect(stash.supply.consumptions).toHaveLength(1);
  });
  it("mes sellado: rechazo fail-closed sin efectos parciales", async () => {
    const { closeDocId } = await import("../../lib/closeAuthorization");
    const sealedId = closeDocId("exp2-store", { year: 2026, month: 12 }, 1);
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `closes/${sealedId}`), { id: sealedId, storeId: "exp2-store", period: "2026-12" });
    });
    await expect(consumeSupplyTx({
      expenseId: "exp2-915supply", storeId: "exp2-store",
      consumption: { id: "con915-b", at: "2026-12-21T21:30:00Z", by: "u1", quantity: 1, orderId: "exp2-915order" },
    })).rejects.toThrow(/cierre autorizado/);
    const order = (await getDoc(doc(holder.db, "orders/exp2-915order"))).data()!;
    expect(order.saleExpenses).toHaveLength(1); // sólo el consumo del caso abierto
    const stash = (await getDoc(doc(holder.db, "expenses/exp2-915supply"))).data()!;
    expect(stash.supply.consumptions).toHaveLength(1);
  });
});

  it("#427: a preparation retry with the SAME stable id never double-charges and materialId persists", async () => {
    await setDoc(doc(holder.db, "expenses/exp2-prep"), {
      ...expense("exp2-prep", { amount: 15, category: "supplies", description: "Bolsas prep" }),
      id: "exp2-prep",
      supply: { quantityInitial: 100, consumptions: [] },
    });
    const prep = { id: "prep-exp2-order-mat-bag-0", at: "2026-11-06T12:30:00Z", by: "exp2-user", quantity: 1, orderId: "exp2-order", materialId: "mat-bag" };
    await consumeSupplyTx({ expenseId: "exp2-prep", storeId: "exp2-store", consumption: prep });
    // Ambiguous failure → retry with the identical id: dedupe, no second charge.
    await consumeSupplyTx({ expenseId: "exp2-prep", storeId: "exp2-store", consumption: prep });
    const stash = (await getDoc(doc(holder.db, "expenses/exp2-prep"))).data()!;
    expect(stash.supply.consumptions).toHaveLength(1);
    expect(stash.supply.consumptions[0].materialId).toBe("mat-bag");
    expect(stash.supply.consumptions[0].orderId).toBe("exp2-order");
    const order = (await getDoc(doc(holder.db, "orders/exp2-order"))).data()!;
    const charges = (order.saleExpenses ?? []).filter((charge: { id: string }) => charge.id === `sup_${prep.id}`);
    expect(charges).toHaveLength(1);
    // Two materials sharing one lot each get their OWN id → both persist.
    await consumeSupplyTx({
      expenseId: "exp2-prep", storeId: "exp2-store",
      consumption: { ...prep, id: "prep-exp2-order-mat-tissue-0", materialId: "mat-tissue" },
    });
    const shared = (await getDoc(doc(holder.db, "expenses/exp2-prep"))).data()!;
    expect(shared.supply.consumptions).toHaveLength(2);
    expect(shared.supply.consumptions.map((c: { materialId: string }) => c.materialId).sort()).toEqual(["mat-bag", "mat-tissue"]);
  });

  it("#214 F1: editing the order through the normal save path keeps the direct charges (OrderForm-shaped caller)", async () => {
    const { saveOrderWithStockTx } = await import("./firestoreData");
    const before = (await getDoc(doc(holder.db, "orders/exp2-order"))).data()!;
    expect((before.saleExpenses ?? []).length).toBeGreaterThan(0);
    // The caller shape is OrderForm's: a whitelist WITHOUT saleExpenses.
    const { saleExpenses, ...callerShape } = before;
    const edited = { ...callerShape, id: "exp2-order", notes: "editado tras asignar" };
    await saveOrderWithStockTx({ uid: "exp2-user" } as never, edited as never, before.revision ?? 0, "mut_exp_f1");
    const after = (await getDoc(doc(holder.db, "orders/exp2-order"))).data()!;
    expect(after.saleExpenses).toEqual(saleExpenses); // evidence survives the edit
    expect(after.notes).toBe("editado tras asignar");
  });

  it("#214 F2: a supply cannot be assigned — it distributes by consumption", async () => {
    await expect(
      assignExpenseTx({
        expenseId: "exp2-bags", storeId: "exp2-store",
        assignment: assignment("asgSup", 500, { kind: "order", orderId: "exp2-order" }),
      })
    ).rejects.toThrow(/suministros se distribuyen consum/i);
  });

  it("corrección: consumo CONCURRENTE conserva centavos y nunca doble-commit (criterio 4)", async () => {
    // 100 bolsas por $15.50; dos consumos de 50 EN PARALELO sobre el mismo stash.
    await setDoc(doc(holder.db, "expenses/exp2-race"), {
      id: "exp2-race", storeId: "exp2-store", amount: 15.5, date: "2026-11-06", category: "supplies",
      description: "Bolsas race", createdAt: "2026-11-06T10:00:00Z", updatedAt: "2026-11-06T10:00:00Z",
      supply: { quantityInitial: 100, consumptions: [] },
    });
    const results = await Promise.allSettled([
      consumeSupplyTx({ expenseId: "exp2-race", storeId: "exp2-store", consumption: { id: "raceA", at: "2026-11-06T12:00:00Z", by: "u", quantity: 50 } }),
      consumeSupplyTx({ expenseId: "exp2-race", storeId: "exp2-store", consumption: { id: "raceB", at: "2026-11-06T12:00:00Z", by: "u", quantity: 50 } }),
    ]);
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    const stash = (await getDoc(doc(holder.db, "expenses/exp2-race"))).data()!;
    const consumptions = stash.supply.consumptions as import("../../types").SupplyConsumption[];
    expect(consumptions).toHaveLength(2);
    // Σ cargos = desembolso exacto, sin importar el orden de llegada.
    const { supplyChargeCents } = await import("../../lib/expenses");
    const expense = { ...stash, id: "exp2-race" } as never;
    const charged = consumptions.reduce((sum, consumption) => sum + supplyChargeCents(consumption, expense), 0);
    expect(charged).toBe(1550);

    // Carrera por disponibilidad: dos de 60 cuando sólo quedan 50 → una aborta.
    const contested = await Promise.allSettled([
      consumeSupplyTx({ expenseId: "exp2-race", storeId: "exp2-store", consumption: { id: "raceC", at: "2026-11-06T12:01:00Z", by: "u", quantity: 60 } }),
      consumeSupplyTx({ expenseId: "exp2-race", storeId: "exp2-store", consumption: { id: "raceD", at: "2026-11-06T12:01:00Z", by: "u", quantity: 60 } }),
    ]);
    expect(contested.some((r) => r.status === "rejected")).toBe(true);
    const after = (await getDoc(doc(holder.db, "expenses/exp2-race"))).data()!;
    const finalConsumptions = after.supply.consumptions as Array<{ quantity: number }>;
    expect(finalConsumptions.reduce((sum, c) => sum + c.quantity, 0)).toBeLessThanOrEqual(100);
  });

  it("never crosses stores", async () => {
    await expect(
      assignExpenseTx({ expenseId: "exp2-1", storeId: "foreign-store", assignment: assignment("asgX", 100, { kind: "order", orderId: "exp2-order" }) })
    ).rejects.toThrow(/otra tienda/i);
  });
});

// #279 QA (MAYOR-2/3): the payment method is the classification an
// unclassified output can still receive — rules must allow exactly that.
describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#279 — clasificación de forma de pago por edición", () => {
  let env2: RulesTestEnvironment;
  beforeAll(async () => {
    env2 = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    await env2.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "users/cls-user"), { role: "member" });
      await setDoc(doc(ctx.firestore(), "adminStores/cls-store"), { ownerUid: "cls-user", memberUids: ["cls-user"] });
      await setDoc(doc(ctx.firestore(), "expenses/cls-exp"), {
        id: "cls-exp", storeId: "cls-store", amount: 15, date: "2026-11-06", category: "operation",
        createdAt: "2026-11-06T10:00:00Z", updatedAt: "2026-11-06T10:00:00Z",
      });
      await setDoc(doc(ctx.firestore(), "purchases/cls-received"), {
        id: "cls-received", storeId: "cls-store", name: "Compra recibida", date: "2026-11-06", status: "received",
        lines: [], totalConfirmed: 10, createdAt: "2026-11-06T10:00:00Z", updatedAt: "2026-11-06T10:00:00Z",
      });
    });
    holder.db = env2.authenticatedContext("cls-user").firestore();
  });
  afterAll(async () => { await env2?.cleanup(); });

  it("un gasto SIN clasificar se clasifica editando sólo su forma de pago", async () => {
    await updateDoc(doc(holder.db, "expenses/cls-exp"), { paymentMethod: "cash", updatedAt: "2026-11-07T10:00:00Z" });
    const saved = (await getDoc(doc(holder.db, "expenses/cls-exp"))).data();
    expect(saved?.paymentMethod).toBe("cash");
  });

  it("una compra RECIBIDA se clasifica tocando sólo paymentMethod y updatedAt", async () => {
    await updateDoc(doc(holder.db, "purchases/cls-received"), { paymentMethod: "credit_card", updatedAt: "2026-11-07T10:00:00Z" });
    const saved = (await getDoc(doc(holder.db, "purchases/cls-received"))).data();
    expect(saved?.paymentMethod).toBe("credit_card");
    // Anything beyond classification keeps dying on received evidence.
    await expect(
      updateDoc(doc(holder.db, "purchases/cls-received"), { totalConfirmed: 99, paymentMethod: "cash", updatedAt: "2026-11-07T10:01:00Z" })
    ).rejects.toThrow(/PERMISSION/i);
  });


});

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("declassify payment method persists (#279 r2 M1)", () => {
  // Own environment: the sibling suite's afterAll already cleaned the shared
  // one, terminating its client before this block runs.
  let env279: RulesTestEnvironment;
  beforeAll(async () => {
    env279 = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    await env279.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "users/exp279-user"), { role: "member" });
      await setDoc(doc(ctx.firestore(), "adminStores/exp279-store"), { ownerUid: "exp279-user", memberUids: ["exp279-user"] });
    });
    holder.db = env279.authenticatedContext("exp279-user").firestore();
  });
  afterAll(async () => { await env279?.cleanup(); });
  it("an expense edited to \"Sin clasificar\" REMOVES the stored paymentMethod", async () => {
    await setDoc(doc(holder.db, "expenses/exp279-m1"), { ...expense("exp279-m1"), id: "exp279-m1", storeId: "exp279-store", paymentMethod: "cash" });
    await saveEntity({ uid: "exp279-user" } as never, "expenses", {
      id: "exp279-m1", storeId: "exp279-store", paymentMethod: undefined, note: "desclasificado",
    });
    const after = (await getDoc(doc(holder.db, "expenses/exp279-m1"))).data()!;
    expect("paymentMethod" in after).toBe(false); // gone, not stale cash
  });
});

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("removing the receipt clears the stored fields (#655 qa-20261218-01 B1)", () => {
  // Own environment: the sibling suite's afterAll already cleaned the shared
  // one, terminating its client before this block runs.
  let env655: RulesTestEnvironment;
  beforeAll(async () => {
    env655 = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    await env655.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "users/exp655-user"), { role: "member" });
      await setDoc(doc(ctx.firestore(), "adminStores/exp655-store"), { ownerUid: "exp655-user", memberUids: ["exp655-user"] });
    });
    holder.db = env655.authenticatedContext("exp655-user").firestore();
  });
  afterAll(async () => { await env655?.cleanup(); });
  it("\"Quitar comprobante\" deletes receiptPath/receiptName from the merged doc (no dangling ref)", async () => {
    await setDoc(doc(holder.db, "expenses/exp655-rec"), {
      ...expense("exp655-rec"), id: "exp655-rec", storeId: "exp655-store",
      receiptPath: "expenses/exp655-store/exp655-rec/0-foto.jpg", receiptName: "foto.jpg",
    });
    // Exactly the ExpensesScreen.removeReceipt payload: the receipt fields set
    // to undefined. stripUndefined + setDoc merge used to KEEP the stored
    // path, so the receipt "reappeared" and «Eliminar gasto» aborted forever.
    await saveEntity({ uid: "exp655-user" } as never, "expenses", {
      id: "exp655-rec", storeId: "exp655-store", receiptPath: undefined, receiptName: undefined,
    });
    const after = (await getDoc(doc(holder.db, "expenses/exp655-rec"))).data()!;
    expect("receiptPath" in after).toBe(false); // gone, not a stale path
    expect("receiptName" in after).toBe(false);
  });
});