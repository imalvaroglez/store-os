// #599 — exact commission over integer cents, lockstep with
// commissionCentsOf in src/lib/pointOfSale.ts (rationale lives there).
export function commissionCentsOf(grossSaleCents, rate) {
  if (!Number.isSafeInteger(grossSaleCents) || grossSaleCents < 0) throw new RangeError("Invalid gross sale cents");
  let text;
  if (typeof rate === "number") {
    if (!Number.isFinite(rate) || rate < 0) text = null;
    else text = rate.toString();
  } else {
    const trimmed = rate.trim();
    text = /^\d+(?:\.\d+)?$/.test(trimmed) ? trimmed : null;
  }
  if (text === null) throw new RangeError("Invalid commission rate");
  const [coefficient, exponentText] = text.toLowerCase().split("e");
  const [whole, fraction = ""] = coefficient.split(".");
  const scale = fraction.length - Number(exponentText ?? 0);
  const scaled = BigInt(grossSaleCents) * BigInt(whole + fraction) * (scale <= 0 ? 10n ** BigInt(-scale) : 1n);
  const divisor = 10n ** BigInt(Math.max(scale, 0));
  const remainder = scaled % divisor;
  const cents = scaled / divisor + (remainder * 2n >= divisor ? 1n : 0n);
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("Commission exceeds safe precision");
  return Number(cents);
}
