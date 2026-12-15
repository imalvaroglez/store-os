import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, assertSucceeds, assertFails, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc, updateDoc, runTransaction } from "firebase/firestore";
import { readFileSync } from "node:fs";
import type { Order } from "../../types";

const holder = vi.hoisted(() => ({ db: null as any }));
vi.mock("./config", () => ({ FIREBASE_EMULATOR_ENABLED: false, getFirebase: () => ({ db: holder.db }) }));
import { saveOrderWithStockTx } from "./firestoreData";
import { orderFolioLabel } from "../../lib/orders";

let env: RulesTestEnvironment;
const user = { uid: "folio-user", role: "member" } as any;
const makeOrder = (id: string, quantity = 1): Order => ({
  id, storeId: "folio-store", customerId: "c1",
  items: [{ lineId: "l1", productId: "p1", productName: "Anillo", quantity, unitPrice: 50, subtotal: quantity * 50 }],
  deposit: 0, orderStatus: "asked", paymentStatus: "unpaid", schemaVersion: 2,
  createdAt: "2026-12-13T02:00:00.000Z", updatedAt: "2026-12-13T02:00:00.000Z",
});

const orderDoc = (id: string) => getDoc(doc(holder.db, "orders", id)).then((snap) => snap.data() as Record<string, unknown> | undefined);

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#772 folio de pedido legible por tienda", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({ projectId: "store-os-dev", firestore: { rules: readFileSync("firestore.rules", "utf8") } });
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "users/folio-user"), { role: "member" });
      await setDoc(doc(ctx.firestore(), "adminStores/folio-store"), { ownerUid: "folio-user", memberUids: ["folio-user"] });
      await setDoc(doc(ctx.firestore(), "stores/folio-store"), { ownerUid: "folio-user", memberUids: ["folio-user"], skuPrefix: " ÓL " });
      await setDoc(doc(ctx.firestore(), "stores/no-prefix-store"), { ownerUid: "folio-user", memberUids: ["folio-user"] });
      await setDoc(doc(ctx.firestore(), "adminStores/no-prefix-store"), { ownerUid: "folio-user", memberUids: ["folio-user"] });
      await setDoc(doc(ctx.firestore(), "products/p-noprefix"), { storeId: "no-prefix-store", quantityOnHand: 10 });
      await setDoc(doc(ctx.firestore(), "users/folio-member"), { role: "member" });
      await setDoc(doc(ctx.firestore(), "adminStores/folio-store"), { ownerUid: "folio-owner", memberUids: ["folio-owner", "folio-user", "folio-member"] });
      await setDoc(doc(ctx.firestore(), "products/p1"), { storeId: "folio-store", quantityOnHand: 100 });
    });
    holder.db = env.authenticatedContext("folio-user").firestore();
  });
  afterAll(async () => { await env?.cleanup(); });

  it("el primer pedido consume la serie 1 y avanza el contador de la tienda en la MISMA transacción", async () => {
    const { order } = await saveOrderWithStockTx(user, makeOrder("folio-1"), null, "folio-op1");
    expect(order.folioPrefix).toBe("OL"); // skuPrefix normalizado (sin acentos/espacios)
    expect(order.folioSeq).toBe(1);
    expect(orderFolioLabel(order)).toBe("OL-000001");
    const store = (await getDoc(doc(holder.db, "stores/folio-store"))).data();
    expect(store?.orderFolioSeq).toBe(2);
  });

  it("el segundo pedido es secuencial en la serie de la tienda", async () => {
    const { order } = await saveOrderWithStockTx(user, makeOrder("folio-2"), null, "folio-op2");
    expect(orderFolioLabel(order)).toBe("OL-000002");
    expect((await getDoc(doc(holder.db, "stores/folio-store"))).data()?.orderFolioSeq).toBe(3);
  });

  it("tienda sin skuPrefix usa el prefijo por omisión SO", async () => {
    const noPrefix = { ...makeOrder("folio-3"), storeId: "no-prefix-store", items: [{ lineId: "l1", productId: "p-noprefix", productName: "Anillo", quantity: 1, unitPrice: 50, subtotal: 50 }] } as unknown as Order;
    const { order } = await saveOrderWithStockTx(user, noPrefix, null, "folio-op3");
    expect(orderFolioLabel(order)).toBe("SO-000001");
    expect((await getDoc(doc(holder.db, "stores/no-prefix-store"))).data()?.orderFolioSeq).toBe(2);
  });

  it("la edición conserva el folio verbatim y no consume la serie", async () => {
    const before = await orderDoc("folio-1");
    const edited = { ...makeOrder("folio-1"), notes: "editado", folioPrefix: before?.folioPrefix as string, folioSeq: before?.folioSeq as number };
    const { order } = await saveOrderWithStockTx(user, edited, (before?.revision as number) ?? null, "folio-op1-edit");
    expect(orderFolioLabel(order)).toBe("OL-000001");
    expect((await getDoc(doc(holder.db, "stores/folio-store"))).data()?.orderFolioSeq).toBe(3);
  });

  it("ediciones concurrentes de la serie nunca duplican ni saltan folios", async () => {
    const [a, b] = await Promise.all([
      saveOrderWithStockTx(user, makeOrder("folio-race-a"), null, "race-a"),
      saveOrderWithStockTx(user, makeOrder("folio-race-b"), null, "race-b"),
    ]);
    const labels = [orderFolioLabel(a.order), orderFolioLabel(b.order)].sort();
    expect(new Set(labels).size).toBe(2);
    expect((await getDoc(doc(holder.db, "stores/folio-store"))).data()?.orderFolioSeq).toBe(5);
  });

  it("reglas: un create crudo con secuencia que NO consume el contador actual es denegado", async () => {
    const raw = { ...makeOrder("folio-forged"), folioPrefix: "OL", folioSeq: 999 };
    await assertFails(setDoc(doc(holder.db, "orders/folio-forged"), raw));
    // Prefijo malformado también, aunque la secuencia coincida.
    const raw2 = { ...makeOrder("folio-forged-2"), folioPrefix: "ol", folioSeq: 5 };
    await assertFails(setDoc(doc(holder.db, "orders/folio-forged-2"), raw2));
    // Un create SIN folio sigue siendo legal (ruta histórica).
    await assertSucceeds(setDoc(doc(holder.db, "orders/folio-plain"), makeOrder("folio-plain")));
    expect((await orderDoc("folio-plain"))?.folioSeq).toBeUndefined();
  });

  it("reglas: el folio no es editable tras la creación", async () => {
    await assertFails(updateDoc(doc(holder.db, "orders/folio-1"), { folioSeq: 42 }));
    await assertFails(updateDoc(doc(holder.db, "orders/folio-1"), { folioPrefix: "XX" }));
    await assertFails(updateDoc(doc(holder.db, "orders/folio-1"), { folioPrefix: null, folioSeq: null }));
  });

  it("reglas: el contador de la tienda sólo admite el salto exacto +1 (y nada más)", async () => {
    const memberDb = env.authenticatedContext("folio-member").firestore();
    const current = (await getDoc(doc(holder.db, "stores/folio-store"))).data()?.orderFolioSeq as number;
    await assertFails(updateDoc(doc(memberDb, "stores/folio-store"), { orderFolioSeq: current + 2 }));
    // Un no-op (mismo valor) no toca affectedKeys y pasa por la rama preexistente de
    // contenido de negocio; lo que debe negarse es el RETROCESO real de la serie.
    await assertFails(updateDoc(doc(memberDb, "stores/folio-store"), { orderFolioSeq: current - 1 }));
    await assertFails(updateDoc(doc(memberDb, "stores/folio-store"), { orderFolioSeq: current + 1, skuPrefix: "XX" }));
    await assertSucceeds(updateDoc(doc(memberDb, "stores/folio-store"), { orderFolioSeq: current + 1, updatedAt: "2026-12-13T02:00:00.000Z" }));
    // Transacción canónica: create que consume la secuencia actual + salto +1.
    const next = current + 1;
    const order = { ...makeOrder("folio-tx"), folioPrefix: "OL", folioSeq: next };
    await assertSucceeds(runTransaction(holder.db, async (tx) => {
      tx.set(doc(holder.db, "orders/folio-tx"), order);
      tx.update(doc(holder.db, "stores/folio-store"), { orderFolioSeq: next + 1, updatedAt: "2026-12-13T02:00:00.000Z" });
    }));
  });
});
