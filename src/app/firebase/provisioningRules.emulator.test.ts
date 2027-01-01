// #973 (F-03, P1 preventiva) contra las reglas reales: una identidad
// autenticada NO autorizada no obtiene membresía, permisos ni acceso a datos
// privados, incluso fuera de la interfaz. Fija el mecanismo vigente de
// invitación (self-join por pendingInvites con email verificado canónico) por
// su lado positivo y negativo, y el signup sin elevación de rol.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc, updateDoc } from "firebase/firestore";
import { readFileSync } from "node:fs";

let env: RulesTestEnvironment;

const OWNER = "dev973-owner";
const MEMBER = "dev973-member";
const OUTSIDER = "dev973-outsider";
const OUTSIDER_EMAIL = "outsider-u@test.com";
const STORE_A = "dev973-store-a";
const STORE_B = "dev973-store-b";
const STORE_C = "dev973-store-c";
const STORE_D = "dev973-store-d";

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("el aprovisionamiento solo por invitación (#973)", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fx = ctx.firestore();
      await setDoc(doc(fx, `users/${OWNER}`), { role: "member" });
      await setDoc(doc(fx, `users/${MEMBER}`), { role: "member" });
      await setDoc(doc(fx, `users/${OUTSIDER}`), { role: "member" });
      // store-a: invitación vigente para el outsider (vía legítima de entrada).
      await setDoc(doc(fx, `adminStores/${STORE_A}`), {
        ownerUid: OWNER, memberUids: [OWNER, MEMBER], pendingInvites: [OUTSIDER_EMAIL],
      });
      // store-b: sin invitación — el outsider no tiene camino de entrada.
      await setDoc(doc(fx, `adminStores/${STORE_B}`), { ownerUid: OWNER, memberUids: [OWNER, MEMBER] });
      // store-c: invitación para el outsider que intentará usarla para añadir
      // OTRO uid (#274: el join solo añade el propio).
      await setDoc(doc(fx, `adminStores/${STORE_C}`), {
        ownerUid: OWNER, memberUids: [OWNER, MEMBER], pendingInvites: [OUTSIDER_EMAIL],
      });
      // store-d: la invitación es para OTRO email — el outsider, aunque tenga
      // email verificado propio, no puede consumir la ajena.
      await setDoc(doc(fx, `adminStores/${STORE_D}`), {
        ownerUid: OWNER, memberUids: [OWNER, MEMBER], pendingInvites: ["otro@test.com"],
      });
      await setDoc(doc(fx, `stores/${STORE_A}`), { name: "Tienda A", ownerUid: OWNER, memberUids: [OWNER, MEMBER] });
      await setDoc(doc(fx, `customers/cust-a`), { storeId: STORE_A, name: "Clienta A", segment: "retail" });
      await setDoc(doc(fx, `orders/order-a`), {
        storeId: STORE_A, customerId: "cust-a", items: [], deposit: 0,
        orderStatus: "confirmed", paymentStatus: "unpaid", revision: 1,
        createdAt: "2026-12-31T00:00:00.000Z", updatedAt: "2026-12-31T00:00:00.000Z",
      });
      await setDoc(doc(fx, `publicStores/store-a`), { slug: "store-a", name: "Tienda A", publicProducts: [] });
    });
  });
  afterAll(async () => {
    await env?.cleanup();
  });

  // Los gets denegados pueden llegar como PERMISSION_DENIED o como evaluation
  // error (el emulador evalúa fail-closed los get() internos de las reglas);
  // el contrato es que el documento queda ilegible, no el código exacto.
  it("una identidad ajena no lee pedidos ni clientas de una tienda ajena", async () => {
    const db = env.authenticatedContext(OUTSIDER).firestore();
    await expect(getDoc(doc(db, `orders/order-a`))).rejects.toThrow();
    await expect(getDoc(doc(db, `customers/cust-a`))).rejects.toThrow();
  });

  it("una identidad ajena no lee el plano de control (adminStores/stores)", async () => {
    const db = env.authenticatedContext(OUTSIDER).firestore();
    await expect(getDoc(doc(db, `adminStores/${STORE_A}`))).rejects.toThrow();
    await expect(getDoc(doc(db, `stores/${STORE_A}`))).rejects.toThrow();
  });

  it("la proyección pública sigue siendo legible para cualquier autenticado", async () => {
    const db = env.authenticatedContext(OUTSIDER).firestore();
    await expect(getDoc(doc(db, `publicStores/store-a`))).resolves.toBeTruthy();
  });

  it("autopromoción sin invitación vigente: DENIED", async () => {
    const db = env.authenticatedContext(OUTSIDER).firestore();
    await expect(
      updateDoc(doc(db, `adminStores/${STORE_B}`), { memberUids: [OWNER, MEMBER, OUTSIDER] })
    ).rejects.toThrow(/permission/i);
  });

  it("join con email NO verificado: DENIED", async () => {
    const db = env.authenticatedContext(OUTSIDER, { email: OUTSIDER_EMAIL, email_verified: false }).firestore();
    await expect(
      updateDoc(doc(db, `adminStores/${STORE_C}`), {
        memberUids: [OWNER, MEMBER, OUTSIDER], pendingInvites: [],
      })
    ).rejects.toThrow(/permission/i);
  });

  it("la invitación no puede usarse para añadir OTRO uid (#274)", async () => {
    const db = env.authenticatedContext(OUTSIDER, { email: OUTSIDER_EMAIL, email_verified: true }).firestore();
    await expect(
      updateDoc(doc(db, `adminStores/${STORE_C}`), {
        memberUids: [OWNER, MEMBER, MEMBER], pendingInvites: [],
      })
    ).rejects.toThrow(/permission/i);
  });

  it("email verificado propio no consume la invitación de otro", async () => {
    const db = env.authenticatedContext(OUTSIDER, { email: OUTSIDER_EMAIL, email_verified: true }).firestore();
    await expect(
      updateDoc(doc(db, `adminStores/${STORE_D}`), {
        memberUids: [OWNER, MEMBER, OUTSIDER], pendingInvites: [],
      })
    ).rejects.toThrow(/permission/i);
  });

  it("el self-join no puede arrastrar dos uids nuevos", async () => {
    const db = env.authenticatedContext(OUTSIDER, { email: OUTSIDER_EMAIL, email_verified: true }).firestore();
    await expect(
      updateDoc(doc(db, `adminStores/${STORE_C}`), {
        memberUids: [OWNER, MEMBER, OUTSIDER, MEMBER], pendingInvites: [],
      })
    ).rejects.toThrow(/permission/i);
  });

  it("el self-join no puede mutar ownerUid", async () => {
    const db = env.authenticatedContext(OUTSIDER, { email: OUTSIDER_EMAIL, email_verified: true }).firestore();
    await expect(
      updateDoc(doc(db, `adminStores/${STORE_C}`), {
        memberUids: [OWNER, MEMBER, OUTSIDER], pendingInvites: [], ownerUid: OUTSIDER,
      })
    ).rejects.toThrow(/permission/i);
  });

  it("self-join legítimo: una escritura añade el propio uid y consume la invitación", async () => {
    const db = env.authenticatedContext(OUTSIDER, { email: OUTSIDER_EMAIL, email_verified: true }).firestore();
    await expect(
      updateDoc(doc(db, `adminStores/${STORE_A}`), {
        memberUids: [OWNER, MEMBER, OUTSIDER], pendingInvites: [],
      })
    ).resolves.toBeUndefined();
    // El acceso llega por la vía legítima: ahora sí lee los datos de la tienda.
    await expect(getDoc(doc(db, `orders/order-a`))).resolves.toBeTruthy();
    await expect(getDoc(doc(db, `stores/${STORE_A}`))).resolves.toBeTruthy();
  });

  it("signup sin elevación: role super_admin DENIED, role member con su email verificado guarda", async () => {
    const db = env.authenticatedContext(OUTSIDER, { email: OUTSIDER_EMAIL, email_verified: true }).firestore();
    await expect(
      setDoc(doc(db, `users/${OUTSIDER}`), {
        role: "super_admin", email: OUTSIDER_EMAIL, emailNormalized: OUTSIDER_EMAIL, emailVerified: true,
      })
    ).rejects.toThrow(/permission/i);
    await expect(
      setDoc(doc(db, `users/${OUTSIDER}`), {
        role: "member", email: OUTSIDER_EMAIL, emailNormalized: OUTSIDER_EMAIL, emailVerified: true,
      })
    ).resolves.toBeUndefined();
  });
});
