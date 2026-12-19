// #886 (B1, qa-20261217-01): the cancellation delivery confirmation is
// append-only audit evidence — the visible «Entrega por reconciliar»
// exception lives in those rows — so firestore.rules must enforce what the
// client transaction promises ("append-only… only the cancellation save may
// append one", src/types/index.ts). Forgeries must be unreachable by direct
// SDK writes: fabricating records on CREATE, rewriting or dropping an
// existing record (hiding the exception without a trace), or appending one
// signed by another operator. The legitimate cancellation save appends
// exactly ONE signed record, a well-formed self-signed append stays
// possible (same doctrine as validDeliveryAppend), and ordinary edits carry
// existing records VERBATIM.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { deleteField, doc, getDoc, setDoc, updateDoc } from "firebase/firestore";
import { readFileSync } from "node:fs";
import type { CancelDeliveryConfirmation, Order } from "../../types";

const holder = vi.hoisted(() => ({ db: null as any, app: null as any }));
vi.mock("./config", () => ({
  getFirebase: () => ({ app: holder.app, db: holder.db }),
  isFirebaseConfigured: () => true,
  FIREBASE_EMULATOR_ENABLED: true,
}));
import { saveOrderWithStockTx } from "./firestoreData";

let env: RulesTestEnvironment;

const STORE = "ccr886-store";
const UID = "ccr886-user";
const OTHER = "ccr886-someone-else";

const record = (overrides: Record<string, unknown> = {}): CancelDeliveryConfirmation =>
  ({
    id: "ccr886-rec-1",
    at: "2026-12-17T18:00:00.000Z",
    by: UID,
    discrepancyAcknowledged: true,
    lines: [{ productId: "ccr886-p1", confirmed: 1, recorded: 2, pending: 2 }],
    ...overrides,
  }) as CancelDeliveryConfirmation;

const item = (lineId: string, productId: string) =>
  ({ lineId, productId, productName: "Anillo", quantity: 2, unitPrice: 100, subtotal: 200 });

const orderDoc = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, storeId: STORE, customerId: "c1", items: [item("L1", "ccr886-p1")], deposit: 0,
     orderStatus: "cancelled", paymentStatus: "unpaid", revision: 2,
     cancelDeliveryConfirmations: [record()],
     createdAt: "2026-12-17T10:00:00.000Z", updatedAt: "2026-12-17T12:00:00.000Z", ...extra });

/** The same shape WITHOUT the confirmations field (create control, live seeds). */
const orderDocWithoutConfirmations = (id: string, extra: Record<string, unknown> = {}) => {
  const { cancelDeliveryConfirmations: _omit, ...rest } = orderDoc(id, extra);
  return rest;
};

