import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc } from "firebase/firestore";
import { readFileSync } from "node:fs";
import { serverTimestamp } from "firebase/firestore";

let env: RulesTestEnvironment;

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#629 fechas de cobro confirmadas (reglas)", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({ projectId: "store-os-dev", firestore: { rules: readFileSync("firestore.rules", "utf8") } });
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "adminStores/olivia"), { ownerUid: "owner-uid", memberUids: ["owner-uid", "member-uid"] });
      await setDoc(doc(fs, "orders/order-undated"), { storeId: "olivia" });
      await setDoc(doc(fs, "orders/order-undated/payments/pay-undated"), {
        storeId: "olivia", orderId: "order-undated", kind: "payment", method: "cash", amount: 170, amountCents: 17000,
      });
      await setDoc(doc(fs, "orders/order-undated/payments/pay-legacy"), {
        storeId: "olivia", orderId: "order-undated", kind: "payment", method: "cash", amount: 155.55,
      });
    });
  });
  afterAll(async () => { await env?.cleanup(); });

  const confirmation = (overrides: Record<string, unknown> = {}) => ({
    id: "olivia__order-undated__pay-undated__r1", storeId: "olivia", kind: "payment_date_confirmation",
    orderId: "order-undated", paymentId: "pay-undated", amountCents: 17000, method: "cash",
    date: "2026-11-04", evidenceRef: "recibo físico 04/11", revision: 1, supersedes: null,
    createdAt: serverTimestamp(), createdBy: "owner-uid", ...overrides,
  });

  it("allows same-store operators to read a missing confirmation before first write", async () => {
    const owner = env.authenticatedContext("owner-uid").firestore();
    const id = "olivia__order-undated__pay-undated__r1";
    expect((await getDoc(doc(owner, `paymentDateConfirmations/${id}`))).exists()).toBe(false);

    const member = env.authenticatedContext("member-uid").firestore();
    expect((await getDoc(doc(member, `paymentDateConfirmations/${id}`))).exists()).toBe(false);
    await expect(getDoc(doc(member, "paymentDateConfirmations/other-store__order__payment__r1"))).rejects.toThrow();
  });

  it("permite a la dueña agregar evidencia de fecha y solo lectura a miembros", async () => {
    const owner = env.authenticatedContext("owner-uid").firestore();
    const ref = doc(owner, "paymentDateConfirmations/olivia__order-undated__pay-undated__r1");
    await setDoc(ref, confirmation());
    expect((await getDoc(ref)).exists()).toBe(true);
    const member = env.authenticatedContext("member-uid").firestore();
    expect((await getDoc(doc(member, ref.path))).exists()).toBe(true);
    await expect(setDoc(doc(member, "paymentDateConfirmations/olivia__order-undated__pay-undated__r2"), confirmation({
      id: "olivia__order-undated__pay-undated__r2", revision: 2,
      supersedes: "olivia__order-undated__pay-undated__r1", createdBy: "member-uid",
    }))).rejects.toThrow();
  });

  it("confirma cobros legacy de centavos no representables en float y rechaza una diferencia", async () => {
    const owner = env.authenticatedContext("owner-uid").firestore();
    const id = "olivia__order-undated__pay-legacy__r1";
    const matching = confirmation({ id, paymentId: "pay-legacy", amountCents: 15555 });
    await setDoc(doc(owner, `paymentDateConfirmations/${id}`), matching);

    const wrongId = "olivia__order-undated__pay-legacy__wrong-amount";
    await expect(setDoc(doc(owner, `paymentDateConfirmations/${wrongId}`), confirmation({
      ...matching, id: wrongId, amountCents: 15556,
    }))).rejects.toThrow();
  });

  it("rechaza importe y fechas de calendario imposibles en documentos nuevos", async () => {
    const owner = env.authenticatedContext("owner-uid").firestore();
    const writeNew = (id: string, overrides: Record<string, unknown> = {}) => setDoc(
      doc(owner, `paymentDateConfirmations/${id}`),
      confirmation({ id, ...overrides }),
    );
    await expect(writeNew("olivia__order-undated__pay-undated__bad-amount", { amountCents: 16999 })).rejects.toThrow();
    await expect(writeNew("olivia__order-undated__pay-undated__feb-31", { date: "2026-02-31" })).rejects.toThrow();
    await expect(writeNew("olivia__order-undated__pay-undated__non-leap-day", { date: "2026-02-29" })).rejects.toThrow();
    await expect(writeNew("olivia__order-undated__pay-undated__1900-leap-day", { date: "1900-02-29" })).rejects.toThrow();
    await writeNew("olivia__order-undated__pay-undated__2000-leap-day", { date: "2000-02-29" });
  });
});
