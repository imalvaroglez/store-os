// #915 (brecha 1) contra las reglas reales: la clienta de un pedido
// no-partner vive en la MISMA tienda. Un customerId de otra tienda cruzaría
// el aislamiento multi-tenant por re-derivación (customerCredit agrega por
// storeId+customerId: saldo, cobros e histórico cambiarían de tienda con un
// solo update SDK). El branch partner ya exigía el match — aquí se blinda el
// no-partner en update y create, y se preserva la compatibilidad histórica
// (cliente borrada / customerId vacío).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, setDoc, updateDoc } from "firebase/firestore";
import { readFileSync } from "node:fs";

let env: RulesTestEnvironment;

const USER = "dev915-user";
const A = "dev915-store-a";
const B = "dev915-store-b";

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("la clienta del pedido vive en la misma tienda (#915)", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fx = ctx.firestore();
      await setDoc(doc(fx, `users/${USER}`), { role: "member" });
      await setDoc(doc(fx, `adminStores/${A}`), { ownerUid: USER, memberUids: [USER] });
      await setDoc(doc(fx, `adminStores/${B}`), { ownerUid: USER, memberUids: [USER] });
      // El mismo usuario opera ambas tiendas: el adversarial es una member
      // legítima que reasigna hacia la clienta de la OTRA tienda.
      await setDoc(doc(fx, `customers/cust-a1`), { storeId: A, name: "Clienta A1", segment: "retail" });
      await setDoc(doc(fx, `customers/cust-a2`), { storeId: A, name: "Clienta A2", segment: "retail" });
      await setDoc(doc(fx, `customers/cust-b1`), { storeId: B, name: "Clienta B1", segment: "retail" });
      await setDoc(doc(fx, `orders/order-a`), {
        storeId: A, customerId: "cust-a1", items: [], deposit: 0,
        orderStatus: "confirmed", paymentStatus: "unpaid", revision: 1,
        createdAt: "2026-12-31T00:00:00.000Z", updatedAt: "2026-12-31T00:00:00.000Z",
      });
    });
  });
  afterAll(async () => {
    await env?.cleanup();
  });

  it("update SDK reasigna hacia la clienta de OTRA tienda: DENIED", async () => {
    const db = env.authenticatedContext(USER).firestore();
    await expect(
      updateDoc(doc(db, "orders/order-a"), { customerId: "cust-b1" })
    ).rejects.toThrow(/permission/i);
  });

  it("update SDK reasigna hacia otra clienta de la MISMA tienda: guarda", async () => {
    const db = env.authenticatedContext(USER).firestore();
    await expect(
      updateDoc(doc(db, "orders/order-a"), { customerId: "cust-a2" })
    ).resolves.toBeUndefined();
  });

  it("customerId de una clienta borrada sigue siendo válido (compat histórica)", async () => {
    const db = env.authenticatedContext(USER).firestore();
    await expect(
      updateDoc(doc(db, "orders/order-a"), { customerId: "cust-gone" })
    ).resolves.toBeUndefined();
  });

  it("create SDK con la clienta de OTRA tienda: DENIED", async () => {
    const db = env.authenticatedContext(USER).firestore();
    await expect(
      setDoc(doc(db, "orders/order-cross"), {
        storeId: A, customerId: "cust-b1", items: [], deposit: 0,
        orderStatus: "confirmed", createdAt: "2026-12-31T00:00:00.000Z", updatedAt: "2026-12-31T00:00:00.000Z",
      })
    ).rejects.toThrow(/permission/i);
  });

  it("create SDK con clienta de la misma tienda: guarda", async () => {
    const db = env.authenticatedContext(USER).firestore();
    await expect(
      setDoc(doc(db, "orders/order-same"), {
        storeId: A, customerId: "cust-a2", items: [], deposit: 0,
        orderStatus: "confirmed", createdAt: "2026-12-31T00:00:00.000Z", updatedAt: "2026-12-31T00:00:00.000Z",
      })
    ).resolves.toBeUndefined();
  });
});
