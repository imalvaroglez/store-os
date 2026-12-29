import { monthLabelOf } from "./dates";

// #980: the Gastos period scope. Same derivation the close uses — for a
// date-only string (the only shape a loose expense carries) cdmxMonthKey
// (monthlyClose.ts) IS the YYYY-MM prefix, so one local rule keeps the two
// worlds identical without importing the close engine.
export function expenseMonthKeyOf(date: string | undefined): string | null {
  // Calendar validity (month 01-12, real day via UTC round-trip) mirrors the
  // close engine's isDateOnlyString: an impossible date like 2026-13-01 or
  // 2026-02-31 is unreadable, never an "undefined 2026" group nor a phantom
  // February bucket the engine would exclude.
  const match = typeof date === "string" ? /^(\d{4})-(0[1-9]|1[0-2])(?:-(\d{2}))?$/.exec(date) : null;
  if (!match) return null;
  if (match[3] === undefined) return date!.slice(0, 7);
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day
    ? date!.slice(0, 7)
    : null;
}

export type ExpenseMonthValue = string; // "todos" | "unknown" | "YYYY-MM"

export function expenseInMonth(expense: { date?: string }, month: ExpenseMonthValue): boolean {
  if (month === "todos") return true;
  const key = expenseMonthKeyOf(expense.date);
  return month === "unknown" ? key === null : key === month;
}

export type ExpenseMonthOption = { value: ExpenseMonthValue; label: string };

/** Periods present + the current month + «Todos» + «Sin fecha válida» when it
 * applies. Recent months first; the working view never hides the rest of the
 * history or the malformed-date records behind it. */
export function expenseMonthOptions(expenses: Array<{ date?: string }>, todayCdmx: string): ExpenseMonthOption[] {
  const months = new Set<string>();
  let unknown = false;
  for (const expense of expenses) {
    const key = expenseMonthKeyOf(expense.date);
    if (key) months.add(key);
    else unknown = true;
  }
  const current = expenseMonthKeyOf(todayCdmx);
  if (current) months.add(current);
  const options: ExpenseMonthOption[] = [{ value: "todos", label: "Todos los registros" }];
  for (const month of [...months].sort((a, b) => (a < b ? 1 : -1))) {
    options.push({ value: month, label: monthLabelOf(month) });
  }
  if (unknown) options.push({ value: "unknown", label: "Sin fecha válida" });
  return options;
}
