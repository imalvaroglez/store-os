// Money helpers. All amounts flow through here so formatting stays in one place.
// Currency is Mexican Peso (MXN).

/** Format a number as MXN currency, e.g. 1250 -> "$1,250". */
export function formatMoney(amount: number | undefined | null): string {
  if (amount == null || !Number.isFinite(amount)) return "No disponible";
  const rounded = Math.round(amount);
  // Signed corrections (#327 review): keep the sign BEFORE the currency so a
  // negative cobrado reads "-$100", never the confusing "$-100".
  const sign = rounded < 0 ? "-" : "";
  return sign + "$" + Math.abs(rounded).toLocaleString("es-MX");
}

/** Exact MXN format with cents — purchase review totals must not round. */
const exactMXN = new Intl.NumberFormat("es-MX", {
  style: "currency",
  currency: "MXN",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
export function formatMoneyExact(amount: number | undefined | null): string {
  if (amount == null || !Number.isFinite(amount)) return "No disponible";
  return exactMXN.format(amount);
}

/** #306 — ticket/share format: whole pesos without the ".00" noise, real
 * cents kept ("$770", "$770.50"). Exact amounts underneath never round. */
export function formatMoneyPlain(amount: number | undefined | null): string {
  if (amount == null || !Number.isFinite(amount)) return "No disponible";
  return Number.isInteger(amount) ? formatMoney(amount) : exactMXN.format(amount);
}

/** Price a product shows to the public: single price (on-demand) or the store's default tier. */
export function publicPrice(
  p: { price?: number; prices?: Record<string, number> },
  defaultTierId?: string
): number | undefined {
  if (typeof p.price === "number") return p.price;
  if (!p.prices) return undefined;
  if (defaultTierId && typeof p.prices[defaultTierId] === "number") return p.prices[defaultTierId];
  // Legacy retail fallback only. Never fall back to "cheapest" — that could
  // leak a private (wholesale) tier price into the public catalog.
  if (typeof p.prices.retail === "number") return p.prices.retail;
  return undefined;
}

/** Profit = (price - cost) * quantity. Undefined when cost unknown. */
export function profit(
  price: number,
  cost: number | undefined,
  quantity = 1
): number | undefined {
  if (cost == null) return undefined;
  return (price - cost) * quantity;
}

/** Coerce a form string into a number, or undefined when empty/invalid. */
export function parseAmount(input: string | number | undefined): number | undefined {
  if (input == null) return undefined;
  if (typeof input === "number") return Number.isFinite(input) ? input : undefined;
  const trimmed = input.trim();
  if (trimmed === "") return undefined;
  const stripped = trimmed.replace(/[^0-9.\-]/g, "");
  if (stripped === "" || stripped === "-" || stripped === ".") return undefined;
  const n = Number(stripped);
  return Number.isFinite(n) ? n : undefined;
}

/** Keep a form value as a positive whole-number string while it is edited. */
export function sanitizeIntegerInput(input: string): string {
  return input.replace(/\D/g, "");
}

/** Integer input with an optional LEADING minus ("Faltan N" stock counts).
 * Digits and one leading sign only — fractional stock can never be typed. */
export function sanitizeSignedIntegerInput(input: string): string {
  const digits = input.replace(/[^0-9-]/g, "");
  return digits.startsWith("-") ? "-" + digits.slice(1).replace(/-/g, "") : digits.replace(/-/g, "");
}

/** Keep one decimal separator and allow a trailing dot while a value is edited. */
export function sanitizeDecimalInput(input: string): string {
  const cleaned = input.replace(/[^\d.]/g, "");
  const dot = cleaned.indexOf(".");
  if (dot < 0) return cleaned;
  return `${cleaned.slice(0, dot) || "0"}.${cleaned.slice(dot + 1).replace(/\./g, "")}`;
}

/**
 * Keep a MONEY form value at one dot and at most two decimals (cents), with an
 * optional leading minus (adjustments are signed). What the operator sees is
 * exactly what the record registers — no third decimal silently rounded a cent
 * at registration time (#168 F6).
 */
export function sanitizeMoneyInput(input: string): string {
  const negative = input.trim().startsWith("-");
  const cleaned = sanitizeDecimalInput(input);
  const dot = cleaned.indexOf(".");
  const capped = dot < 0 ? cleaned : `${cleaned.slice(0, dot) || "0"}.${cleaned.slice(dot + 1, dot + 3)}`;
  return negative && capped !== "" ? `-${capped}` : capped;
}
