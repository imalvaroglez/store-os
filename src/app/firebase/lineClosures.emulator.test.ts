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

// #915 — lineClosures ledger discipline on orders/{id} updates. The rules
// must reject: fabricated trails at create, appends on delivery-free orders,
// forged signatures, blank motives, arithmetic violations
// (ordered != delivered + removed), rising deltas, appends without a real
// items change, and prefix rewrites; and they must accept a signed append
// alongside the reduced items plus the verbatim carry.

let env: RulesTestEnvironment;
const PROJ = FIREBASE_DEV_PROJECT_ID;

beforeAll(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) return;
  env = await initializeTestEnvironment({
    projectId: PROJ,
    firestore: { rules: readFileSync("firestore.rules", "utf8") },
  });
});

const ITEMS = [
  { lineId: "o915_L0", productId: "p1", productName: "Anillo", quantity: 5, unitPrice: 100, subtotal: 500 },
  { lineId: "o915_L1", productId: "p2", productName: "Guante", quantity: 1, unitPrice: 80, subtotal: 80 },
];
const DELIVERIES = [{
  id: "d1", orderId: "o915", storeId: "s1", deliveredAt: "2026-12-05",
  recordedAt: "2026-12-05T20:00:00.000Z", by: "u2", lines: [{ productId: "p1", quantity: 2 }],
}];

function order(withEvidence: boolean) {
  return {
    id: "o915", storeId: "s1", customerId: "c1",
    items: ITEMS.map((item) => ({ ...item })),
    deposit: 0, orderStatus: "confirmed", paymentStatus: "unpaid", schemaVersion: 2,
    ...(withEvidence ? { deliveries: DELIVERIES } : {}),
    createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z",
  };
}

const ENTRY = {
  id: "lc1", lineId: "o915_L0", productName: "Anillo",
  orderedQuantity: 5, deliveredQuantity: 2, removedQuantity: 3,
  unitPrice: 100, deltaCents: -30000,
  reason: "La clienta ya no quiere las 3 piezas restantes", by: "u2", at: "2026-12-31T18:00:00.000Z",
};
const REDUCED = [
  { ...ITEMS[0], quantity: 2, subtotal: 200 },
  { ...ITEMS[1] },
];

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

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#915 lineClosures (orders update rules)", () => {
  it("REJECTS a create arriving with a fabricated trail", async () => {
    const db = await memberDb();
    await assertFails(setDoc(doc(db, "orders/o915-fake"), { ...order(true), id: "o915-fake", lineClosures: [ENTRY] }));
  });

  it("REJECTS introducing a trail on a delivery-free order", async () => {
    const db = await memberDb();
    await assertFails(updateDoc(doc(db, "orders/o915-plain"), {
      items: REDUCED, lineClosures: [ENTRY], updatedAt: ENTRY.at,
    }));
  });

  it("ACCEPTS a signed append alongside the reduced items (partially delivered order)", async () => {
    const db = await memberDb();
    await assertSucceeds(updateDoc(doc(db, "orders/o915"), {
      items: REDUCED, lineClosures: [ENTRY], updatedAt: ENTRY.at,
    }));
  });

  it("ACCEPTS a verbatim carry alongside an unrelated edit", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "orders/o915"), { ...order(true), lineClosures: [ENTRY] }, { merge: true });
    });
    const db = await memberDb();
    await assertSucceeds(updateDoc(doc(db, "orders/o915"), { notes: "Sin tocar la evidencia" }));
  });

  it("REJECTS a forged signature", async () => {
    const db = await memberDb();
    await assertFails(updateDoc(doc(db, "orders/o915"), {
      items: REDUCED, lineClosures: [{ ...ENTRY, by: "u1" }], updatedAt: ENTRY.at,
    }));
  });

  it("REJECTS a blank motive", async () => {
    const db = await memberDb();
    await assertFails(updateDoc(doc(db, "orders/o915"), {
      items: REDUCED, lineClosures: [{ ...ENTRY, reason: "   " }], updatedAt: ENTRY.at,
    }));
  });

  it("REJECTS an arithmetic violation (ordered != delivered + removed)", async () => {
    const db = await memberDb();
    await assertFails(updateDoc(doc(db, "orders/o915"), {
      items: REDUCED, lineClosures: [{ ...ENTRY, orderedQuantity: 4 }], updatedAt: ENTRY.at,
    }));
  });

  it("REJECTS a zero-removal entry", async () => {
    const db = await memberDb();
    await assertFails(updateDoc(doc(db, "orders/o915"), {
      items: REDUCED, lineClosures: [{ ...ENTRY, removedQuantity: 0 }], updatedAt: ENTRY.at,
    }));
  });

  it("REJECTS a rising sale delta", async () => {
    const db = await memberDb();
    await assertFails(updateDoc(doc(db, "orders/o915"), {
      items: REDUCED, lineClosures: [{ ...ENTRY, deltaCents: 1 }], updatedAt: ENTRY.at,
    }));
  });

  it("REJECTS an append without a real items change", async () => {
    const db = await memberDb();
    await assertFails(updateDoc(doc(db, "orders/o915"), {
      lineClosures: [ENTRY], updatedAt: ENTRY.at,
    }));
  });

  it("REJECTS a prefix rewrite (drop the first entry, append a new one)", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "orders/o915"), { ...order(true), lineClosures: [ENTRY] }, { merge: true });
    });
    const db = await memberDb();
    const second = { ...ENTRY, id: "lc2", reason: "Segundo cierre", at: "2026-12-31T19:00:00.000Z" };
    await assertFails(updateDoc(doc(db, "orders/o915"), {
      items: REDUCED, lineClosures: [second], updatedAt: second.at,
    }));
  });
});
