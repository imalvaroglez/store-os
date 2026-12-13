import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc } from "firebase/firestore";
import { initializeFirestore } from "firebase/firestore";
import { initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from "firebase/auth";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";
import { readFileSync } from "node:fs";

let env: RulesTestEnvironment;
let app: FirebaseApp;
let db: ReturnType<typeof initializeFirestore>;
// #653: captured in beforeAll — later tests must not depend on live auth state.
let ownerUid = "";

async function call(data: Record<string, unknown>) {
  const functions = getFunctions(app, "us-east1");
  const [host, port] = (process.env.FUNCTIONS_EMULATOR_HOST ?? "127.0.0.1:5001").split(":");
  connectFunctionsEmulator(functions, host, Number(port));
  return httpsCallable(functions, "authorizeProfitDistribution")(data);
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#632 autorización de reparto por callable", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    app = initializeApp({ projectId: "store-os-dev", apiKey: "demo-api-key", authDomain: "store-os-dev.firebaseapp.com" }, `dist-${Date.now()}`);
    const auth = getAuth(app);
    const [authHost, authPort] = (process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "127.0.0.1:9099").split(":");
    connectAuthEmulator(auth, `http://${authHost}:${authPort}`, { disableWarnings: true });
    const user = await createUserWithEmailAndPassword(auth, `distribution-${Date.now()}@example.test`, "password123");
    ownerUid = user.user.uid;
    db = initializeFirestore(app, { experimentalAutoDetectLongPolling: true });
    const [fsHost, fsPort] = (process.env.FIRESTORE_EMULATOR_HOST ?? "127.0.0.1:8080").split(":");
    const { connectFirestoreEmulator } = await import("firebase/firestore");
    connectFirestoreEmulator(db, fsHost, Number(fsPort));
    await env.withSecurityRulesDisabled(async (context) => {
      const adminDb = context.firestore();
      await setDoc(doc(adminDb, "adminStores/distribution-store"), { ownerUid: user.user.uid, memberUids: [user.user.uid] });
      await setDoc(doc(adminDb, "closes/distribution-store__2026-11__v1"), {
        id: "distribution-store__2026-11__v1", storeId: "distribution-store", period: "2026-11", version: 1,
        state: "closed", totals: { operatingResultCents: 30000 },
      });
    });
  });
  afterAll(async () => { await env?.cleanup(); });

  it("solo guarda una intención autorizada por la dueña y dentro de la utilidad pendiente", async () => {
    const input = {
      storeId: "distribution-store", period: "2026-11", closeId: "distribution-store__2026-11__v1", intentId: "first",
      authorizedAmountCents: 10000, split: { ferCents: 5000, oliviaCents: 3000, investorCents: 2000 },
    };
    const result = await call(input);
    expect(result.data).toMatchObject({ id: "distribution-store__2026-11__first" });
    const saved = await getDoc(doc(db, "profitDistributions/distribution-store__2026-11__first"));
    expect(saved.data()).toMatchObject({ authorizedAmountCents: 10000, createdBy: (await getAuth(app).currentUser)!.uid });
    await expect(call(input)).resolves.toMatchObject({ data: { id: "distribution-store__2026-11__first" } });
    await expect(call({ ...input, authorizedAmountCents: 9000, split: { ferCents: 4500, oliviaCents: 2700, investorCents: 1800 } }))
      .rejects.toMatchObject({ code: "functions/already-exists" });
    await expect(call({ ...input, intentId: "too-much", authorizedAmountCents: 25000, split: { ferCents: 12500, oliviaCents: 7500, investorCents: 5000 } }))
      .rejects.toMatchObject({ code: "functions/failed-precondition" });
    await expect(call({ ...input, intentId: "wrong-split", split: { ferCents: 4000, oliviaCents: 3000, investorCents: 3000 } }))
      .rejects.toMatchObject({ code: "functions/invalid-argument" });

    const concurrent = (intentId: string) => call({ ...input, intentId, authorizedAmountCents: 11000,
      split: { ferCents: 5500, oliviaCents: 3300, investorCents: 2200 } });
    const races = await Promise.allSettled([concurrent("race-a"), concurrent("race-b")]);
    expect(races.filter((race) => race.status === "fulfilled")).toHaveLength(1);
    let totalAuthorized = 0;
    await env.withSecurityRulesDisabled(async (context) => {
      const savedDocs = await context.firestore().collection("profitDistributions").where("storeId", "==", "distribution-store").get();
      totalAuthorized = savedDocs.docs.reduce((sum, snapshot) => sum + (snapshot.get("authorizedAmountCents") ?? 0), 0);
    });
    expect(totalAuthorized).toBeLessThanOrEqual(30000);
  });

  it("rechaza autorizar cuando un cierre previo carece de resultado y no crea el reparto", async () => {
    const uid = getAuth(app).currentUser!.uid;
    await env.withSecurityRulesDisabled(async (context) => {
      const adminDb = context.firestore();
      await setDoc(doc(adminDb, "adminStores/unknown-history-store"), { ownerUid: uid, memberUids: [uid] });
      await setDoc(doc(adminDb, "closes/unknown-history-store__2026-10__v1"), {
        id: "unknown-history-store__2026-10__v1", storeId: "unknown-history-store", period: "2026-10", version: 1,
        state: "closed", totals: {},
      });
      await setDoc(doc(adminDb, "closes/unknown-history-store__2026-11__v1"), {
        id: "unknown-history-store__2026-11__v1", storeId: "unknown-history-store", period: "2026-11", version: 1,
        state: "closed", totals: { operatingResultCents: 30000 },
      });
    });
    const input = {
      storeId: "unknown-history-store", period: "2026-11", closeId: "unknown-history-store__2026-11__v1", intentId: "unknown-history",
      authorizedAmountCents: 10000, split: { ferCents: 5000, oliviaCents: 3000, investorCents: 2000 },
    };
    await expect(call(input)).rejects.toMatchObject({ code: "functions/failed-precondition" });
    const saved = await getDoc(doc(db, "profitDistributions/unknown-history-store__2026-11__unknown-history"));
    expect(saved.exists()).toBe(false);
  });

  it("#653 — escribe compensaciones acotadas al saldo confirmado y al reparto; rechaza excesos; reintento idempotente", async () => {
    const uid = ownerUid;
    await env.withSecurityRulesDisabled(async (context) => {
      const adminDb = context.firestore();
      await setDoc(doc(adminDb, "adminStores/comp-store"), {
        ownerUid: uid, memberUids: [uid], ownerLedgerCounterpartyIds: ["operadora"],
        // B1 (devolución 13-dic): mismo titular — operadora ES la titular de la participación de Fer.
        distributionHolders: { ferCents: "operadora" },
      });
      await setDoc(doc(adminDb, "closes/comp-store__2026-11__v1"), {
        id: "comp-store__2026-11__v1", storeId: "comp-store", period: "2026-11", version: 1,
        state: "closed", totals: { operatingResultCents: 100000 },
      });
      // Deuda confirmada de operadora: cargo 70 − reembolso 50 = saldo 20.
      await setDoc(doc(adminDb, "ownerLedgerEvents/comp-c1"), {
        id: "comp-c1", storeId: "comp-store", kind: "personal_charge_covered", counterpartyId: "operadora",
        amountCents: 7000, economicDate: "2026-11-05", concept: "Cargo personal", originRef: "src-1", createdAt: "2026-11-05T00:00:00Z", createdBy: uid,
      });
      await setDoc(doc(adminDb, "ownerLedgerEvents/comp-r1"), {
        id: "comp-r1", storeId: "comp-store", kind: "reimbursement", counterpartyId: "operadora",
        amountCents: 5000, economicDate: "2026-11-08", concept: "Reembolso", originRef: "src-2", createdAt: "2026-11-08T00:00:00Z", createdBy: uid,
      });
    });
    const base = {
      storeId: "comp-store", period: "2026-11", closeId: "comp-store__2026-11__v1", intentId: "comp-ok",
      authorizedAmountCents: 10000, split: { ferCents: 5000, oliviaCents: 3000, investorCents: 2000 },
    };
    const compensations = [{ shareKey: "ferCents", counterpartyId: "operadora", amountCents: 2000 }];
    const result = await call({ ...base, compensations });
    expect(result.data).toMatchObject({ id: "comp-store__2026-11__comp-ok" });
    const event = await getDoc(doc(db, "ownerLedgerEvents/comp-store__comp-store__2026-11__comp-ok__ferCents"));
    expect(event.data()).toMatchObject({
      kind: "distribution_compensation", counterpartyId: "operadora", amountCents: 2000,
      originRef: "comp-store__2026-11__comp-ok", shareKey: "ferCents", createdBy: uid,
    });
    // Reintento idéntico: idempotente.
    await expect(call({ ...base, compensations })).resolves.toMatchObject({ data: { id: "comp-store__2026-11__comp-ok" } });
    // Saldo confirmado restante: 0 (< 5000 elegidos): rechazado, nunca acotado.
    await expect(call({
      ...base, intentId: "comp-over",
      compensations: [{ shareKey: "ferCents", counterpartyId: "operadora", amountCents: 5000 }],
    })).rejects.toMatchObject({ code: "functions/failed-precondition" });
    // Contraparte no autorizada.
    await expect(call({
      ...base, intentId: "comp-stranger",
      compensations: [{ shareKey: "ferCents", counterpartyId: "cualquiera", amountCents: 1000 }],
    })).rejects.toMatchObject({ code: "functions/invalid-argument" });
  });

  it("#653 B1 — el servidor rechaza una compensación cruzada (no sólo la lib pura) y no escribe eventos", async () => {
    const uid = ownerUid;
    await env.withSecurityRulesDisabled(async (context) => {
      const adminDb = context.firestore();
      await setDoc(doc(adminDb, "adminStores/cross-store"), {
        ownerUid: uid, memberUids: [uid], ownerLedgerCounterpartyIds: ["titular-fer", "otra"],
        distributionHolders: { ferCents: "titular-fer" },
      });
      await setDoc(doc(adminDb, "closes/cross-store__2026-11__v1"), {
        id: "cross-store__2026-11__v1", storeId: "cross-store", period: "2026-11", version: 1,
        state: "closed", totals: { operatingResultCents: 100000 },
      });
      await setDoc(doc(adminDb, "ownerLedgerEvents/cross-c1"), {
        id: "cross-c1", storeId: "cross-store", kind: "personal_charge_covered", counterpartyId: "otra",
        amountCents: 20000, economicDate: "2026-11-05", concept: "Cargo ajeno", originRef: "src-x", createdAt: "2026-11-05T00:00:00Z", createdBy: uid,
      });
    });
    const base = {
      storeId: "cross-store", period: "2026-11", closeId: "cross-store__2026-11__v1", intentId: "cross-1",
      authorizedAmountCents: 10000, split: { ferCents: 5000, oliviaCents: 3000, investorCents: 2000 },
    };
    // La deuda existe y es de una contraparte autorizada, pero NO es la
    // titular de la participación: rechazada en servidor, dentro de la tx.
    await expect(call({
      ...base,
      compensations: [{ shareKey: "ferCents", counterpartyId: "otra", amountCents: 2000 }],
    })).rejects.toMatchObject({ code: "functions/invalid-argument" });
    // Participación sin titular registrado: fail-closed, nunca "cualquiera".
    await expect(call({
      ...base, intentId: "cross-2",
      compensations: [{ shareKey: "investorCents", counterpartyId: "otra", amountCents: 1000 }],
    })).rejects.toMatchObject({ code: "functions/invalid-argument" });
    // M1: dos elecciones sobre la MISMA participación.
    await expect(call({
      ...base, intentId: "cross-3",
      compensations: [
        { shareKey: "ferCents", counterpartyId: "titular-fer", amountCents: 500 },
        { shareKey: "ferCents", counterpartyId: "otra", amountCents: 500 },
      ],
    })).rejects.toMatchObject({ code: "functions/invalid-argument" });
    let events = 0;
    await env.withSecurityRulesDisabled(async (context) => {
      events = (await context.firestore().collection("ownerLedgerEvents").where("storeId", "==", "cross-store").get()).size;
    });
    expect(events).toBe(1); // sólo el cargo original; ninguna compensación escrita
  });

  it("#653 M2 — un reintento con compensaciones distintas al intento ya usado es rechazado", async () => {
    const uid = ownerUid;
    await env.withSecurityRulesDisabled(async (context) => {
      const adminDb = context.firestore();
      await setDoc(doc(adminDb, "adminStores/replay-store"), {
        ownerUid: uid, memberUids: [uid], ownerLedgerCounterpartyIds: ["tit-fer"],
        distributionHolders: { ferCents: "tit-fer" },
      });
      await setDoc(doc(adminDb, "closes/replay-store__2026-11__v1"), {
        id: "replay-store__2026-11__v1", storeId: "replay-store", period: "2026-11", version: 1,
        state: "closed", totals: { operatingResultCents: 100000 },
      });
      await setDoc(doc(adminDb, "ownerLedgerEvents/replay-c1"), {
        id: "replay-c1", storeId: "replay-store", kind: "personal_charge_covered", counterpartyId: "tit-fer",
        amountCents: 20000, economicDate: "2026-11-05", concept: "Cargo", originRef: "src-r", createdAt: "2026-11-05T00:00:00Z", createdBy: uid,
      });
    });
    const base = {
      storeId: "replay-store", period: "2026-11", closeId: "replay-store__2026-11__v1", intentId: "replay-1",
      authorizedAmountCents: 10000, split: { ferCents: 5000, oliviaCents: 3000, investorCents: 2000 },
    };
    const compensations = [{ shareKey: "ferCents", counterpartyId: "tit-fer", amountCents: 2000 }];
    await expect(call({ ...base, compensations })).resolves.toMatchObject({ data: { id: "replay-store__2026-11__replay-1" } });
    // Replay idéntico: idempotente.
    await expect(call({ ...base, compensations })).resolves.toMatchObject({ data: { id: "replay-store__2026-11__replay-1" } });
    // Replay con OTRAS compensaciones: rechazado — el intento ya se usó.
    await expect(call({
      ...base,
      compensations: [{ shareKey: "ferCents", counterpartyId: "tit-fer", amountCents: 1000 }],
    })).rejects.toMatchObject({ code: "functions/already-exists" });
    // Replay SIN compensaciones sobre un intento compensado: también rechazado.
    await expect(call({ ...base })).rejects.toMatchObject({ code: "functions/already-exists" });
  });
});
