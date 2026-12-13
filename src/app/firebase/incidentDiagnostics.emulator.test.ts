import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { initializeApp, deleteApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from "firebase/auth";
import { connectFirestoreEmulator, doc, getFirestore, setDoc } from "firebase/firestore";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";
import { readFileSync } from "node:fs";

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("development incident callable security", () => {
  let env: RulesTestEnvironment;
  let member: FirebaseApp;
  let outsider: FirebaseApp;

  async function client(name: string) {
    const app = initializeApp({ projectId: "store-os-dev", apiKey: "demo-key", authDomain: "store-os-dev.firebaseapp.com" }, `${name}-${Date.now()}`);
    const auth = getAuth(app);
    const [authHost, authPort] = (process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "127.0.0.1:9099").split(":");
    connectAuthEmulator(auth, `http://${authHost}:${authPort}`, { disableWarnings: true });
    await createUserWithEmailAndPassword(auth, `${name}-${Date.now()}@example.test`, "password123");
    const db = getFirestore(app);
    const [fsHost, fsPort] = (process.env.FIRESTORE_EMULATOR_HOST ?? "127.0.0.1:8080").split(":");
    connectFirestoreEmulator(db, fsHost, Number(fsPort));
    const fns = getFunctions(app, "us-east1");
    const [fnHost, fnPort] = (process.env.FUNCTIONS_EMULATOR_HOST ?? "127.0.0.1:5001").split(":");
    connectFunctionsEmulator(fns, fnHost, Number(fnPort));
    return app;
  }

  const report = {
    storeId: "diag_store",
    operationId: "op_0123456789abcdef0123456789abcdef",
    operation: "receiving",
    stage: "persistence",
    errorCode: "firestore/unavailable",
    appVersion: "1.32.0",
    buildSha: "abcdef1234567",
    customerName: "must never be copied",
  };
  const operations = {
    storeId: "diag_store",
    operationId: "op_0123456789abcdef0123456789abcdef",
    sessionId: `ses_${"a".repeat(32)}`,
    operation: "order",
    appVersion: "1.32.0",
    buildSha: "abcdef1234567",
    events: [{ type: "order_validation_rejected", sequence: 1, elapsedMs: 800, reason: "archived_product", productId: "prod_opaque", productStatus: "archived" }],
  };

  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    member = await client("incident-member");
    outsider = await client("incident-outsider");
    const uid = getAuth(member).currentUser!.uid;
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "adminStores/diag_store"), { ownerUid: "owner", memberUids: [uid] });
    });
  });

  afterAll(async () => {
    await env?.cleanup();
    if (member) await deleteApp(member);
    if (outsider) await deleteApp(outsider);
  });

  it("records a sanitized operation for an authenticated store member", async () => {
    const call = httpsCallable(getFunctions(member, "us-east1"), "recordDevelopmentIncident");
    await expect(call(report)).resolves.toMatchObject({ data: { recorded: true } });
  });

  it("rejects reports for a store the authenticated user cannot access", async () => {
    const call = httpsCallable(getFunctions(outsider, "us-east1"), "recordDevelopmentIncident");
    await expect(call(report)).rejects.toMatchObject({ code: "functions/permission-denied" });
  });

  it("rejects unbounded error text before it reaches Cloud Logging", async () => {
    const call = httpsCallable(getFunctions(member, "us-east1"), "recordDevelopmentIncident");
    await expect(call({ ...report, errorCode: "customer name and notes" }))
      .rejects.toMatchObject({ code: "functions/invalid-argument" });
  });

  it("records bounded operational events for a store member", async () => {
    const call = httpsCallable(getFunctions(member, "us-east1"), "recordDevelopmentOperationalEvents");
    await expect(call({ ...operations, events: [{ ...operations.events[0], notes: "must never be logged" }] }))
      .resolves.toMatchObject({ data: { recorded: 1 } });
  });

  it("rejects an operational event with free text or an unauthorized store", async () => {
    const memberCall = httpsCallable(getFunctions(member, "us-east1"), "recordDevelopmentOperationalEvents");
    await expect(memberCall({ ...operations, events: [{ ...operations.events[0], reason: "Fer no pudo guardar" }] }))
      .rejects.toMatchObject({ code: "functions/invalid-argument" });
    const outsiderCall = httpsCallable(getFunctions(outsider, "us-east1"), "recordDevelopmentOperationalEvents");
    await expect(outsiderCall(operations)).rejects.toMatchObject({ code: "functions/permission-denied" });
  });
});
