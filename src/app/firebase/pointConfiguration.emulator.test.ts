// #670 — deactivation/reactivation lifecycle against the REAL rules + auth +
// functions emulators. The five blocking balances are read from the point's
// own evidence (entries, exhibitor pieces, cut settlement, #601 adjustments),
// so each blocker is seeded exactly as the trusted operations would leave it.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc, updateDoc, type Firestore } from "firebase/firestore";
import { initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from "firebase/auth";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";
import { readFileSync } from "node:fs";
import { planCortePort } from "../../../functions/src/pointCutMath.mjs";

const holder = vi.hoisted(() => ({ db: null as any }));
vi.mock("./config", () => ({
  getFirebase: () => ({ db: holder.db }),
  isFirebaseConfigured: () => true,
  FIREBASE_EMULATOR_ENABLED: true,
}));

let env: RulesTestEnvironment;

async function emulatedClientApp(name: string): Promise<{ app: FirebaseApp; uid: string }> {
  const app = initializeApp(
    { projectId: "store-os-dev", apiKey: "demo-api-key", authDomain: "store-os-dev.firebaseapp.com" },
    name,
  );
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "127.0.0.1:9099"}`, { disableWarnings: true });
  const created = await createUserWithEmailAndPassword(auth, `${name}-${Date.now()}@example.test`, "password123");
  return { app, uid: created.user.uid };
}

const STORE = "cfg-store";
const NOW = "2026-12-12T12:00:00.000Z";

function cutTotals(netCents: number) {
  return {
    grossSaleCents: netCents + 1000, commissionCents: 1000, netCents,
    soldCostCents: 3000, writeOffCostCents: 0, resultCents: netCents - 3000, remainingUnits: 0,
  };
}

async function call(app: FirebaseApp, name: string, data: Record<string, unknown>) {
  const fns = getFunctions(app, "us-east1");
  const [fnHost, fnPort] = (process.env.FUNCTIONS_EMULATOR_HOST ?? "127.0.0.1:5001").split(":");
  connectFunctionsEmulator(fns, fnHost, Number(fnPort));
  return httpsCallable(fns, name)(data);
}

/** registerPointCut with allocations derived from the entries, the way the
 * app's preview does (same helper the corte's own tests use). */
async function registerCut(app: FirebaseApp, pointId: string, intentId: string, qty: number, commissionRate = 0.2) {
  let entries: Array<Record<string, any>> = [];
  await env.withSecurityRulesDisabled(async (ctx) => {
    const snap = await ctx.firestore().collection("pointEntries").where("pointId", "==", pointId).get();
    entries = snap.docs.map((e) => ({ id: e.id, ...e.data() }));
  });
  const line = { productId: "p1", variantId: "", markedPriceCents: entries[0]?.markedPriceCents ?? 10000, soldQty: qty };
  const plan = planCortePort(entries as any, [line], [], commissionRate, "2026-12-10");
  return call(app, "registerPointCut", {
    storeId: STORE, pointId, intentId, effectiveDate: "2026-12-10", commissionRate,
    lines: [line], writeOffs: [],
    expectedSaleAllocations: plan.saleAllocations, expectedWriteOffAllocations: plan.writeOffAllocations,
  });
}

/** Read/write outside the rules, only to SEED evidence the way the trusted
 * operations would have left it; assertions always go through callables. */
async function seed<T>(fn: (fs: Firestore) => Promise<T>): Promise<T> {
  // withSecurityRulesDisabled resolves void — capture the callback's value.
  let result: T | undefined;
  await (env.withSecurityRulesDisabled as any)(async (ctx: any) => {
    result = await fn(ctx.firestore());
  });
  return result as T;
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#670 desactivar y reactivar un punto (callables)", () => {
  let operator: { app: FirebaseApp; uid: string };
  let outsider: { app: FirebaseApp; uid: string };

  async function seedPoint(pointId: string, name: string, extra: Record<string, unknown> = {}) {
    await seed(async (fs) => {
      await setDoc(doc(fs, `points/${pointId}`), {
        id: pointId, storeId: STORE, name, active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW, ...extra,
      });
    });
  }

  async function seedEntry(pointId: string, entryId: string, quantity: number, consumedQty = 0) {
    await seed(async (fs) => {
      await setDoc(doc(fs, `pointEntries/${entryId}`), {
        id: entryId, storeId: STORE, pointId, productId: "p1", productName: "Perfume",
        entryDate: "2026-12-01", quantity, consumedQty,
        markedPriceCents: 10000, unitCostCents: 5000, createdAt: NOW, updatedAt: NOW,
      });
    });
  }

  async function seedCorte(pointId: string, corteId: string, netCents: number, extra: Record<string, unknown> = {}) {
    await seed(async (fs) => {
      await setDoc(doc(fs, `pointOperations/${corteId}`), {
        id: corteId, storeId: STORE, pointId, kind: "corte", intentionId: corteId,
        effectiveDate: "2026-12-10", commissionRate: 0.2, lines: [], writeOffs: [],
        totals: cutTotals(netCents),
        status: netCents === 0 ? "sin_cobro" : "pendiente_de_cobro",
        amountReceivedCents: 0, creditReceivedCents: 0, remainingDueCents: netCents, creditAvailableCents: 0,
        confirmedAt: NOW, ...extra,
      });
    });
  }

  async function deactivate(app: FirebaseApp, pointId: string, storeId = STORE) {
    return call(app, "configurePoint", { action: "deactivate", storeId, pointId });
  }

  async function statusOf(app: FirebaseApp, pointId: string, storeId = STORE) {
    const res = await call(app, "configurePoint", { action: "status", storeId, pointId });
    return res.data as { active: boolean; blockers: Array<Record<string, any>> };
  }

  async function pointData(pointId: string) {
    return (await seed(async (fs) => await getDoc(doc(fs, `points/${pointId}`)))).data();
  }

  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      // rules-unit-testing does not honor FIRESTORE_EMULATOR_HOST on its own;
      // without an explicit host a parallel local session seeds a foreign 8080.
      firestore: {
        rules: readFileSync("firestore.rules", "utf8"),
        host: process.env.FIRESTORE_EMULATOR_HOST?.split(":")[0] ?? "127.0.0.1",
        port: Number(process.env.FIRESTORE_EMULATOR_HOST?.split(":")[1] ?? 8080),
      },
    });
    operator = await emulatedClientApp(`cfg-op-${Date.now()}`);
    outsider = await emulatedClientApp(`cfg-out-${Date.now()}`);
    await seed(async (fs) => {
      await setDoc(doc(fs, "users/cfg-owner"), { role: "member" });
      await setDoc(doc(fs, `adminStores/${STORE}`), { ownerUid: "cfg-owner", memberUids: ["cfg-owner", operator.uid] });
      await setDoc(doc(fs, "adminStores/cfg-foreign"), { ownerUid: outsider.uid, memberUids: [outsider.uid] });
      await setDoc(doc(fs, "products/cfg-p1"), { id: "cfg-p1", storeId: STORE, name: "Perfume", variants: [], quantityOnHand: 0 });
      await setDoc(doc(fs, "products/p1"), { id: "p1", storeId: STORE, name: "Perfume", variants: [], quantityOnHand: 5, cost: 50 });
    });
    holder.db = env.authenticatedContext("cfg-owner").firestore();
  });
  afterAll(async () => {
    await env?.cleanup();
  });

  it("un punto limpio se desactiva y conserva identidad, configuración e historial", async () => {
    const pointId = `${STORE}__limpio`;
    await seedPoint(pointId, "Punto limpio");
    await seedEntry(pointId, "cfg-pe-limpio", 3, 3); // fully consumed
    await seedCorte(pointId, "corte_cfg-limpio", 0); // nothing owed

    const before = await pointData(pointId);
    const res = await deactivate(operator.app, pointId);
    expect((res.data as Record<string, unknown>).deactivated).toBe(true);

    const after = await pointData(pointId);
    expect(after?.active).toBe(false);
    expect(after?.deactivatedAt).toEqual((res.data as Record<string, any>).deactivatedAt);
    // Identity and configuration untouched; history still there.
    expect(after?.name).toBe("Punto limpio");
    expect(after?.priceTierId).toBe(before?.priceTierId);
    expect(after?.commissionRate).toBe(before?.commissionRate);
    expect(after?.operationRevision).toBe(1);
    const corte = await seed(async (fs) => await getDoc(doc(fs, "pointOperations/corte_cfg-limpio")));
    expect(corte.exists()).toBe(true);
  });

  const blockerCases = [
    {
      kind: "merchandise",
      label: "mercancía disponible",
      point: `${STORE}__b-mercancia`,
      seedPoint: async () => {
        await seedPoint(`${STORE}__b-mercancia`, "Con mercancía");
        await seedEntry(`${STORE}__b-mercancia`, "cfg-pe-b1", 2, 1);
      },
      match: (b: Record<string, any>) => b.kind === "merchandise" && b.remainingUnits === 1,
    },
    {
      kind: "exhibitors",
      label: "exhibidor asignado",
      point: `${STORE}__b-exhibidor`,
      seedPoint: async () => {
        await seedPoint(`${STORE}__b-exhibidor`, "Con exhibidor");
        await seed(async (fs) => {
          await setDoc(doc(fs, "pointExhibitors/cfg-pex-1"), {
            id: "cfg-pex-1", storeId: STORE, pointId: `${STORE}__b-exhibidor`,
            name: "Vitrina chica", deliveredAt: "2026-12-01", lineIndex: 0,
          });
        });
      },
      match: (b: Record<string, any>) => b.kind === "exhibitors" && b.pieceId === "cfg-pex-1",
    },
    {
      kind: "receivable",
      label: "saldo por cobrar",
      point: `${STORE}__b-cobrar`,
      seedPoint: async () => {
        await seedPoint(`${STORE}__b-cobrar`, "Con cobro pendiente");
        await seedCorte(`${STORE}__b-cobrar`, "corte_cfg-b3", 5000);
      },
      match: (b: Record<string, any>) => b.kind === "receivable" && b.dueCents === 5000,
    },
    {
      kind: "credit",
      label: "saldo a favor",
      point: `${STORE}__b-favor`,
      seedPoint: async () => {
        await seedPoint(`${STORE}__b-favor`, "Con saldo a favor");
        await seedCorte(`${STORE}__b-favor`, "corte_cfg-b4", 5000);
        await seed(async (fs) => {
          await setDoc(doc(fs, "pointOperations/cobro_cfg-b4"), {
            id: "cobro_cfg-b4", storeId: STORE, pointId: `${STORE}__b-favor`, kind: "cobro",
            corteId: "corte_cfg-b4", amountCents: 8000, remainingDueCents: 0, method: "cash", date: "2026-12-11",
          });
        });
      },
      match: (b: Record<string, any>) => b.kind === "credit" && b.creditCents === 3000,
    },
    {
      kind: "pendingAdjustment",
      label: "ajuste de conciliación pendiente",
      point: `${STORE}__b-ajuste`,
      seedPoint: async () => {
        await seedPoint(`${STORE}__b-ajuste`, "Con ajuste pendiente");
        await seed(async (fs) => {
          await setDoc(doc(fs, "pointOperations/anul_cfg-b5"), {
            id: "anul_cfg-b5", storeId: STORE, pointId: `${STORE}__b-ajuste`, kind: "anulacion",
            financialAdjustment: {
              sourcePeriod: "2026-11", status: "pending",
              delta: { grossSaleCents: -1000, soldCostCents: 0, commissionCents: -200, writeOffCostCents: 0, complete: true },
              fromCorteId: "corte_cfg-b5",
            },
          });
        });
      },
      match: (b: Record<string, any>) => b.kind === "pendingAdjustment" && b.operationId === "anul_cfg-b5",
    },
  ] as const;

  for (const testCase of blockerCases) {
    it(`bloqueo «${testCase.label}»: el status lo nombra y la desactivación falla sin escribir`, async () => {
      await testCase.seedPoint();
      const status = await statusOf(operator.app, testCase.point);
      expect(status.blockers.filter(testCase.match)).toHaveLength(1);
      // Only this blocker: the other four are at zero.
      expect(status.blockers).toHaveLength(1);

      await expect(deactivate(operator.app, testCase.point)).rejects.toMatchObject({
        code: "functions/failed-precondition",
      });
      const point = await pointData(testCase.point);
      expect(point?.active).toBe(true);
      expect(point?.deactivatedAt).toBeUndefined();
    });
  }

  it("el mismo saldo bloquea también tras un corte real registrado por callable (orden corte→desactivar)", async () => {
    const pointId = `${STORE}__race-cut-first`;
    await seedPoint(pointId, "Corte primero");
    await seedEntry(pointId, "cfg-pe-race1", 4);
    await registerCut(operator.app, pointId, "cfg-race-1", 4); // full net pending

    const status = await statusOf(operator.app, pointId);
    expect(status.blockers.some((b) => b.kind === "receivable")).toBe(true);
    await expect(deactivate(operator.app, pointId)).rejects.toMatchObject({ code: "functions/failed-precondition" });
    expect((await pointData(pointId))?.active).toBe(true);
  });

  it("desactivado primero: surtido, corte y retiro se rechazan por callable y no escriben", async () => {
    const pointId = `${STORE}__race-off-first`;
    await seedPoint(pointId, "Desactivado primero");
    await seedCorte(pointId, "corte_cfg-race2", 0);
    await deactivate(operator.app, pointId);
    // Seeded after the fact ONLY so the refusals below have something to act
    // on; a really deactivated point holds nothing.
    await seedEntry(pointId, "cfg-pe-race2", 2);

    await expect(registerCut(operator.app, pointId, "cfg-race-2", 2))
      .rejects.toMatchObject({ code: "functions/failed-precondition" });
    await expect(
      call(operator.app, "withdrawFromPoint", {
        storeId: STORE, pointId, intentId: "cfg-w-1", physicalDate: "2026-12-12",
        lines: [{ productId: "p1", variantId: "", qty: 1 }],
        expectedAllocations: [{ entryId: "cfg-pe-race2", quantity: 1 }],
      }),
    ).rejects.toMatchObject({ code: "functions/failed-precondition" });
    await expect(
      call(operator.app, "stockPointFromWarehouse", {
        storeId: STORE, pointId, intentId: "cfg-s-1", physicalDate: "2026-12-12",
        lines: [{ productId: "p1", variantId: "", qty: 1, markedPriceCents: 10000, unitCostCents: 5000 }],
      }),
    ).rejects.toMatchObject({ code: "functions/failed-precondition" });

    // Nothing was written: the entry is intact and no new evidence exists.
    const entry = await seed(async (fs) => await getDoc(doc(fs, "pointEntries/cfg-pe-race2")));
    expect(entry.get("consumedQty")).toBe(0);
    const ops = await seed(async (fs) =>
      await (fs as any).collection("pointOperations").where("pointId", "==", pointId).get());
    expect(ops.size).toBe(1); // only the seeded zero cut

    // History stays readable for members.
    const read = await statusOf(operator.app, pointId);
    expect(read.active).toBe(false);
  });

  it("exhibidor entregado primero: la desactivación se bloquea con el bloque exacto (criterio 8, orden entrega→desactivar)", async () => {
    const pointId = `${STORE}__race-exh-first`;
    await seedPoint(pointId, "Exhibidor primero");
    const res = await call(operator.app, "deliverPointExhibitors", {
      storeId: STORE, pointId, intentId: "cfg-dex-1", physicalDate: "2026-12-12", opening: true,
      lines: [{ name: "Tabla", quantity: 2, unitCostCents: 10400 }],
    });
    expect((res.data as Record<string, unknown>).delivered).toBe(true);
    const status = await statusOf(operator.app, pointId);
    expect(status.blockers.some((b) => b.kind === "exhibitors")).toBe(true);
    await expect(deactivate(operator.app, pointId)).rejects.toMatchObject({ code: "functions/failed-precondition" });
    expect((await pointData(pointId))?.active).toBe(true);
  });

  it("desactivado primero: la entrega de exhibidores y la aplicación de ajuste pendiente (#601) se rechazan sin escribir", async () => {
    const pointId = `${STORE}__race-off-exh`;
    await seedPoint(pointId, "Desactivado exhibidores");
    await seedCorte(pointId, "corte_cfg-race3", 0);
    await deactivate(operator.app, pointId);
    // Seeded after deactivation so the refusal has a pending source to act
    // on; only the trusted callables may consume it, and they must refuse.
    await seed(async (fs) => {
      await setDoc(doc(fs, "pointOperations/corr_cfg-pending"), {
        id: "corr_cfg-pending", storeId: STORE, pointId, kind: "correccion",
        financialAdjustment: { status: "pending", sourcePeriod: "2026-11" },
        createdAt: NOW, updatedAt: NOW,
      });
    });

    await expect(call(operator.app, "deliverPointExhibitors", {
      storeId: STORE, pointId, intentId: "cfg-dex-2", physicalDate: "2026-12-12", opening: true,
      lines: [{ name: "Tabla", quantity: 1, unitCostCents: 10400 }],
    })).rejects.toMatchObject({ code: "functions/failed-precondition" });
    await expect(call(operator.app, "applyPendingPointCutAdjustment", {
      storeId: STORE, pointId, sourceOperationId: "corr_cfg-pending", intentId: "cfg-adj-1", date: "2026-12-12",
    })).rejects.toMatchObject({ code: "functions/failed-precondition" });

    // Nothing was written: no pieces, no financial adjustment evidence.
    const pieces = await seed(async (fs) =>
      await (fs as any).collection("pointExhibitors").where("pointId", "==", pointId).get());
    expect(pieces.size).toBe(0);
    const applied = await seed(async (fs) => await getDoc(doc(fs, "pointOperations/ajuste_financiero_cfg-adj-1")));
    expect(applied.exists()).toBe(false);
    const source = await seed(async (fs) => await getDoc(doc(fs, "pointOperations/corr_cfg-pending")));
    expect(source.get("financialAdjustment")).toMatchObject({ status: "pending" });
  });

  it("reactivar conserva historial; el nombre ocupado por otro punto activo falla", async () => {
    const a = `${STORE}__react-a`;
    const b = `${STORE}__react-b`;
    await seedPoint(a, "Vitrina doble");
    await seedPoint(b, "Vitrina doble", { active: false, deactivatedAt: NOW });
    await seedCorte(a, "corte_cfg-react", 0);

    // b's name is taken by the active a, and the refusal names the holder.
    await expect(call(operator.app, "savePointIdentity", { action: "reactivate", storeId: STORE, pointId: b }))
      .rejects.toMatchObject({ code: "functions/already-exists", message: expect.stringContaining("«Vitrina doble»") });
    expect((await pointData(b))?.active).toBe(false);

    // Deactivate a (clean) and now b can come back, keeping its history.
    await deactivate(operator.app, a);
    const res = await call(operator.app, "savePointIdentity", { action: "reactivate", storeId: STORE, pointId: b });
    const data = res.data as Record<string, any>;
    expect(data.active).toBe(true);
    expect(data.name).toBe("Vitrina doble");
    const corte = await seed(async (fs) => await getDoc(doc(fs, "pointOperations/corte_cfg-react")));
    expect(corte.exists()).toBe(true);
  });

  it("dos reactivaciones concurrentes por el mismo nombre: a lo más una queda activa", async () => {
    const first = `${STORE}__conc-1`;
    const second = `${STORE}__conc-2`;
    await seedPoint(first, "Pared norte", { active: false, deactivatedAt: NOW });
    await seedPoint(second, "PARED   norte", { active: false, deactivatedAt: NOW });

    const results = await Promise.allSettled([
      call(operator.app, "savePointIdentity", { action: "reactivate", storeId: STORE, pointId: first }),
      call(operator.app, "savePointIdentity", { action: "reactivate", storeId: STORE, pointId: second }),
    ]);
    const actives = (await Promise.all([pointData(first), pointData(second)]))
      .filter((p) => p?.active === true);
    expect(actives).toHaveLength(1);
    // The loser is refused with the name-taken reason, never silently.
    const rejected = results.filter((r) => r.status === "rejected");
    if (rejected.length === 1) {
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: "functions/already-exists" });
    }
  });

  it("sin membresía ni tienda correcta: permiso denegado y datos intactos", async () => {
    const pointId = `${STORE}__perm`;
    await seedPoint(pointId, "Punto privado");
    await seedCorte(pointId, "corte_cfg-perm", 0);

    await expect(statusOf(outsider.app, pointId)).rejects.toMatchObject({ code: "functions/permission-denied" });
    await expect(deactivate(outsider.app, pointId)).rejects.toMatchObject({ code: "functions/permission-denied" });
    // A member naming a store they belong to but a point of another store.
    await expect(statusOf(operator.app, pointId, "cfg-foreign")).rejects.toMatchObject({ code: "functions/not-found" });
    await expect(deactivate(operator.app, pointId, "cfg-foreign")).rejects.toMatchObject({ code: "functions/not-found" });
    expect((await pointData(pointId))?.active).toBe(true);
  });

  it("reglas: el cliente ya no puede desactivar (active) directamente; la configuración sigue editable", async () => {
    const pointId = `${STORE}__rules`;
    await seedPoint(pointId, "Punto reglas");
    const db = holder.db as import("firebase/firestore").Firestore;

    await expect(updateDoc(doc(db, "points", pointId), { active: false })).rejects.toThrow();
    await expect(updateDoc(doc(db, "points", pointId), { name: "Otro nombre" })).rejects.toThrow();
    await updateDoc(doc(db, "points", pointId), { priceTierId: "t_wholesale" });
    const saved = await getDoc(doc(db, "points", pointId));
    expect(saved.get("priceTierId")).toBe("t_wholesale");
    expect(saved.get("active")).toBe(true);
  });
});
