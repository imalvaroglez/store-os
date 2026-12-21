import { describe, it, beforeAll, beforeEach } from "vitest";
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import { readFileSync } from "node:fs";
import { deleteDoc, doc, getDoc, setDoc, updateDoc } from "firebase/firestore";
import { FIREBASE_DEV_PROJECT_ID } from "./projectIds";

// #917 — the canonical closeRefs/{storeId}__{period} reference: deterministic
// identity, owner-only writes, advance-only monotonic updates, member reads,
// forever-undeletable. The atomic pairing with the close version is the
// authorization transaction's all-or-nothing commit (rules see pre-state).

let env: RulesTestEnvironment;
const PROJ = FIREBASE_DEV_PROJECT_ID;

beforeAll(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) return;
  env = await initializeTestEnvironment({
    projectId: PROJ,
    firestore: { rules: readFileSync("firestore.rules", "utf8") },
  });
});

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), "adminStores/s1"), { ownerUid: "u1", memberUids: ["u1", "u2"] });
    await setDoc(doc(ctx.firestore(), "adminStores/s2"), { ownerUid: "u3", memberUids: ["u3"] });
  });
});

function reference(overrides: Record<string, unknown> = {}) {
  return {
    id: "s1__2026-11", storeId: "s1", period: "2026-11",
    latestVersion: 1, latestCloseId: "s1__2026-11__v1",
    authorizedAt: "2026-12-01T10:00:00.000Z", authorizedBy: "u1",
    ...overrides,
  };
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#917 closeRefs (referencia canónica de cierres)", () => {
  it("la dueña crea la referencia bien formada", async () => {
    const db = env.authenticatedContext("u1").firestore();
    await assertSucceeds(setDoc(doc(db, "closeRefs/s1__2026-11"), reference()));
  });

  it("RECHAZA identidad no determinista (id ≠ storeId__period)", async () => {
    const db = env.authenticatedContext("u1").firestore();
    await assertFails(setDoc(doc(db, "closeRefs/s1__2026-11"), reference({ id: "otra" })));
    await assertFails(setDoc(doc(db, "closeRefs/s1__2026-11"), reference({ period: "2026-12", latestCloseId: "s1__2026-12__v1" })));
  });

  it("RECHAZA latestCloseId inconsistente con latestVersion", async () => {
    const db = env.authenticatedContext("u1").firestore();
    await assertFails(setDoc(doc(db, "closeRefs/s1__2026-11"), reference({ latestVersion: 2 })));
  });

  it("RECHAZA firma ajena y dueñas de OTRA tienda", async () => {
    const db = env.authenticatedContext("u1").firestore();
    await assertFails(setDoc(doc(db, "closeRefs/s1__2026-11"), reference({ authorizedBy: "u2" })));
    // u3 es dueña de s2, NO de s1: escribir la referencia de s1 se niega.
    const foreign = env.authenticatedContext("u3").firestore();
    await assertFails(setDoc(doc(foreign, "closeRefs/s1__2026-11"), reference({ authorizedBy: "u3" })));
  });

  it("la dueña AVANZA la referencia monótonamente; retroceder o repetir versión se rechaza", async () => {
    const db = env.authenticatedContext("u1").firestore();
    await assertSucceeds(setDoc(doc(db, "closeRefs/s1__2026-11"), reference()));
    await assertSucceeds(updateDoc(doc(db, "closeRefs/s1__2026-11"), reference({
      latestVersion: 3, latestCloseId: "s1__2026-11__v3",
    })));
    await assertFails(updateDoc(doc(db, "closeRefs/s1__2026-11"), reference({
      latestVersion: 2, latestCloseId: "s1__2026-11__v2",
    })));
  });

  it("una miembro LEE la referencia (barrera) pero no puede escribir; nadie borra", async () => {
    const owner = env.authenticatedContext("u1").firestore();
    await assertSucceeds(setDoc(doc(owner, "closeRefs/s1__2026-11"), reference()));
    const member = env.authenticatedContext("u2").firestore();
    await assertSucceeds(getDoc(doc(member, "closeRefs/s1__2026-11")));
    await assertFails(setDoc(doc(member, "closeRefs/s1__2026-11"), reference({ latestVersion: 2, latestCloseId: "s1__2026-11__v2" })));
    // El borrado está negado para todos, dueña incluida: el historial es intocable.
    await assertFails(deleteDoc(doc(owner, "closeRefs/s1__2026-11")));
  });
});
