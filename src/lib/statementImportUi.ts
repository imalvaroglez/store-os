// #654 — pure model glue between the statement-import library and the close
// screen's import dialog. UI stays presentational: every money verdict here
// comes from `statementImport`/`statementImportStore`, never recomputed with
// a different rule. A failed read stays a named-error draft (unknown ≠ 0);
// only a clean parse can confirm.
import type { ParseFailure, ParseSuccess, StatementScope } from "./statementImport";
import { parseStatementCsv } from "./statementImport";
import {
  buildDraftImport,
  canConfirmImport,
  type StatementImportDoc,
} from "./statementImportStore";
import { formatMoneyExact } from "./money";

/** A parsed-and-built draft ready for the preview UI. */
export type StatementImportDraftState =
  | { kind: "borrador"; draft: StatementImportDoc; canConfirm: boolean }
  | { kind: "no-leido"; parseErrors: string[] };

/** Parse + build in one step so the dialog only ever holds one truth. */
export function statementImportDraftFromText(input: {
  storeId: string;
  uid: string;
  now: string;
  fileName: string;
  csvText: string;
  scope: StatementScope;
}): StatementImportDraftState {
  const parse: ParseSuccess | ParseFailure = parseStatementCsv(input.csvText, input.scope);
  if (!parse.ok) {
    return { kind: "no-leido", parseErrors: parse.errors };
  }
  const draft = buildDraftImport({ ...input, parse });
  return { kind: "borrador", draft, canConfirm: canConfirmImport(draft) };
}

/** Exact, formatted preview fields for the operator (AC1-style coverage). */
export function statementImportPreviewView(
  doc: StatementImportDoc,
  balances: { openingCents: number; closingCents: number } | undefined,
): {
  confirmed: boolean;
  chargesText: string;
  depositsText: string;
  netText: string;
  coverage: "completa" | "incompleta" | "sin-cotejar";
  differenceText?: string;
} {
  const view = {
    confirmed: doc.status === "confirmada",
    chargesText: formatMoneyExact(doc.totals.chargesCents / 100),
    depositsText: formatMoneyExact(doc.totals.depositsCents / 100),
    netText: formatMoneyExact(doc.totals.netCents / 100),
    coverage: "sin-cotejar" as const,
    differenceText: undefined as string | undefined,
  };
  if (!balances) return view;
  // Exact control math, mirror of statementPreview: opening + net − closing.
  const differenceCents = balances.openingCents + doc.totals.netCents - balances.closingCents;
  return {
    ...view,
    coverage: differenceCents === 0 ? "completa" : "incompleta",
    differenceText: formatMoneyExact(differenceCents / 100),
  };
}
