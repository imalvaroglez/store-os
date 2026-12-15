import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc } from "firebase/firestore";
import { readFileSync } from "node:fs";
import type { AppUser } from "./auth";

const holder = vi.hoisted(() => ({ db: null as any, uid: undefined as string | undefined }));
vi.mock("./config", () => ({
  getFirebase: () => ({ db: holder.db, auth: { currentUser: holder.uid ? { uid: holder.uid } : null } }),
}));
import { saveEntity } from "./firestoreData";

let env: RulesTestEnvironment;

// #653 BLQ-1 (devolución Testing 13-dic): clearing a distribution holder must
// DELETE the nested key from stores AND adminStores — merge alone keeps it and
// the revoked holder stays authorized in the server. Runs in the emulator job.
describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("distributionHolders clearing deletes the key (#653 BLQ-1)", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
  });
  afterAll(async () => {
    await env.cleanup();
  });

  const owner = { uid: "h-owner", email: "owner@test.local" } as unknown as AppUser;

  const seedStore = async (storeId: string, holders: Record<string, string>) => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      holder.db = db;
      holder.uid = "h-admin";
      await setDoc(doc(db, `stores/${storeId}`), { name: "Tienda", slug: storeId, distributionHolders: { ...holders } });
      await setDoc(doc(db, `adminStores/${storeId}`), { storeId, name: "Tienda", slug: storeId, distributionHolders: { ...holders } });
    });
  };

  const readHolders = async (storeId: string, collection: "stores" | "adminStores") => {
    holder.db = env.unauthenticatedContext().firestore() as any;
    // Read through the security-rules-disabled context instead.
    let out: Record<string, unknown> | undefined;
    await env.withSecurityRulesDisabled(async (ctx) => {
      const data = (await getDoc(doc(ctx.firestore(), `${collection}/${storeId}`))).data();
      out = data?.distributionHolders as Record<string, unknown> | undefined;
    });
    return out;
  };

  it("limpiar un titular borra la subclave en stores y adminStores (sin resurrección)", async () => {
    const storeId = "h653-two";
    await seedStore(storeId, { ferCents: "u-fer", oliviaCents: "u-olivia" });
    await env.withSecurityRulesDisabled(async (ctx) => {
      holder.db = ctx.firestore();
      holder.uid = "h-owner";
      await saveEntity(owner, "stores", { id: storeId, distributionHolders: { ferCents: "u-fer" } });
    });

    expect(await readHolders(storeId, "stores")).toEqual({ ferCents: "u-fer" });
    expect(await readHolders(storeId, "adminStores")).toEqual({ ferCents: "u-fer" });
  });

  it("limpiar el único titular (mapa vacío) no deja titular sobreviviente", async () => {
    const storeId = "h653-single";
    await seedStore(storeId, { investorCents: "u-inv" });
    await env.withSecurityRulesDisabled(async (ctx) => {
      holder.db = ctx.firestore();
      holder.uid = "h-owner";
      await saveEntity(owner, "stores", { id: storeId, distributionHolders: {} });
    });

    expect(await readHolders(storeId, "stores")).toEqual({});
    expect(await readHolders(storeId, "adminStores")).toEqual({});
  });
});
