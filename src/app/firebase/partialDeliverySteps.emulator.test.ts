// #930 brecha de cobertura 1 (dictamen 31-dic-2026): la recepción parcial en
// DOS pasos no tenía test propio — la existente recepciona de una vez. Aquí
// el recorrido real contra el emulador: entregar parte, verificar el pendiente
// derivado y el gate de saldo intacto en la transición intermedia, rechazar el
// excedente contra el ACUMULADO, completar el resto (transición a delivered
// con su sello) y comprobar que la evidencia sumada de ambos eventos protege
// la línea (#584) y que el reintento idéntico no duplica el ledger.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc } from "firebase/firestore";
import { readFileSync } from "node:fs";
import type { Order, OrderDelivery } from "../../types";

const holder = vi.hoisted(() => ({ db: null as any }));
vi.mock("./config", () => ({ getFirebase: () => ({ db: holder.db, auth: { currentUser: { uid: "dev930-user" } } }) }));
import { registerDeliveryTx, saveOrderWithStockTx } from "./firestoreData";
import { DeliveryEvidenceError, pendingDeliveries, pendingDeliveryPieces } from "../../lib/deliveries";

let env: RulesTestEnvironment;

const STORE = "dev930-store";

const asOrder = (id: string, items: unknown[], extra: Record<string, unknown> = {}): Order =>
  ({ id, storeId: STORE, customerId: "dev930-clienta", items: items as Order["items"], deposit: 0,
     orderStatus: "confirmed", paymentStatus: "unpaid",
     createdAt: "2026-12-20T10:00:00.000Z", updatedAt: "2026-12-20T10:00:00.000Z", ...extra } as unknown as Order);

const orderDoc = (id: string) =>
  ({ id, storeId: STORE, customerId: "dev930-clienta",
     items: [{ lineId: "L1", productId: "dev930-p1", productName: "Collar", quantity: 10, unitPrice: 100, subtotal: 1000, cost: 40 }],
     deposit: 0, paymentsReceivedCents: 30000, orderStatus: "confirmed", paymentStatus: "unpaid", revision: 1,
     createdAt: "2026-12-20T10:00:00.000Z", updatedAt: "2026-12-20T10:00:00.000Z" });

const deliveryEvent = (id: string, orderId: string, quantity: number): OrderDelivery =>
  ({ id, orderId, storeId: STORE, deliveredAt: "2026-12-31",
     recordedAt: "2026-12-31T10:00:00.000Z", by: "dev930-user", lines: [{ productId: "dev930-p1", quantity }] });