const asOrder = (id: string, extra: Record<string, unknown> = {}): Order =>
  ({ id, storeId: STORE, customerId: "c1", items: [item("L1", `ccr886-${id}`)], deposit: 0,
     orderStatus: "confirmed", paymentStatus: "unpaid", revision: 1,
     createdAt: "2026-12-17T10:00:00.000Z", updatedAt: "2026-12-17T12:00:00.000Z", ...extra } as unknown as Order);

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("compuerta de cancelDeliveryConfirmations en reglas (#886 B1)", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, `users/${UID}`), { role: "member" });
      await setDoc(doc(db, `adminStores/${STORE}`), { ownerUid: UID, memberUids: [UID] });
      // A cancelled order that already carries ONE confirmation record —
      // the recorded discrepancy exception the rules must keep intact.
      await setDoc(doc(db, "orders/ccr886-o1"), orderDoc("ccr886-o1"));
      // Live orders for the legitimate cancellation-save path.
      await setDoc(doc(db, "products/ccr886-zero"), {
        storeId: STORE, name: "Anillo", sku: "QA-886-Z", category: "jewelry",
        quantityOnHand: 2, price: 100, cost: 40, status: "draft", createdAt: "", updatedAt: "",
      });
      await setDoc(doc(db, "orders/ccr886-live"), orderDocWithoutConfirmations("ccr886-live", {
        orderStatus: "confirmed", revision: 1, items: [item("L1", "ccr886-zero")],
      }));
      await setDoc(doc(db, "products/ccr886-delta"), {
        storeId: STORE, name: "Collar", sku: "QA-886-D", category: "jewelry",
        quantityOnHand: 2, price: 100, cost: 40, status: "draft", createdAt: "", updatedAt: "",
      });
      await setDoc(doc(db, "orders/ccr886-live2"), orderDocWithoutConfirmations("ccr886-live2", {
        orderStatus: "confirmed", revision: 1, items: [item("L1", "ccr886-delta")],
      }));
    });
    holder.app = null;
    holder.db = env.authenticatedContext(UID).firestore();
  });

  afterAll(async () => {
    await env?.cleanup();
  });

  // ── Forgeries: every one must be DENIED by the rules. ─────────────────
  it("denies creating an order that arrives with fabricated confirmations", async () => {
    await expect(
      setDoc(doc(holder.db, "orders/ccr886-forged"), orderDoc("ccr886-forged"))
    ).rejects.toThrow(/permission/i);
  });

  it("allows the same create WITHOUT the field (the denial is the gate, not the shape)", async () => {
    await setDoc(doc(holder.db, "orders/ccr886-plain"), orderDocWithoutConfirmations("ccr886-plain"));
    expect((await getDoc(doc(holder.db, "orders/ccr886-plain"))).exists()).toBe(true);
  });

  it("denies rewriting the confirmed value of an existing record", async () => {
    await expect(
      updateDoc(doc(holder.db, "orders/ccr886-o1"), {
        cancelDeliveryConfirmations: [record({ lines: [{ productId: "ccr886-p1", confirmed: 2, recorded: 2, pending: 2 }] })],
      })
    ).rejects.toThrow(/permission/i);
  });

  it("denies erasing the record (field delete or shorter list)", async () => {
    await expect(
      updateDoc(doc(holder.db, "orders/ccr886-o1"), { cancelDeliveryConfirmations: deleteField() })
    ).rejects.toThrow(/permission/i);
    await expect(
      updateDoc(doc(holder.db, "orders/ccr886-o1"), { cancelDeliveryConfirmations: [] })
    ).rejects.toThrow(/permission/i);
  });

  it("denies appending a record signed by another operator", async () => {
    await expect(
      updateDoc(doc(holder.db, "orders/ccr886-o1"), {
        cancelDeliveryConfirmations: [record(), record({ id: "ccr886-rec-2", by: OTHER })],
      })
    ).rejects.toThrow(/permission/i);
  });

  it("denies a malformed append (no lines) and a mutated prefix", async () => {
    await expect(
      updateDoc(doc(holder.db, "orders/ccr886-o1"), {
        cancelDeliveryConfirmations: [record(), record({ id: "ccr886-rec-3", lines: [] })],
      })
    ).rejects.toThrow(/permission/i);
    // Same-size rewrite of the existing entry (a changed `at` behind a fake
    // append of equal length) is not an append at all.
    await expect(
      updateDoc(doc(holder.db, "orders/ccr886-o1"), {
        cancelDeliveryConfirmations: [record({ at: "2026-12-17T23:59:00.000Z" })],
      })
    ).rejects.toThrow(/permission/i);
  });

  // ── Legitimate paths: every one must keep working. ────────────────────
  it("keeps a verbatim carry on ordinary edits (notes change only)", async () => {
    await updateDoc(doc(holder.db, "orders/ccr886-o1"), { notes: "edita sin tocar la evidencia" });
    const data = (await getDoc(doc(holder.db, "orders/ccr886-o1"))).data();
    expect(data?.cancelDeliveryConfirmations).toEqual([JSON.parse(JSON.stringify(record()))]);
    expect(data?.notes).toBe("edita sin tocar la evidencia");
  });

  it("allows a well-formed self-signed append through a direct SDK write", async () => {
    await updateDoc(doc(holder.db, "orders/ccr886-o1"), {
      cancelDeliveryConfirmations: [record(), record({ id: "ccr886-rec-2" })],
    });
    const data = (await getDoc(doc(holder.db, "orders/ccr886-o1"))).data();
    expect(data?.cancelDeliveryConfirmations).toHaveLength(2);
    expect(data?.cancelDeliveryConfirmations?.[1]).toMatchObject({ id: "ccr886-rec-2", by: UID });
    // The gate is one-directional on purpose: a SHRINK back to one record is
    // itself a deletion of evidence and must stay unreachable.
    await expect(
      updateDoc(doc(holder.db, "orders/ccr886-o1"), { cancelDeliveryConfirmations: [record()] })
    ).rejects.toThrow(/permission/i);
  });

  it("the legitimate cancellation save appends exactly one signed record (confirm 0)", async () => {
    const { order } = await saveOrderWithStockTx(
      { uid: UID } as never,
      { ...asOrder("ccr886-live"), orderStatus: "cancelled", id: "ccr886-live", items: [item("L1", "ccr886-zero")] } as unknown as Order,
      1,
      "mut-ccr886-cancel",
      { cancelDeliveryConfirmation: { lines: [], discrepancyAcknowledged: false } },
    );
    expect(order.cancelDeliveryConfirmations).toHaveLength(1);
    const data = (await getDoc(doc(holder.db, "orders/ccr886-live"))).data();
    expect(data?.cancelDeliveryConfirmations).toHaveLength(1);
    expect(data?.cancelDeliveryConfirmations?.[0]).toMatchObject({
      by: UID, discrepancyAcknowledged: false,
      lines: [{ productId: "ccr886-zero", confirmed: 0, recorded: 0, pending: 2 }],
    });
    expect(data?.deliveries).toBeUndefined();
  });

  it("the cancellation save with a confirmed delta appends the record AND the signed delivery event", async () => {
    const { order } = await saveOrderWithStockTx(
      { uid: UID } as never,
      { ...asOrder("ccr886-live2"), orderStatus: "cancelled", id: "ccr886-live2", items: [item("L1", "ccr886-delta")] } as unknown as Order,
      1,
      "mut-ccr886-cancel-delta",
      { cancelDeliveryConfirmation: { lines: [{ productId: "ccr886-delta", quantity: 1 }], discrepancyAcknowledged: false } },
    );
    expect(order.cancelDeliveryConfirmations).toHaveLength(1);
    const data = (await getDoc(doc(holder.db, "orders/ccr886-live2"))).data();
    expect(data?.cancelDeliveryConfirmations?.[0]).toMatchObject({
      by: UID,
      lines: [{ productId: "ccr886-delta", confirmed: 1, recorded: 0, pending: 2 }],
    });
    expect(data?.deliveries).toHaveLength(1);
    expect(data?.deliveries?.[0]).toMatchObject({ by: UID, orderId: "ccr886-live2", storeId: STORE });
  });
});
