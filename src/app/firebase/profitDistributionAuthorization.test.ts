import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildProfitDistributionDoc } from "../../lib/profitDistribution";

const mocks = vi.hoisted(() => ({ authorizeProfitDistributionTrusted: vi.fn() }));
vi.mock("./profitDistributionFunctions", () => ({ authorizeProfitDistributionTrusted: mocks.authorizeProfitDistributionTrusted }));

import { authorizeProfitDistribution } from "./firestoreData";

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

describe("authorizeProfitDistribution", () => {
  beforeEach(() => {
    mocks.authorizeProfitDistributionTrusted.mockReset().mockResolvedValue({ id: "s1__2026-11__intent-1" });
  });

  it("delegates authorization to the trusted server callable with only financial intent fields", async () => {
    const doc = distribution();
    await expect(authorizeProfitDistribution(doc)).resolves.toEqual({ id: doc.id });
    expect(mocks.authorizeProfitDistributionTrusted).toHaveBeenCalledWith({
      storeId: doc.storeId,
      period: doc.period,
      closeId: doc.closeId,
      intentId: doc.intentId,
      authorizedAmountCents: doc.authorizedAmountCents,
      split: doc.split,
    });
    expect(mocks.authorizeProfitDistributionTrusted.mock.calls[0][0]).not.toHaveProperty("createdBy");
    expect(mocks.authorizeProfitDistributionTrusted.mock.calls[0][0]).not.toHaveProperty("createdAt");
  });
});
