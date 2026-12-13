import { describe, it, beforeAll, beforeEach } from "vitest";
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import { readFileSync } from "node:fs";
import { doc, setDoc, updateDoc } from "firebase/firestore";
import { FIREBASE_DEV_PROJECT_ID } from "./projectIds";

// #773 — commercial date ledger discipline on orders/{id} updates.
// The rules must reject: a silent date change, a change with an inconsistent
// entry (wrong from/to), a forged signature, and any rewrite of the ledger
// itself; and they must accept exactly one consistent signed append.

let env: RulesTestEnvironment;
const PROJ = FIREBASE_DEV_PROJECT_ID;

beforeAll(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) return;
  env = await initializeTestEnvironment({
    projectId: PROJ,
    firestore: { rules: readFileSync("firestore.rules", "utf8") },
  });
});

const ORDER = {
  id: "o773",
  storeId: "s1",
  customerId: "c1",
  items: [{ lineId: "o773_L0", productId: "p1", productName: "Pinza", quantity: 1, unitPrice: 100, subtotal: 100 }],
  deposit: 0,
  orderStatus: "confirmed",
  schemaVersion: 2,
  createdAt: "2026-12-10T10:00:00.000Z",
  updatedAt: "2026-12-10T10:00:00.000Z",
};

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), "adminStores/s1"), { ownerUid: "u1", memberUids: ["u1", "u2"] });
    await setDoc(doc(ctx.firestore(), "orders/o773"), ORDER);
  });
});

