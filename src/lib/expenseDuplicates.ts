// #655 — possible-duplicate suggestions for the brief capture. The issue
// contract: suggest by comercio/fecha/importe; NEVER discard or save
// automatically — the operator confirms, and two similar tickets can be
// legitimate. Derivation is pure from already-synced state; exact cents
// (moneyToCents on both sides, strict equality — a one-cent difference is a
// different economic event, never a tolerance).
import type { LooseExpense, Purchase } from "../types";
import { moneyToCents } from "./money";

/** ±3 days around the captured economic date — the SAME window the #654
 * statement matcher uses, so both surfaces reason about "same moment". */
const DAY_MS = 24 * 60 * 60 * 1000;
const MATCH_WINDOW_DAYS = 3;
/** Containment needs a meaningful word: a 3-char fragment would match noise. */
const CONTAIN_MIN_CHARS = 4;

export type DuplicateCandidate = {
  kind: "expense" | "purchase_ticket";
  id: string;
  /** Present when the candidate is a purchase ticket (dialog deep link). */
  purchaseId?: string;
  date: string;
  /** Exact cents of the candidate record — displayed, never rounded twice. */
  amountCents: number;
  /** What the operator recognizes: comercio + effective date. */
  label: string;
};

/** Accent/case/whitespace-insensitive comercio key. */
function normalizeComercio(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ");
}

function comercioMatches(a: string | undefined, b: string | undefined): boolean {
  const na = a ? normalizeComercio(a) : "";
  const nb = b ? normalizeComercio(b) : "";
  if (!na || !nb) return false;
  if (na === nb) return true;
  const [short, long] = na.length <= nb.length ? [na, nb] : [nb, na];
  return short.length >= CONTAIN_MIN_CHARS && long.includes(short);
}

function withinWindow(capturedDate: string, candidateDate: string): boolean {
  const a = Date.parse(`${capturedDate}T12:00:00`);
  const b = Date.parse(`${candidateDate}T12:00:00`);
  if (Number.isNaN(a) || Number.isNaN(b)) return false;
  return Math.abs(a - b) <= MATCH_WINDOW_DAYS * DAY_MS;
}

export function possibleDuplicates(input: {
  storeId: string;
  /** The captured comercio/concepto. Empty never matches: amount+date alone
   * are not evidence of duplication. */
  description?: string;
  date: string;
  amount: number;
  expenses: LooseExpense[];
  purchases: Purchase[];
  /** When editing an existing expense, it can never suggest itself. */
  excludeExpenseId?: string;
}): DuplicateCandidate[] {
  const capturedCents = moneyToCents(input.amount);
  const candidates: DuplicateCandidate[] = [];

  for (const expense of input.expenses) {
    if (expense.storeId !== input.storeId) continue;
    if (expense.id === input.excludeExpenseId) continue;
    if (expense.amount <= 0 || moneyToCents(expense.amount) !== capturedCents) continue;
    if (!comercioMatches(input.description, expense.description)) continue;
    if (!withinWindow(input.date, expense.date)) continue;
    candidates.push({
      kind: "expense",
      id: expense.id,
      date: expense.date,
      amountCents: capturedCents,
      label: `${expense.description ?? "Gasto suelto"} · ${expense.date}`,
    });
  }

  // #558: the TICKET is the classification unit — duplicates reason about
  // tickets, never the whole purchase (same convention as the pending queue).
  for (const purchase of input.purchases) {
    if (purchase.storeId !== input.storeId) continue;
    for (const ticket of purchase.tickets ?? []) {
      if (ticket.totalConfirmed <= 0 || moneyToCents(ticket.totalConfirmed) !== capturedCents) continue;
      const comercio = ticket.supplierName ?? purchase.name ?? undefined;
      if (!comercioMatches(input.description, comercio)) continue;
      if (!withinWindow(input.date, purchase.date)) continue;
      candidates.push({
        kind: "purchase_ticket",
        id: ticket.id,
        purchaseId: purchase.id,
        date: purchase.date,
        amountCents: capturedCents,
        label: `${comercio} · ${purchase.date}`,
      });
    }
  }

  return candidates;
}
