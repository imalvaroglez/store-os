// #915 (brechas 1 y 2) contra las reglas reales: la clienta de un pedido
// no-partner vive en la MISMA tienda, y desde el primer guardado queda FIJA
// (decisión PO): ni otra tienda (brecha 1) ni otra clienta de la misma tienda
// (brecha 2) pueden reasignarse por update SDK. Las guardas ordinarias llevan
// el customerId verbatim y siguen pasando; la compatibilidad histórica de
// #997 (cliente borrada / customerId vacío) vive en create.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { deleteField, doc, setDoc, updateDoc } from "firebase/firestore";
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
      // Pedido legacy SIN customerId (p. ej. cancelado histórico del flujo de
      // devoluciones): el acceso directo a propiedad en la regla revienta con
      // estos docs, por eso el centinela .get() — verbatim-absente sigue
      // guardando, añadir una clienta post-mortem no.
      await setDoc(doc(fx, `orders/order-legacy`), {
        storeId: A, items: [], deposit: 0,
        orderStatus: "cancelled", revision: 1,
        createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z",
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

  it("update SDK reasigna hacia otra clienta de la MISMA tienda: DENIED (clienta fija, brecha 2)", async () => {
    const db = env.authenticatedContext(USER).firestore();
    await expect(
      updateDoc(doc(db, "orders/order-a"), { customerId: "cust-a2" })
    ).rejects.toThrow(/permission/i);
  });

  it("update SDK con el customerId verbatim (guarda ordinaria): guarda", async () => {
    const db = env.authenticatedContext(USER).firestore();
    await expect(
      updateDoc(doc(db, "orders/order-a"), { customerId: "cust-a1", notes: "editada" })
    ).resolves.toBeUndefined();
  });

  it("create con customerId de una clienta borrada sigue siendo válido (compat histórica #997)", async () => {
    const db = env.authenticatedContext(USER).firestore();
    await expect(
      setDoc(doc(db, "orders/order-gone"), {
        storeId: A, customerId: "cust-gone", items: [], deposit: 0,
        orderStatus: "confirmed", createdAt: "2026-12-31T00:00:00.000Z", updatedAt: "2026-12-31T00:00:00.000Z",
      })
    ).resolves.toBeUndefined();
  });

  it("update verbatim con customerId de clienta borrada sigue guardando (regresión compat #997)", async () => {
    const db = env.authenticatedContext(USER).firestore();
    await expect(
      updateDoc(doc(db, "orders/order-gone"), { customerId: "cust-gone", notes: "editada" })
    ).resolves.toBeUndefined();
  });

  it("update verbatim en un pedido legacy sin customerId sigue guardando (centinela, cancels históricos)", async () => {
    const db = env.authenticatedContext(USER).firestore();
    await expect(
      updateDoc(doc(db, "orders/order-legacy"), { notes: "materializada" })
    ).resolves.toBeUndefined();
  });

  it("añadir un customerId a un pedido legacy sin clienta: DENIED (la clienta queda fija)", async () => {
    const db = env.authenticatedContext(USER).firestore();
    await expect(
      updateDoc(doc(db, "orders/order-legacy"), { customerId: "cust-a1" })
    ).rejects.toThrow(/permission/i);
  });

  it("quitar el customerId de un pedido con clienta: DENIED (dictamen M1)", async () => {
    const db = env.authenticatedContext(USER).firestore();
    await expect(
      updateDoc(doc(db, "orders/order-a"), { customerId: deleteField() })
    ).rejects.toThrow(/permission/i);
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
