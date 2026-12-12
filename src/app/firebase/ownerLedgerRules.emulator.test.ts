import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { deleteDoc, doc, getDoc, setDoc, updateDoc } from "firebase/firestore";
import { readFileSync } from "node:fs";

const holder = vi.hoisted(() => ({ db: null as any }));

let env: RulesTestEnvironment;
const NOW = new Date().toISOString();

// #652 — reglas de cuentas por cobrar a propietarios y adelantos de terceros:
// append-only, solo miembros de la tienda, con los campos del contrato
// (contraparte explícita, fecha económica, concepto no vacío, kind válido).
describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#652 — reglas de cuentas por cobrar", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "adminStores/fin-store"), { ownerUid: "fin-user", memberUids: ["fin-user"] });
      await setDoc(doc(ctx.firestore(), "users/fin-user"), { role: "member" });
    });
    holder.db = env.authenticatedContext("fin-user").firestore();
  });
  afterAll(async () => { await env?.cleanup(); });

  const validEvent = (id: string) => ({
    id, storeId: "fin-store", kind: "personal_charge_covered", counterpartyId: "fer",
    amountCents: 20000, economicDate: "2026-11-05", concept: "Cargo personal tarjeta",
    createdAt: NOW, createdBy: "fin-user",
  });

  it("un miembro registra un evento válido", async () => {
    await setDoc(doc(holder.db, "ownerLedgerEvents/own1"), validEvent("own1"));
    expect((await getDoc(doc(holder.db, "ownerLedgerEvents/own1"))).exists()).toBe(true);
  });

  it("contraparte ausente, concepto vacío o kind inválido se rechazan (fail closed)", async () => {
    await expect(setDoc(doc(holder.db, "ownerLedgerEvents/own2"), { ...validEvent("own2"), counterpartyId: " " })).rejects.toThrow();
    await expect(setDoc(doc(holder.db, "ownerLedgerEvents/own3"), { ...validEvent("own3"), concept: "   " })).rejects.toThrow();
    await expect(setDoc(doc(holder.db, "ownerLedgerEvents/own4"), { ...validEvent("own4"), kind: "invented_kind" })).rejects.toThrow();
    await expect(setDoc(doc(holder.db, "ownerLedgerEvents/own5"), { ...validEvent("own5"), economicDate: "2026-13-01" })).rejects.toThrow();
    await expect(setDoc(doc(holder.db, "ownerLedgerEvents/own6"), { ...validEvent("own6"), amountCents: -1 })).rejects.toThrow();
    await expect(setDoc(doc(holder.db, "ownerLedgerEvents/own7"), { ...validEvent("own7"), createdBy: "someone-else" })).rejects.toThrow();
  });

  it("la reversión conserva el original: update y delete denegados incluso al miembro", async () => {
    await expect(updateDoc(doc(holder.db, "ownerLedgerEvents/own1"), { amountCents: 1 })).rejects.toThrow(/PERMISSION/i);
    await expect(deleteDoc(doc(holder.db, "ownerLedgerEvents/own1"))).rejects.toThrow();
  });

  it("un no-miembro no lee ni escribe eventos de la tienda", async () => {
    const foreign = env.authenticatedContext("stranger-652").firestore();
    await expect(getDoc(doc(foreign, "ownerLedgerEvents/own1"))).rejects.toThrow();
    await expect(setDoc(doc(foreign, "ownerLedgerEvents/x652"), { ...validEvent("x652"), createdBy: "stranger-652" })).rejects.toThrow();
  });

  it("otra tienda queda fuera (aislamiento por storeId)", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "adminStores/fin-store-b"), { ownerUid: "fin-user-b", memberUids: ["fin-user-b"] });
    });
    const otherStore = env.authenticatedContext("fin-user").firestore();
    await expect(setDoc(doc(otherStore, "ownerLedgerEvents/cross"), { ...validEvent("cross"), storeId: "fin-store-b" })).rejects.toThrow();
  });
});
