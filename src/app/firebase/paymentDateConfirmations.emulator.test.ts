import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc } from "firebase/firestore";
import { readFileSync } from "node:fs";
import { serverTimestamp } from "firebase/firestore";

let env: RulesTestEnvironment;
const firebase = vi.hoisted(() => ({ db: null as unknown, auth: { currentUser: { uid: "owner-uid" } } }));
vi.mock("./config", () => ({ getFirebase: () => firebase }));
import { confirmUndatedPaymentDate } from "./firestoreData";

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
      await setDoc(doc(fs, "orders/order-undated/payments/pay-transaction-date"), {
        storeId: "olivia", orderId: "order-undated", kind: "payment", method: "cash", amount: 12.34,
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
    firebase.db = owner;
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

  it("rechaza fechas futuras respecto al día actual de CDMX y acepta hoy", async () => {
    const today = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Mexico_City", year: "numeric", month: "2-digit", day: "2-digit",
    }).format(new Date());
    const [year, month, day] = today.split("-").map(Number);
    const tomorrow = new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
    const owner = env.authenticatedContext("owner-uid").firestore();
    const writeNew = (id: string, date: string) => setDoc(
      doc(owner, `paymentDateConfirmations/${id}`), confirmation({ id, date }),
    );

    await writeNew("olivia__order-undated__pay-undated__today", today);
    await expect(writeNew("olivia__order-undated__pay-undated__tomorrow", tomorrow)).rejects.toThrow();
  });

  it("la transacción cliente rechaza fecha futura sin crear confirmación", async () => {
    const today = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Mexico_City", year: "numeric", month: "2-digit", day: "2-digit",
    }).format(new Date());
    const [year, month, day] = today.split("-").map(Number);
    const tomorrow = new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
    const db = env.authenticatedContext("owner-uid").firestore();
    firebase.db = db;
    const id = "olivia__order-undated__pay-transaction-date__r1";

    await expect(confirmUndatedPaymentDate({
      storeId: "olivia", orderId: "order-undated", paymentId: "pay-transaction-date",
      date: tomorrow, evidenceRef: "folio 123", expectedRevision: 0,
    })).rejects.toThrow();
    expect((await getDoc(doc(db, `paymentDateConfirmations/${id}`))).exists()).toBe(false);
  });
});
