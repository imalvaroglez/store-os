import { describe, it, beforeAll, beforeEach, expect, vi } from "vitest";
import {
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import { readFileSync } from "node:fs";
import { doc, getDoc, setDoc } from "firebase/firestore";
import { FIREBASE_DEV_PROJECT_ID } from "./projectIds";
import { closeDocId } from "../../lib/closeAuthorization";

// #773 r2 (B5, devolución Testing): end-to-end proof that
// editOrderCommercialDate works against REAL rules in an OPEN period. The
// transaction tx.gets the 12 deterministic close ids per affected period; in
// an open period none of them exist, and the old `closes` get rule evaluated
// `resource.data.storeId` on a missing doc — an evaluation error that denied
// EVERYONE and killed the edit in its normal route. The unit suite mocks
// tx.get, so only this suite exercises the closes reads under rules.

// rules-unit-testing bundles its own firebase/firestore copy, so its Firestore
// type is structurally incompatible with the app's at compile time (runtime is
// the same emulator protocol) — keep the holder untyped to avoid the clash.
const holder = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("./config", () => ({ getFirebase: () => ({ db: holder.db }) }));
import { editOrderCommercialDate } from "./firestoreData";
import type { AppUser } from "./auth";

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
  paymentStatus: "unpaid",
  schemaVersion: 2,
  createdAt: "2026-12-10T10:00:00.000Z",
  updatedAt: "2026-12-10T10:00:00.000Z",
};

const user = { uid: "u2", email: "op@example.com", role: "member" } as AppUser;

beforeEach(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) return;
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), "adminStores/s1"), { ownerUid: "u1", memberUids: ["u1", "u2"] });
    await setDoc(doc(ctx.firestore(), "orders/o773"), ORDER);
  });
  holder.db = env.authenticatedContext("u2").firestore();
});

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#773 B5: editOrderCommercialDate against real rules", () => {
  it("SUCCEEDS in an OPEN period: missing close probes read cleanly and the signed edit lands", async () => {
    // Before the null-safe fix this rejected with permission-denied on the
    // first tx.get of a non-existent closes doc — the normal route was dead.
    const edited = await editOrderCommercialDate(user, "o773", "2026-12-11", "Captura tardía del pedido");
    expect(edited.commercialDate).toBe("2026-12-11");
    expect(edited.commercialDateEdits).toHaveLength(1);
    expect(edited.revision).toBe(1);

    // The write really landed under the real rules.
    await env.withSecurityRulesDisabled(async (ctx) => {
      const snap = await getDoc(doc(ctx.firestore(), "orders/o773"));
      expect(snap.data()?.commercialDate).toBe("2026-12-11");
      expect(snap.data()?.commercialDateEdits).toHaveLength(1);
      expect(snap.data()?.revision).toBe(1);
    });
  });

  it("a signed-in operator can probe a missing deterministic close id (existence, no body)", async () => {
    const db = env.authenticatedContext("u2").firestore();
    const missing = closeDocId("s1", { year: 2026, month: 12 }, 1);
    const snap = await getDoc(doc(db, "closes", missing));
    expect(snap.exists()).toBe(false);
  });

  it("REFUSES in a CLOSED period and leaves the order untouched (forbidden outcome unreachable)", async () => {
    const closeId = closeDocId("s1", { year: 2026, month: 12 }, 1);
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "closes", closeId), {
        id: closeId, storeId: "s1", period: "2026-12", version: 1,
        state: "closed", createdBy: "u1", createdAt: "2026-12-12T00:00:00.000Z",
      });
    });
    await expect(editOrderCommercialDate(user, "o773", "2026-12-15", "Intento en periodo cerrado"))
      .rejects.toMatchObject({ name: "CommercialDatePeriodClosed" });
    await env.withSecurityRulesDisabled(async (ctx) => {
      const snap = await getDoc(doc(ctx.firestore(), "orders/o773"));
      expect(snap.data()?.commercialDate).toBeUndefined();
      expect(snap.data()?.commercialDateEdits).toBeUndefined();
    });
  });

  it("an EXISTING close doc is still protected from strangers (leak guard intact)", async () => {
    const closeId = closeDocId("s1", { year: 2026, month: 12 }, 1);
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "closes", closeId), {
        id: closeId, storeId: "s1", period: "2026-12", version: 1,
        state: "closed", createdBy: "u1", createdAt: "2026-12-12T00:00:00.000Z",
      });
    });
    const stranger = env.authenticatedContext("u3").firestore();
    await expect(getDoc(doc(stranger, "closes", closeId))).rejects.toMatchObject({ code: "permission-denied" });
  });
});
