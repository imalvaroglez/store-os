// #655 — the recoverable capture draft for loose expenses (issue AC:
// "borrador y navegación recuperables"). localStorage is the AGENTS.md-
// approved authenticated-user draft slot; the payload is RAW capture strings
// (never computed money) and store-scoped so another store's half-captured
// outlay can never leak in. Edits of an existing expense are NOT drafts:
// that record is already evidence with its own persistence.
import type { LooseExpenseCategory } from "../types";

export type ExpenseDraft = {
  amountText: string;
  date: string;
  description: string;
  category: LooseExpenseCategory;
  quantityText: string;
  simplified: boolean;
  paymentMethod: string;
};

const keyFor = (storeId: string) => `store-os:draft:expense:${storeId}`;
const CATEGORIES: LooseExpenseCategory[] = ["operation", "supplies"];

function isDraft(value: unknown): value is ExpenseDraft {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.amountText === "string"
    && typeof candidate.date === "string"
    && typeof candidate.description === "string"
    && CATEGORIES.includes(candidate.category as LooseExpenseCategory)
    && typeof candidate.quantityText === "string"
    && typeof candidate.simplified === "boolean"
    && typeof candidate.paymentMethod === "string";
}

export function saveExpenseDraft(storeId: string, draft: ExpenseDraft): void {
  try {
    localStorage.setItem(keyFor(storeId), JSON.stringify(draft));
  } catch {
    // Storage unavailable (private mode/quota): capture continues without a
    // recoverable draft — never a save blocker.
  }
}

export function loadExpenseDraft(storeId: string): ExpenseDraft | null {
  try {
    const raw = localStorage.getItem(keyFor(storeId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isDraft(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function clearExpenseDraft(storeId: string): void {
  try {
    localStorage.removeItem(keyFor(storeId));
  } catch {
    // Nothing to recover anyway; clearing is best-effort.
  }
}

/** True when the operator actually typed capture content (an untouched form
 * with just the defaults is not a draft worth restoring or announcing). */
export function expenseDraftHasContent(draft: ExpenseDraft): boolean {
  return draft.amountText.trim() !== "" || draft.description.trim() !== "";
}
