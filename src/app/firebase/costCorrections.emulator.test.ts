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

// #915 — costCorrections ledger discipline on orders/{id} updates. The rules
// must reject: fabricated trails at create, appends on delivery-free orders,
// forged signatures, blank motives, no-op from==to entries, appends without a
// real items change, and prefix rewrites; and they must accept a signed
// append alongside the recosted items plus the verbatim carry.

let env: RulesTestEnvironment;
const PROJ = FIREBASE_DEV_PROJECT_ID;

beforeAll(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) return;
  env = await initializeTestEnvironment({
    projectId: PROJ,
    firestore: { rules: readFileSync("firestore.rules", "utf8") },
  });
});

const ITEMS = [{ lineId: "o915_L0", productId: "p1", productName: "Arracada", quantity: 1, unitPrice: 875, subtotal: 875, cost: 500 }];
const DELIVERIES = [{
  id: "d1", orderId: "o915", storeId: "s1", deliveredAt: "2026-12-05",
  recordedAt: "2026-12-05T20:00:00.000Z", by: "u2", lines: [{ productId: "p1", quantity: 1 }],
}];

function order(withEvidence: boolean) {
  return {
    id: "o915", storeId: "s1", customerId: "c1",
    items: ITEMS.map((item) => ({ ...item })),
    deposit: 0, orderStatus: "delivered", paymentStatus: "unpaid", schemaVersion: 2,
    ...(withEvidence ? { deliveries: DELIVERIES } : {}),
    createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z",
  };
}

const ENTRY = {
  id: "cc1", lineId: "o915_L0", productName: "Arracada", quantity: 1,
  fromUnitCost: 500, toUnitCost: 480, deltaCents: -2000,
  reason: "El costo real era $480", by: "u2", at: "2026-12-22T18:00:00.000Z",
};
const RECOSTED = [{ ...ITEMS[0], cost: 480 }];

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), "adminStores/s1"), { ownerUid: "u1", memberUids: ["u1", "u2"] });
    await setDoc(doc(ctx.firestore(), "orders/o915"), order(true));
    await setDoc(doc(ctx.firestore(), "orders/o915-plain"), order(false));
  });
});

async function memberDb() {
  return env.authenticatedContext("u2").firestore();
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#915 costCorrections (orders update rules)", () => {
  it("REJECTS a create arriving with a fabricated trail", async () => {
    const db = await memberDb();
    await assertFails(setDoc(doc(db, "orders/o915-fake"), { ...order(true), id: "o915-fake", costCorrections: [ENTRY] }));
  });

  it("REJECTS introducing a trail on a delivery-free order", async () => {
    const db = await memberDb();
    await assertFails(updateDoc(doc(db, "orders/o915-plain"), {
      items: RECOSTED, costCorrections: [ENTRY], updatedAt: ENTRY.at,
    }));
  });

  it("ACCEPTS a signed append alongside the recosted items (delivered order)", async () => {
    const db = await memberDb();
    await assertSucceeds(updateDoc(doc(db, "orders/o915"), {
      items: RECOSTED, costCorrections: [ENTRY], updatedAt: ENTRY.at,
    }));
  });

  it("ACCEPTS a verbatim carry alongside an unrelated edit", async () => {
    // The trail is born rules-disabled (the transaction's own writes go
    // through the client path, but here we just stage the evidence); from
    // then on a member may carry it verbatim on an ordinary edit — while
    // INTRODUCING it without a real items change stays denied (covered by
    // the dedicated test below).
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "orders/o915"), { ...order(true), costCorrections: [ENTRY] }, { merge: true });
    });
    const db = await memberDb();
    await assertSucceeds(updateDoc(doc(db, "orders/o915"), { notes: "Sin tocar la evidencia" }));
    // A signed APPEND alongside a new recost is still accepted after a carry.
    const second = { ...ENTRY, id: "cc2", fromUnitCost: 480, toUnitCost: 460, deltaCents: -2000, at: "2026-12-22T19:00:00.000Z" };
    const recosted2 = [{ ...ITEMS[0], cost: 460 }];
    await assertSucceeds(updateDoc(doc(db, "orders/o915"), {
      items: recosted2, costCorrections: [ENTRY, second], updatedAt: second.at,
    }));
  });

  it("REJECTS a forged signature", async () => {
    const db = await memberDb();
    await assertFails(updateDoc(doc(db, "orders/o915"), {
      items: RECOSTED, costCorrections: [{ ...ENTRY, by: "u1" }], updatedAt: ENTRY.at,
    }));
  });

  it("REJECTS a blank motive", async () => {
    const db = await memberDb();
    await assertFails(updateDoc(doc(db, "orders/o915"), {
      items: RECOSTED, costCorrections: [{ ...ENTRY, reason: "   " }], updatedAt: ENTRY.at,
    }));
  });

  it("REJECTS a no-op from == to entry", async () => {
    const db = await memberDb();
    await assertFails(updateDoc(doc(db, "orders/o915"), {
      items: RECOSTED, costCorrections: [{ ...ENTRY, fromUnitCost: 480 }], updatedAt: ENTRY.at,
    }));
  });

  it("REJECTS an append without a real items change", async () => {
    const db = await memberDb();
    await assertFails(updateDoc(doc(db, "orders/o915"), {
      costCorrections: [ENTRY], updatedAt: ENTRY.at,
    }));
  });

  it("REJECTS a prefix rewrite (drop the first entry, append a new one)", async () => {
    // Seed the existing trail rules-disabled (a member cannot introduce it
    // without an items change — that denial is its own test).
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "orders/o915"), { ...order(true), costCorrections: [ENTRY] }, { merge: true });
    });
    const db = await memberDb();
    const second = { ...ENTRY, id: "cc2", fromUnitCost: 480, toUnitCost: 460, deltaCents: -2000, at: "2026-12-22T19:00:00.000Z" };
    const recosted2 = [{ ...ITEMS[0], cost: 460 }];
    // Dropping ENTRY from the trail breaks hasAll(prev) → denied even with a
    // real items change.
    await assertFails(updateDoc(doc(db, "orders/o915"), {
      items: recosted2, costCorrections: [second], updatedAt: second.at,
    }));
    // ...while the honest chained append of the SAME second entry succeeds.
    await assertSucceeds(updateDoc(doc(db, "orders/o915"), {
      items: recosted2, costCorrections: [ENTRY, second], updatedAt: second.at,
    }));
  });
});