const savedDoc = (orderId: string) => getDoc(doc(holder.db, `orders/${orderId}`)).then((s) => s.data()!);

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("recepción parcial en dos pasos (#930)", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "users/dev930-user"), { role: "member" });
      await setDoc(doc(ctx.firestore(), "adminStores/dev930-store"), { ownerUid: "dev930-user", memberUids: ["dev930-user"] });
      // El save de la edición lee el producto de la línea (sin delta de stock:
      // la cantidad no cambia, solo se protege la evidencia).
      await setDoc(doc(ctx.firestore(), "products/dev930-p1"), {
        storeId: STORE, name: "Collar", sku: "QA-930-A", category: "jewelry",
        quantityOnHand: 10, price: 100, cost: 40, status: "draft", createdAt: "", updatedAt: "",
      });
      await setDoc(doc(ctx.firestore(), "orders/dev930-order"), orderDoc("dev930-order"));
      // Para el reintento idéntico: pedido separado, mismo diseño.
      await setDoc(doc(ctx.firestore(), "orders/dev930-dup"), orderDoc("dev930-dup"));
      // Para la evidencia acumulada #584: historial sembrado de dos eventos.
      await setDoc(doc(ctx.firestore(), "orders/dev930-sealed"), {
        ...orderDoc("dev930-sealed"),
        deliveries: [deliveryEvent("dev930-e1", "dev930-sealed", 4), deliveryEvent("dev930-e2", "dev930-sealed", 6)],
      });
    });
    holder.db = env.authenticatedContext("dev930-user").firestore();
  });
  afterAll(async () => {
    await env?.cleanup();
  });

  it("entrega en dos pasos: pendiente derivado, gate de saldo solo en la transición y sello de costo", async () => {
    // PASO 1 — entrega parcial (4 de 10): NO transición a delivered, el gate
    // de saldo no puede dispararse y el pendiente deriva 6.
    const step1 = await registerDeliveryTx({
      orderId: "dev930-order", storeId: STORE, delivery: deliveryEvent("dev930-s1", "dev930-order", 4),
    });
    expect(step1.orderStatus).toBe("confirmed");
    expect(step1.deliveredWithBalanceCents ?? undefined).toBeUndefined();
    expect(step1.deliveries).toHaveLength(1);
    expect(pendingDeliveryPieces(step1)).toBe(6);
    expect(pendingDeliveries(step1)).toEqual([{ key: "dev930-p1", productId: "dev930-p1", quantity: 6 }]);
    expect(step1.revision).toBe(2);
    // #918: el costo histórico queda sellado en la evidencia del paso 1.
    expect(step1.deliveries?.[0]?.lines[0]?.unitCostCents).toBe(4000);

    // ADVERSARIAL — excedente contra el ACUMULADO (4 entregadas, pedir 7):
    // rechaza sin tocar el ledger.
    await expect(
      registerDeliveryTx({ orderId: "dev930-order", storeId: STORE, delivery: deliveryEvent("dev930-x7", "dev930-order", 7) })
    ).rejects.toThrow(/pendientes/);
    const afterReject = await savedDoc("dev930-order");
    expect(afterReject.deliveries).toHaveLength(1);
    expect(afterReject.orderStatus).toBe("confirmed");
    expect(afterReject.revision).toBe(2);

    // PASO 2 — el resto (6): transición a delivered CON saldo descubierto
    // ($1,000 total − $300 recibido = $700) exige su confirmación firmada.
    const step2 = await registerDeliveryTx({
      orderId: "dev930-order", storeId: STORE, delivery: deliveryEvent("dev930-s2", "dev930-order", 6),
      confirmDeliveredWithBalance: true,
    });
    expect(step2.orderStatus).toBe("delivered");
    expect(step2.deliveries).toHaveLength(2);
    expect(pendingDeliveryPieces(step2)).toBe(0);
    expect(step2.revision).toBe(3);
    expect(step2.deliveredWithBalanceCents).toBe(70000);
    expect(step2.deliveredWithBalanceConfirmedBy).toBe("dev930-user");
    const finalDoc = await savedDoc("dev930-order");
    expect(finalDoc.deliveries[1].lines[0].unitCostCents).toBe(4000);
  });

  it("el reintento idéntico del evento no duplica el ledger", async () => {
    await registerDeliveryTx({ orderId: "dev930-dup", storeId: STORE, delivery: deliveryEvent("dev930-d1", "dev930-dup", 4) });
    const retried = await registerDeliveryTx({ orderId: "dev930-dup", storeId: STORE, delivery: deliveryEvent("dev930-d1", "dev930-dup", 4) });
    expect(retried.deliveries).toHaveLength(1);
    expect(retried.orderStatus).toBe("confirmed");
    const docData = await savedDoc("dev930-dup");
    expect(docData.deliveries).toHaveLength(1);
    expect(docData.revision).toBe(2);
  });

  it("la evidencia acumulada de dos eventos protege la línea (#584)", async () => {
    const before = await savedDoc("dev930-sealed");
    expect(before.deliveries).toHaveLength(2);
    // Bajar a 9 strandaría una pieza entregada de los dos eventos sumados.
    await expect(
      saveOrderWithStockTx(
        { uid: "dev930-user" } as never,
        asOrder("dev930-sealed", [{ lineId: "L1", productId: "dev930-p1", productName: "Collar", quantity: 9, unitPrice: 100, subtotal: 900 }]),
        before.revision,
        "mut-930-strand"
      )
    ).rejects.toThrow(DeliveryEvidenceError);
    expect((await savedDoc("dev930-sealed")).deliveries).toHaveLength(2);
    // Conservar lo entregado (10) y su costo sellado sigue guardando sin
    // fricción — el save lleva el MISMO costo: sin delta no hay corrección
    // firmada que exigir.
    await expect(
      saveOrderWithStockTx(
        { uid: "dev930-user" } as never,
        asOrder("dev930-sealed", [{ lineId: "L1", productId: "dev930-p1", productName: "Collar", quantity: 10, unitPrice: 100, subtotal: 1000, cost: 40 }]),
        before.revision,
        "mut-930-keep"
      )
    ).resolves.toBeDefined();
    expect((await savedDoc("dev930-sealed")).deliveries).toHaveLength(2);
  });
});
