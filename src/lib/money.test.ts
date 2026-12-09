import { describe, it, expect } from "vitest";
import {
  formatMoney,
  moneyToCents,
  formatMoneyExact,
  formatMoneyPlain,
  publicPrice,
  profit,
  parseAmount,
  sanitizeDecimalInput,
  sanitizeIntegerInput,
  sanitizeMoneyInput,
  sanitizeSignedIntegerInput,
} from "./money";
import type { Product } from "../types";
import { orderAmountCents } from "./orderMoney";

describe("formatMoney", () => {
  it("formats MXN with thousands separators", () => {
    expect(formatMoney(1250)).toBe("$1,250");
    expect(formatMoney(0)).toBe("$0");
    expect(formatMoney(1000000)).toBe("$1,000,000");
  });
  it("rounds fractional pesos", () => {
    expect(formatMoney(12.6)).toBe("$13");
    expect(formatMoney(12.4)).toBe("$12");
  });
  it("distinguishes an unknown amount from a real zero", () => {
    expect(formatMoney(undefined)).toBe("No disponible");
    expect(formatMoney(NaN)).toBe("No disponible");
    expect(formatMoney(null)).toBe("No disponible");
    expect(formatMoney(0)).toBe("$0");
  });
});

describe("publicPrice", () => {
  it("uses single price for on-demand products", () => {
    const p = { price: 500 } as unknown as Product;
    expect(publicPrice(p)).toBe(500);
  });
  it("uses the store's default tier when provided", () => {
    const p = { prices: { t_retail: 900, t_wholesale: 700 } } as unknown as Product;
    expect(publicPrice(p, "t_wholesale")).toBe(700);
  });
  it("falls back to the legacy retail key, never to a private tier", () => {
    expect(publicPrice({ prices: { retail: 900, wholesale: 700, reseller: 600 } })).toBe(900);
    // Without a default tier, private tiers must NOT leak as "cheapest".
    expect(publicPrice({ prices: { t_wholesale: 700, t_reseller: 600 } })).toBeUndefined();
  });
  it("returns undefined when nothing set", () => {
    expect(publicPrice({})).toBeUndefined();
  });
});

describe("profit", () => {
  it("computes profit per quantity", () => {
    expect(profit(1000, 600, 2)).toBe(800);
  });
  it("is undefined when cost unknown", () => {
    expect(profit(1000, undefined)).toBeUndefined();
  });
});

describe("parseAmount", () => {
  it("parses plain numbers", () => {
    expect(parseAmount("100")).toBe(100);
  });
  it("returns undefined for empty", () => {
    expect(parseAmount("")).toBeUndefined();
    expect(parseAmount("   ")).toBeUndefined();
  });
  it("strips non-numeric noise", () => {
    expect(parseAmount("$1,200.50")).toBe(1200.5);
  });
  it("returns undefined for garbage", () => {
    expect(parseAmount("abc")).toBeUndefined();
  });
});

describe("numeric form input", () => {  it("keeps only digits for integer fields", () => {
    expect(sanitizeIntegerInput("1a-2.5")).toBe("125");
    expect(sanitizeIntegerInput("")).toBe("");
  });
  it("keeps one decimal point and supports an in-progress value", () => {
    expect(sanitizeDecimalInput("$1a.2.5")).toBe("1.25");
    expect(sanitizeDecimalInput(".5")).toBe("0.5");
    expect(sanitizeDecimalInput(".")).toBe("0.");
  });
  it("keeps money fields at two decimals — what you see is what registers (#168 F6)", () => {
    expect(sanitizeMoneyInput("150.555")).toBe("150.55");
    expect(sanitizeMoneyInput("$1a.2.5")).toBe("1.25");
    expect(sanitizeMoneyInput(".5")).toBe("0.5");
    expect(sanitizeMoneyInput(".")).toBe("0.");
    expect(sanitizeMoneyInput("0.009")).toBe("0.00");
    // Adjustments are signed ("-150 para devolver"): the leading minus survives.
    expect(sanitizeMoneyInput("-150.999")).toBe("-150.99");
    expect(sanitizeMoneyInput("-")).toBe("");
  });
});

describe("formatMoneyExact", () => {
  it("always shows MXN cents", () => {
    expect(formatMoneyExact(1234.5)).toBe("$1,234.50");
    expect(formatMoneyExact(0)).toBe("$0.00");
    expect(formatMoneyExact(10001.68)).toBe("$10,001.68");
    expect(formatMoneyExact(9.91)).toBe("$9.91");
  });
  it("distinguishes an unknown amount from a real zero", () => {
    expect(formatMoneyExact(undefined)).toBe("No disponible");
    expect(formatMoneyExact(null)).toBe("No disponible");
    expect(formatMoneyExact(NaN)).toBe("No disponible");
    expect(formatMoneyExact(0)).toBe("$0.00");
  });
});

describe("formatMoneyPlain", () => {
  it("does not format unknown amounts as a real zero", () => {
    expect(formatMoneyPlain(undefined)).toBe("No disponible");
    expect(formatMoneyPlain(null)).toBe("No disponible");
    expect(formatMoneyPlain(NaN)).toBe("No disponible");
    expect(formatMoneyPlain(0)).toBe("$0");
  });
});

describe("sanitizeSignedIntegerInput (#266)", () => {
  it("acepta enteros y el menos inicial; bloquea fracciones y signos intermedios", () => {
    expect(sanitizeSignedIntegerInput("2.5")).toBe("25");
    expect(sanitizeSignedIntegerInput("-3")).toBe("-3");
    expect(sanitizeSignedIntegerInput("12-3")).toBe("123");
    expect(sanitizeSignedIntegerInput("--5")).toBe("-5");
    expect(sanitizeSignedIntegerInput("abc")).toBe("");
    expect(sanitizeSignedIntegerInput("")).toBe("");
    expect(sanitizeSignedIntegerInput("-")).toBe("-");
  });
});

describe("formatMoney · negativos (#327 revisión)", () => {
  it("el signo va antes del símbolo: -$100, nunca $-100", () => {
    expect(formatMoney(-100)).toBe("-$100");
    expect(formatMoney(-1250)).toBe("-$1,250");
    expect(formatMoney(100)).toBe("$100");
  });
});


describe("moneyToCents — canonical decimal conversion", () => {
  it.each([
    [1.005, 1, 101],
    [10.005, 1, 1001],
    [0.1, 3, 30],
    [-1.005, 1, -101],
    [1e-7, 1, 0],
  ])("converts %s pesos × %s to literal cents %s", (amount, quantity, expected) => {
    expect(moneyToCents(amount, quantity)).toBe(expected);
  });

  it("matches orderAmountCents for every non-negative boundary case", () => {
    for (const [amount, quantity] of [[0, 1], [0.005, 1], [1.005, 1], [10.005, 7], [1e-7, 1000]] as const) {
      expect(moneyToCents(amount, quantity)).toBe(orderAmountCents(amount, quantity));
    }
  });

  it("rejects non-finite values, invalid quantities, and cents outside safe integer range", () => {
    expect(() => moneyToCents(Number.NaN)).toThrow();
    expect(() => moneyToCents(1, -1)).toThrow();
    expect(() => moneyToCents(1, 1.5)).toThrow();
    expect(() => moneyToCents(Number.MAX_SAFE_INTEGER)).toThrow();
  });
});
