// #654 — importación asistida de estados de cuenta: área temporal por tienda.
// Firestore model and transitions for the statement import working area
// (`statementImports`). The issue's contract:
// - Temporary material: a draft import is private commercial evidence for its
//   store only; the owner may discard it, but a CONFIRMED import is money
//   evidence and stays (corrections are new linked documents, never edits).
// - The parsed lines are immutable evidence: confirmation only stamps
//   who/when — no amount, date or line can be rewritten afterwards.
// - Unreadable files still produce a draft (named errors, unknown ≠ 0);
//   they just can never be confirmed.
import type { ParseFailure, ParseSuccess, StatementLine, StatementScope } from "./statementImport";
import { statementFingerprint } from "./statementImport";

export type StatementImportStatus = "borrador" | "confirmada";

export type StatementImportTotals = {
  chargesCents: number;
  depositsCents: number;
  netCents: number;
};

/** A `statementImports` document. Lines and totals are immutable evidence. */
/** Explicit operator classification of a statement line. Only "negocio" /
 * "personal" are valid labels: a line with no classification and no match
 * stays "desconocido" — the system never assumes one (issue #654). */
export type LineClassificationLabel = "negocio" | "personal";

export type LineClassification = {
  label: LineClassificationLabel;
  by: string;
  at: string;
};

export type StatementImportDoc = {
  id: string;
  storeId: string;
  status: StatementImportStatus;
  accountId: string;
  period: string;
  fileName: string;
  fileFingerprint: string;
  /** Every parsed line, in file order; empty when the read failed. */
  lines: StatementLine[];
  /** Named errors when the file could not be fully read. */
  parseErrors: string[];
  /** Explicit operator classifications by line fingerprint. Absent = the
   * line stays «desconocido»; lines themselves are immutable evidence. */
  classifications?: Record<string, LineClassification>;
  totals: StatementImportTotals;
  createdBy: string;
  createdAt: string;
  confirmedBy?: string;
  confirmedAt?: string;
};

export type BuildDraftInput = {
  storeId: string;
  uid: string;
  now: string;
  fileName: string;
  csvText: string;
  scope: StatementScope;
  parse: ParseSuccess | ParseFailure;
};

/** Deterministic doc id: the same file content re-imported lands on the same
 * document, so dedupe is structural (no duplicate evidence from retries). */
export function statementImportId(storeId: string, fileFingerprint: string): string {
  return `${storeId}__${fileFingerprint}`;
}

function totalsOf(lines: StatementLine[]): StatementImportTotals {
  const chargesCents = lines.reduce((sum, line) => (line.amountCents < 0 ? sum - line.amountCents : sum), 0);
  const depositsCents = lines.reduce((sum, line) => (line.amountCents > 0 ? sum + line.amountCents : sum), 0);
  return { chargesCents, depositsCents, netCents: depositsCents - chargesCents };
}

export function buildDraftImport(input: BuildDraftInput): StatementImportDoc {
  const fileFingerprint = statementFingerprint(input.csvText, input.scope);
  const lines = input.parse.ok ? input.parse.lines : [];
  const parseErrors = input.parse.ok ? [] : input.parse.errors;
  return {
    id: statementImportId(input.storeId, fileFingerprint),
    storeId: input.storeId,
    status: "borrador",
    accountId: input.scope.accountId,
    period: input.scope.period,
    fileName: input.fileName,
    fileFingerprint,
    lines,
    parseErrors,
    totals: totalsOf(lines),
    createdBy: input.uid,
    createdAt: input.now,
  };
}

/** A draft with unreadable rows can never be confirmed — it stays visible
 * with its named errors until fixed at the source or discarded. */
export function canConfirmImport(doc: StatementImportDoc): boolean {
  return doc.status === "borrador" && doc.parseErrors.length === 0 && doc.lines.length > 0;
}

/** Confirmation only stamps who/when; every money field is carried over
 * unchanged so the confirmed document is the exact draft evidence. */
export function confirmImport(doc: StatementImportDoc, uid: string, now: string): StatementImportDoc {
  if (!canConfirmImport(doc)) {
    throw new Error("sólo un borrador sin errores de lectura puede confirmarse");
  }
  return { ...doc, status: "confirmada", confirmedBy: uid, confirmedAt: now };
}

/** Retention rule: drafts are temporary working material the owner may
 * discard; confirmed imports are money evidence and are never deleted. */
export function canDeleteImport(doc: StatementImportDoc): boolean {
  return doc.status === "borrador";
}

/** Explicitly classify one line of a DRAFT (the operator marks a genuine
 * personal/business movement). Throws on confirmed imports, unknown lines
 * and invalid labels — a classification can never be invented silently. */
export function classifyImportLine(
  doc: StatementImportDoc,
  lineFingerprint: string,
  label: LineClassificationLabel,
  by: string,
  at: string,
): StatementImportDoc {
  if (doc.status !== "borrador") {
    throw new Error("sólo se clasifica material en borrador");
  }
  if (label !== "negocio" && label !== "personal") {
    throw new Error(`etiqueta de clasificación inválida: ${label}`);
  }
  if (!doc.lines.some((l) => l.fingerprint === lineFingerprint)) {
    throw new Error("la línea no pertenece a esta importación");
  }
  return {
    ...doc,
    classifications: { ...doc.classifications, [lineFingerprint]: { label, by, at } },
  };
}
