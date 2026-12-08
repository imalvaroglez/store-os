import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, setDoc, type Firestore } from "firebase/firestore";
import { readFileSync } from "node:fs";
import { loadSettlementCloseEvidence } from "./firestoreData";

const fixture = vi.hoisted(() => ({ db: undefined as Firestore | undefined }));
vi.mock("./config", () => ({ getFirebase: () => ({ db: fixture.db }) }));
let env: RulesTestEnvironment;

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("settlement evidence under Firestore rules", () => {
  const storeId = "settlement-evidence-fixture";
  const id = storeId + "__settlement_basis__v1";
  const evidence = { startsIn: "2026-11", orders: {}, retainedCosts: {}, expenses: {} };
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    await env.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, "users/qa-owner"), { role: "member" });
      await setDoc(doc(db, "users/qa-foreign"), { role: "member" });
      await setDoc(doc(db, "adminStores", storeId), { ownerUid: "qa-owner", memberUids: ["qa-owner"] });
      await setDoc(doc(db, "closeAdjustments", id), {
        id, storeId, createdBy: "qa-owner", createdAt: "2027-01-01T00:00:00Z",
        kind: "settlement_basis", supersedes: null, revision: 1, evidence,
      });
    });
  });
  afterAll(async () => { await env?.cleanup(); });

  it("reads the revision for the right store and rejects untrusted access", async () => {
    fixture.db = env.authenticatedContext("qa-owner").firestore() as unknown as Firestore;
    await expect(loadSettlementCloseEvidence(storeId)).resolves.toEqual(evidence);
    fixture.db = env.authenticatedContext("qa-foreign").firestore() as unknown as Firestore;
    await expect(loadSettlementCloseEvidence(storeId)).rejects.toBeDefined();
  });
});
