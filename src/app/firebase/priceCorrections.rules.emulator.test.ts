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

// #914 — priceCorrections ledger discipline on orders/{id} updates. The rules
// must reject: fabricated trails at create, appends on evidence-free orders,
// forged signatures, blank motives, no-op from==to entries, appends without a
// real items change, and prefix rewrites; and they must accept a signed
// append alongside the repriced items plus the verbatim carry.

let env: RulesTestEnvironment;
const PROJ = FIREBASE_DEV_PROJECT_ID;

beforeAll(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) return;
  env = await initializeTestEnvironment({
    projectId: PROJ,
    firestore: { rules: readFileSync("firestore.rules", "utf8") },
  });
});

const ITEMS = [{ lineId: "o914_L0", productId: "p1", productName: "Arracada", quantity: 1, unitPrice: 875, subtotal: 875 }];
const DELIVERIES = [{
  id: "d1", orderId: "o914", storeId: "s1", deliveredAt: "2026-12-05",
  recordedAt: "2026-12-05T20:00:00.000Z", by: "u2", lines: [{ productId: "p1", quantity: 1 }],
}];

function order(withEvidence: boolean) {
  return {
    id: "o914", storeId: "s1", customerId: "c1",
    items: ITEMS.map((item) => ({ ...item })),
    deposit: 0, orderStatus: "delivered", paymentStatus: "unpaid", schemaVersion: 2,
    ...(withEvidence ? { deliveries: DELIVERIES } : {}),
    createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z",
  };
}

const ENTRY = {
  id: "pc1", lineId: "o914_L0", productName: "Arracada", quantity: 1,
  fromUnitPrice: 875, toUnitPrice: 885, deltaCents: 1000,
  reason: "El precio acordado era $10 más", by: "u2", at: "2026-12-21T18:00:00.000Z",
};
const REPRICED = [{ ...ITEMS[0], unitPrice: 885, subtotal: 885 }];

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), "adminStores/s1"), { ownerUid: "u1", memberUids: ["u1", "u2"] });
    await setDoc(doc(ctx.firestore(), "orders/o914"), order(true));
    await setDoc(doc(ctx.firestore(), "orders/o914-plain"), order(false));
  });
});

async function memberDb() {
  return env.authenticatedContext("u2").firestore();
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#914 priceCorrections (orders update rules)", () => {
  it("REJECTS a create arriving with a fabricated trail", async () => {
    const db = await memberDb();
    await assertFails(setDoc(doc(db, "orders/o914-fake"), { ...order(true), id: "o914-fake", priceCorrections: [ENTRY] }));
  });

  it("REJECTS introducing a trail on an evidence-free order", async () => {
    const db = await memberDb();
    await assertFails(updateDoc(doc(db, "orders/o914-plain"), {
      items: REPRICED, priceCorrections: [ENTRY], updatedAt: ENTRY.at,
    }));
  });

  it("ACCEPTS a signed append alongside the repriced items (evidenced order)", async () => {
    const db = await memberDb();
    await assertSucceeds(updateDoc(doc(db, "orders/o914"), {
      items: REPRICED, priceCorrections: [ENTRY], paymentStatus: "unpaid", updatedAt: ENTRY.at,
    }));
  });

  it("REJECTS a forged signature (by ≠ caller)", async () => {
    const db = await memberDb();
    await assertFails(updateDoc(doc(db, "orders/o914"), {
      items: REPRICED, priceCorrections: [{ ...ENTRY, by: "u1" }], updatedAt: ENTRY.at,
    }));
  });

  it("REJECTS a blank motive", async () => {
    const db = await memberDb();
    await assertFails(updateDoc(doc(db, "orders/o914"), {
      items: REPRICED, priceCorrections: [{ ...ENTRY, reason: "   " }], updatedAt: ENTRY.at,
    }));
  });

  it("REJECTS a no-op entry (from == to)", async () => {
    const db = await memberDb();
    await assertFails(updateDoc(doc(db, "orders/o914"), {
      items: REPRICED, priceCorrections: [{ ...ENTRY, fromUnitPrice: 885 }], updatedAt: ENTRY.at,
    }));
  });

  it("REJECTS an append without a real items change", async () => {
    const db = await memberDb();
    await assertFails(updateDoc(doc(db, "orders/o914"), {
      priceCorrections: [ENTRY], updatedAt: ENTRY.at,
    }));
  });

  it("REJECTS a rewrite of the existing trail (prefix tamper)", async () => {
    const db = await memberDb();
    await assertSucceeds(updateDoc(doc(db, "orders/o914"), {
      items: REPRICED, priceCorrections: [ENTRY], paymentStatus: "unpaid", updatedAt: ENTRY.at,
    }));
    const second = { ...ENTRY, id: "pc2", fromUnitPrice: 885, toUnitPrice: 890, deltaCents: 500, at: "2026-12-21T19:00:00.000Z" };
    const rep2 = [{ ...ITEMS[0], unitPrice: 890, subtotal: 890 }];
    await assertFails(updateDoc(doc(db, "orders/o914"), {
      items: rep2,
      priceCorrections: [{ ...ENTRY, reason: "Historia reescrita" }, second],
      updatedAt: second.at,
    }));
  });

  it("ACCEPTS a chained second correction and the verbatim carry", async () => {
    const db = await memberDb();
    await assertSucceeds(updateDoc(doc(db, "orders/o914"), {
      items: REPRICED, priceCorrections: [ENTRY], paymentStatus: "unpaid", updatedAt: ENTRY.at,
    }));
    const second = { ...ENTRY, id: "pc2", fromUnitPrice: 885, toUnitPrice: 890, deltaCents: 500, at: "2026-12-21T19:00:00.000Z" };
    const rep2 = [{ ...ITEMS[0], unitPrice: 890, subtotal: 890 }];
    await assertSucceeds(updateDoc(doc(db, "orders/o914"), {
      items: rep2, priceCorrections: [ENTRY, second], paymentStatus: "unpaid", updatedAt: second.at,
    }));
    // An ordinary notes edit carrying the trail verbatim keeps working.
    await assertSucceeds(updateDoc(doc(db, "orders/o914"), {
      notes: "Nota nueva", items: rep2, priceCorrections: [ENTRY, second], updatedAt: second.at,
    }));
  });

  it("REJECTS bursting more than 12 entries in one write", async () => {
    const db = await memberDb();
    const burst = Array.from({ length: 13 }, (_, i) => ({ ...ENTRY, id: `pc${i}` }));
    await assertFails(updateDoc(doc(db, "orders/o914"), {
      items: REPRICED, priceCorrections: burst, updatedAt: ENTRY.at,
    }));
  });
});
