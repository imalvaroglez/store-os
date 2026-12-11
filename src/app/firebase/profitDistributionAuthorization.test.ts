import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildProfitDistributionDoc } from "../../lib/profitDistribution";

const mocks = vi.hoisted(() => ({
  db: { name: "test-db" },
  collection: vi.fn((_: unknown, name: string) => ({ name })),
  doc: vi.fn((_: unknown, name: string, id: string) => ({ name, id })),
  getDoc: vi.fn(),
  getDocs: vi.fn(),
  query: vi.fn((collection: unknown, ...constraints: unknown[]) => ({ collection, constraints })),
  setDoc: vi.fn(),
  where: vi.fn((...args: unknown[]) => args),
}));

vi.mock("./config", () => ({ getFirebase: () => ({ db: mocks.db }) }));
vi.mock("firebase/firestore", async (importOriginal) => ({
  ...await importOriginal<object>(),
  collection: mocks.collection,
  doc: mocks.doc,
  getDoc: mocks.getDoc,
  getDocs: mocks.getDocs,
  query: mocks.query,
  setDoc: mocks.setDoc,
  where: mocks.where,
}));

import { authorizeProfitDistribution, ProfitDistributionHistoryUnavailableError } from "./firestoreData";

const distribution = () => buildProfitDistributionDoc({
  storeId: "s1",
  period: "2026-11",
  closeId: "s1__2026-11__v1",
  authorizedAmountCents: 10000,
  split: { ferCents: 5000, oliviaCents: 3000, investorCents: 2000 },
  uid: "owner",
  now: "2026-12-08T12:00:00.000Z",
  intentId: "intent-1",
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getDoc.mockResolvedValue({ exists: () => false });
  mocks.getDocs.mockResolvedValue({ docs: [] });
  mocks.setDoc.mockResolvedValue(undefined);
});

describe("authorizeProfitDistribution", () => {
  it("does not persist a new authorization when the period history cannot be read", async () => {
    mocks.getDocs.mockRejectedValue(new Error("offline"));

    await expect(authorizeProfitDistribution(distribution())).rejects.toBeInstanceOf(ProfitDistributionHistoryUnavailableError);

    expect(mocks.getDocs).toHaveBeenCalledTimes(1);
    expect(mocks.setDoc).not.toHaveBeenCalled();
  });

  it("checks the history before persisting a new authorization", async () => {
    await authorizeProfitDistribution(distribution());

    expect(mocks.getDocs).toHaveBeenCalledTimes(1);
    expect(mocks.setDoc).toHaveBeenCalledTimes(1);
    expect(mocks.getDocs.mock.invocationCallOrder[0]).toBeLessThan(mocks.setDoc.mock.invocationCallOrder[0]);
  });

  it("keeps an existing intent idempotent without requiring a second history read", async () => {
    mocks.getDoc.mockResolvedValue({ exists: () => true });

    await expect(authorizeProfitDistribution(distribution())).resolves.toEqual({ id: distribution().id });

    expect(mocks.getDocs).not.toHaveBeenCalled();
    expect(mocks.setDoc).not.toHaveBeenCalled();
  });
});
