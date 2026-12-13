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
      await setDoc(doc(ctx.firestore(), "adminStores/fin-store"), { ownerUid: "fin-user", memberUids: ["fin-user"], ownerLedgerCounterpartyIds: ["fer"] });
      await setDoc(doc(ctx.firestore(), "users/fin-user"), { role: "member" });
    });
    holder.db = env.authenticatedContext("fin-user").firestore();
  });
  afterAll(async () => { await env?.cleanup(); });

  const validEvent = (id: string) => ({
    id, storeId: "fin-store", kind: "personal_charge_covered", counterpartyId: "fer",
    amountCents: 20000, economicDate: "2026-11-05", concept: "Cargo personal tarjeta",
    originRef: "recon:fin-store__2026-11", createdAt: NOW, createdBy: "fin-user",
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

  // Devolución Testing 12-dic: fail-closed sobre los bloqueos P1/P2.
  it("contraparte NO autorizada por la configuración de la tienda se rechaza", async () => {
    await expect(setDoc(doc(holder.db, "ownerLedgerEvents/np1"), { ...validEvent("np1"), counterpartyId: "cualquiera" })).rejects.toThrow();
    // La dueña y los miembros SÍ son contrapartes autorizadas sin configurar.
    await setDoc(doc(holder.db, "ownerLedgerEvents/np2"), { ...validEvent("np2"), counterpartyId: "fin-user" });
    expect((await getDoc(doc(holder.db, "ownerLedgerEvents/np2"))).exists()).toBe(true);
  });

  // #653: una compensación de reparto es una autorización de dinero — solo
  // puede nacer dentro de la callable confiable (que revalida el saldo
  // confirmado en la misma transacción). Ni un miembro ni la dueña por SDK.
  it("#653 — el SDK no puede crear una compensación de reparto (solo la callable)", async () => {
    await expect(setDoc(doc(holder.db, "ownerLedgerEvents/comp1"), {
      ...validEvent("comp1"), kind: "distribution_compensation",
      originRef: "distribution-store__2026-11__first", shareKey: "ferCents",
    })).rejects.toThrow();
  });

  it("un hecho sin origen vinculado (originRef) se rechaza", async () => {
    const { originRef: _omit, ...noOrigin } = validEvent("no-orig");
    await expect(setDoc(doc(holder.db, "ownerLedgerEvents/no-orig"), noOrigin)).rejects.toThrow();
  });

  it("una reversión sin original existente en la tienda se rechaza (no crea deuda sin revertir)", async () => {
    await expect(setDoc(doc(holder.db, "ownerLedgerEvents/orph"), {
      ...validEvent("orph"), kind: "reimbursement_reversal", reverses: "no-existe",
    })).rejects.toThrow();
    // Con el original presente, la reversión con id determinista SÍ pasa
    // (y conserva el original).
    await setDoc(doc(holder.db, "ownerLedgerEvents/rb-src"), { ...validEvent("rb-src"), kind: "reimbursement", amountCents: 20000 });
    await setDoc(doc(holder.db, "ownerLedgerEvents/rb-src_rev"), {
      ...validEvent("rb-src_rev"), kind: "reimbursement_reversal", reverses: "rb-src",
    });
    expect((await getDoc(doc(holder.db, "ownerLedgerEvents/rb-src_rev"))).exists()).toBe(true);
  });

  // Devolución Testing 12-dic (bloqueo F3 07:19Z): el resultado prohibido —
  // caja negativa vía reversión excesiva o mal vinculada — debe ser
  // INALCANZABLE en servidor, no solo advertido.
  it("una reversión mayor que el reembolso original se rechaza", async () => {
    await setDoc(doc(holder.db, "ownerLedgerEvents/exc-src"), { ...validEvent("exc-src"), kind: "reimbursement", amountCents: 100 });
    await expect(setDoc(doc(holder.db, "ownerLedgerEvents/exc-src_rev"), {
      ...validEvent("exc-src_rev"), kind: "reimbursement_reversal", amountCents: 200, reverses: "exc-src",
    })).rejects.toThrow();
  });

  it("una reversión de un tipo incompatible (cargo) se rechaza", async () => {
    await setDoc(doc(holder.db, "ownerLedgerEvents/chg-src"), validEvent("chg-src"));
    await expect(setDoc(doc(holder.db, "ownerLedgerEvents/chg-src_rev"), {
      ...validEvent("chg-src_rev"), kind: "reimbursement_reversal", reverses: "chg-src",
    })).rejects.toThrow();
  });

  it("una reversión que cambia de contraparte se rechaza", async () => {
    await setDoc(doc(holder.db, "ownerLedgerEvents/cp-src"), { ...validEvent("cp-src"), kind: "reimbursement", counterpartyId: "fin-user" });
    await expect(setDoc(doc(holder.db, "ownerLedgerEvents/cp-src_rev"), {
      ...validEvent("cp-src_rev"), kind: "reimbursement_reversal", counterpartyId: "fer", reverses: "cp-src",
    })).rejects.toThrow();
  });

  it("un id de reversión no determinista se rechaza (una corrección por original)", async () => {
    await setDoc(doc(holder.db, "ownerLedgerEvents/det-src"), { ...validEvent("det-src"), kind: "reimbursement" });
    await expect(setDoc(doc(holder.db, "ownerLedgerEvents/det-cualquiera"), {
      ...validEvent("det-cualquiera"), kind: "reimbursement_reversal", reverses: "det-src",
    })).rejects.toThrow();
  });

  it("una segunda reversión del mismo original es inalcanzable (id ocupado)", async () => {
    await setDoc(doc(holder.db, "ownerLedgerEvents/once-src"), { ...validEvent("once-src"), kind: "reimbursement", amountCents: 10000 });
    await setDoc(doc(holder.db, "ownerLedgerEvents/once-src_rev"), { ...validEvent("once-src_rev"), kind: "reimbursement_reversal", amountCents: 4000, reverses: "once-src" });
    // Mismo id con contenido distinto: create sobre doc existente → denegado.
    await expect(setDoc(doc(holder.db, "ownerLedgerEvents/once-src_rev"), {
      ...validEvent("once-src_rev"), kind: "reimbursement_reversal", amountCents: 9999, reverses: "once-src",
    })).rejects.toThrow();
  });

  it("fechas con forma válida pero inexistentes en el calendario se rechazan", async () => {
    await expect(setDoc(doc(holder.db, "ownerLedgerEvents/d31"), { ...validEvent("d31"), economicDate: "2026-11-31" })).rejects.toThrow();
    await expect(setDoc(doc(holder.db, "ownerLedgerEvents/f31"), { ...validEvent("f31"), economicDate: "2026-02-31" })).rejects.toThrow();
    await expect(setDoc(doc(holder.db, "ownerLedgerEvents/f30"), { ...validEvent("f30"), economicDate: "2026-02-30" })).rejects.toThrow();
    await expect(setDoc(doc(holder.db, "ownerLedgerEvents/non-leap"), { ...validEvent("non-leap"), economicDate: "2026-02-29" })).rejects.toThrow();
    // 29 de febrero en año bisiesto sigue permitido.
    await setDoc(doc(holder.db, "ownerLedgerEvents/leap"), { ...validEvent("leap"), economicDate: "2028-02-29" });
    expect((await getDoc(doc(holder.db, "ownerLedgerEvents/leap"))).exists()).toBe(true);
    await expect(setDoc(doc(holder.db, "ownerLedgerEvents/non-leap-century"), { ...validEvent("non-leap-century"), economicDate: "1900-02-29" })).rejects.toThrow();
    await setDoc(doc(holder.db, "ownerLedgerEvents/leap-century"), { ...validEvent("leap-century"), economicDate: "2000-02-29" });
    expect((await getDoc(doc(holder.db, "ownerLedgerEvents/leap-century"))).exists()).toBe(true);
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