async function memberDb() {
  return env.authenticatedContext("u2").firestore();
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#773 commercial date ledger (orders update rules)", () => {
  it("a member CAN set the date at creation-style create (declaration)", async () => {
    const db = await memberDb();
    await assertSucceeds(setDoc(doc(db, "orders/o773-new"), { ...ORDER, id: "o773-new", commercialDate: "2026-12-10" }));
  });

  it("REJECTS a silent commercialDate change (no ledger entry)", async () => {
    const db = await memberDb();
    await assertFails(updateDoc(doc(db, "orders/o773"), { commercialDate: "2026-12-11" }));
  });

  it("ACCEPTS one consistent signed append (from=null when absent)", async () => {
    const db = await memberDb();
    await assertSucceeds(updateDoc(doc(db, "orders/o773"), {
      commercialDate: "2026-12-11",
      commercialDateEdits: [{ from: null, to: "2026-12-11", reason: "Captura tardía del pedido", by: "u2", at: "2026-12-12T00:00:00.000Z" }],
    }));
  });

  it("REJECTS an entry whose from does not match the stored value", async () => {
    const db = await memberDb();
    await assertFails(updateDoc(doc(db, "orders/o773"), {
      commercialDate: "2026-12-11",
      commercialDateEdits: [{ from: "2026-12-01", to: "2026-12-11", reason: "Motivo válido", by: "u2", at: "2026-12-12T00:00:00.000Z" }],
    }));
  });

  it("REJECTS a forged signature (by ≠ caller)", async () => {
    const db = await memberDb();
    await assertFails(updateDoc(doc(db, "orders/o773"), {
      commercialDate: "2026-12-11",
      commercialDateEdits: [{ from: null, to: "2026-12-11", reason: "Motivo válido", by: "u1", at: "2026-12-12T00:00:00.000Z" }],
    }));
  });

  it("REJECTS an empty motive", async () => {
    const db = await memberDb();
    await assertFails(updateDoc(doc(db, "orders/o773"), {
      commercialDate: "2026-12-11",
      commercialDateEdits: [{ from: null, to: "2026-12-11", reason: "   ", by: "u2", at: "2026-12-12T00:00:00.000Z" }],
    }));
  });

  it("REJECTS a rewrite of the existing ledger without a date change", async () => {
    const db = await memberDb();
    const first = [{ from: null, to: "2026-12-11", reason: "Motivo válido", by: "u2", at: "2026-12-12T00:00:00.000Z" }];
    await assertSucceeds(updateDoc(doc(db, "orders/o773"), { commercialDate: "2026-12-11", commercialDateEdits: first }));
    // Silent rewrite of the trail (prefix tampering) must not land.
    await assertFails(updateDoc(doc(db, "orders/o773"), {
      commercialDateEdits: [{ from: null, to: "2026-12-11", reason: "Historia reescrita", by: "u2", at: "2026-12-12T00:00:00.000Z" }],
    }));
  });

  it("ACCEPTS a second chained edit with from = the previous date", async () => {
    const db = await memberDb();
    const first = [{ from: null, to: "2026-12-11", reason: "Motivo válido", by: "u2", at: "2026-12-12T00:00:00.000Z" }];
    await assertSucceeds(updateDoc(doc(db, "orders/o773"), { commercialDate: "2026-12-11", commercialDateEdits: first }));
    await assertSucceeds(updateDoc(doc(db, "orders/o773"), {
      commercialDate: "2026-12-12",
      commercialDateEdits: [...first, { from: "2026-12-11", to: "2026-12-12", reason: "Corrección adicional", by: "u2", at: "2026-12-13T00:00:00.000Z" }],
    }));
  });

  it("B2: REJECTS a create arriving with a fabricated ledger", async () => {
    const db = await memberDb();
    await assertFails(setDoc(doc(db, "orders/o773-fake"), { ...ORDER, id: "o773-fake",
      commercialDate: "2026-12-11",
      commercialDateEdits: [{ from: null, to: "2026-12-11", reason: "Historia fabricada", by: "u1", at: "2026-12-12T00:00:00.000Z" }],
    }));
  });

  it("B2: REJECTS a create with a malformed commercialDate (would brick future edits)", async () => {
    const db = await memberDb();
    await assertFails(setDoc(doc(db, "orders/o773-bad"), { ...ORDER, id: "o773-bad", commercialDate: "10-dic-2026" }));
  });

  it("B2: ACCEPTS a create declaring a well-formed commercialDate (no ledger)", async () => {
    const db = await memberDb();
    await assertSucceeds(setDoc(doc(db, "orders/o773-ok"), { ...ORDER, id: "o773-ok", commercialDate: "2026-12-10" }));
  });

  it("B3: REJECTS an append whose prefix was tampered", async () => {
    const db = await memberDb();
    const first = [{ from: null, to: "2026-12-11", reason: "Motivo válido", by: "u2", at: "2026-12-12T00:00:00.000Z" }];
    await assertSucceeds(updateDoc(doc(db, "orders/o773"), { commercialDate: "2026-12-11", commercialDateEdits: first }));
    // Append + rewrite of the first entry's motive: hasAll(prev) denies it.
    await assertFails(updateDoc(doc(db, "orders/o773"), {
      commercialDate: "2026-12-12",
      commercialDateEdits: [
        { from: null, to: "2026-12-11", reason: "Motivo REESCRITO", by: "u2", at: "2026-12-12T00:00:00.000Z" },
        { from: "2026-12-11", to: "2026-12-12", reason: "Corrección adicional", by: "u2", at: "2026-12-13T00:00:00.000Z" },
      ],
    }));
  });

  it("an ordinary save carrying the trail verbatim still works", async () => {
    const db = await memberDb();
    const first = [{ from: null, to: "2026-12-11", reason: "Motivo válido", by: "u2", at: "2026-12-12T00:00:00.000Z" }];
    await assertSucceeds(updateDoc(doc(db, "orders/o773"), { commercialDate: "2026-12-11", commercialDateEdits: first }));
    // A notes edit that carries both fields unchanged must not be blocked.
    await assertSucceeds(updateDoc(doc(db, "orders/o773"), {
      notes: "Nota nueva",
      commercialDate: "2026-12-11",
      commercialDateEdits: first,
    }));
  });
});
