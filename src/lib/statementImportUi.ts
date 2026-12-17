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

// #654 — proposals view glue: the draft's lines against existing records.
// Pure derivation over `proposeMatches`; nothing here applies, classifies or
// creates money — every proposal stays a review-only suggestion.
import type { MatchCandidate, MatchProposal } from "./statementMatching";
import { proposeMatches } from "./statementMatching";

export type StatementProposalView = {
  lineFingerprints: string[];
  status: MatchProposal["status"];
  /** Operator-facing labels of the proposed candidates. */
  candidateLabels: string[];
  totalCents: number;
  totalText: string;
};

/** Operator-facing text of a line's explicit classification. Undefined =
 * «desconocido»: the label only exists when the owner marked it (issue #654). */
export function statementClassificationText(
  doc: StatementImportDoc,
  lineFingerprint: string,
): "Personal" | "Negocio" | undefined {
  const label = doc.classifications?.[lineFingerprint]?.label;
  if (label === "personal") return "Personal";
  if (label === "negocio") return "Negocio";
  return undefined;
}

/**
 * Review view for a draft: one entry per proposal group, exact amounts, and
 * every line accounted for exactly once (unknowns stay visible, never
 * classified). Candidates outside ±3 days or with different exact amounts
 * simply never appear.
 */
export function statementImportProposalsView(
  doc: StatementImportDoc,
  candidates: MatchCandidate[],
): { proposals: StatementProposalView[] } {
  const proposals = proposeMatches(doc.lines, candidates);
  return {
    proposals: proposals.map((proposal) => ({
      lineFingerprints: proposal.lineFingerprints,
      status: proposal.status,
      candidateLabels: proposal.matchedCandidateIds,
      totalCents: proposal.totalMatchedCents,
      totalText: formatMoneyExact(proposal.totalMatchedCents / 100),
    })),
  };
}
