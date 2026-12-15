// #654 — motor de propuestas de coincidencia estado↔registros existentes.
// Sólo PROPONE (nunca aplica ni clasifica automáticamente): la dueña
// confirma cada propuesta en el área temporal de conciliación. Reglas
// (issue #654): importe exacto en centavos, fecha efectiva dentro de ±3
// días, varios-a-uno sólo con suma exacta (sin tolerancia), ambigüedad =
// revisar, y una línea sin coincidencia queda «desconocido» — nunca se
// asume personal ni se crea ingreso/gasto por defecto.
import type { StatementLine } from "./statementImport";

/** An existing Store OS record eligible for matching. */
export type MatchCandidate = {
  id: string;
  kind: "cobro" | "compra" | "gasto" | "pago" | "reparto" | "reembolso" | "transferencia";
  /** Effective date of the record (ISO calendar date). */
  date: string;
  /** Magnitude in cents (always positive). */
  amountCents: number;
  /** Canonical reference when the record carries one; used to disambiguate
   * several exact-amount candidates (issue #654: coincidencias por
   * importe/fecha/referencia). An absent or non-matching reference never
   * forces a proposal on its own. */
  reference?: string;
};

export type MatchStatus = "propuesta" | "revisar" | "desconocido";

export type MatchProposal = {
  /** Fingerprint of the first line in this proposal. */
  lineFingerprint: string;
  lineFingerprints: string[];
  status: MatchStatus;
  matchedCandidateIds: string[];
  totalMatchedCents: number;
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** ±3 days around the candidate's effective date. */
function withinDays(lineDate: string, candidateDate: string): boolean {
  const a = Date.parse(`${lineDate}T12:00:00`);
  const b = Date.parse(`${candidateDate}T12:00:00`);
  return Math.abs(a - b) <= 3 * DAY_MS;
}

function daysKey(date: string): number {
  return Date.parse(`${date}T12:00:00`);
}

/**
 * Build match proposals for statement lines against existing records.
 * Exact magnitude only; no tolerance absorbs a difference. Each candidate
 * is consumed at most once (no double counting); ambiguous lines are
 * surfaced for review with every exact candidate listed.
 */
export function proposeMatches(lines: StatementLine[], candidates: MatchCandidate[]): MatchProposal[] {
  const available = new Set(candidates.map((c) => c.id));
  const byId = new Map(candidates.map((c) => [c.id, c]));
  const used = new Set<string>(); // line fingerprints already in a proposal
  const proposals: MatchProposal[] = [];

  const emit = (group: StatementLine[], status: MatchStatus, ids: string[]) => {
    group.forEach((l) => used.add(l.fingerprint));
    proposals.push({
      lineFingerprint: group[0].fingerprint,
      lineFingerprints: group.map((l) => l.fingerprint),
      status,
      matchedCandidateIds: ids,
      totalMatchedCents: group.reduce((sum, l) => sum + Math.abs(l.amountCents), 0),
    });
  };

  // 1) Exact single matches. Several exact candidates → revisar (not
  //    consumed), unless exactly one of them also matches the line's
  //    reference, which resolves the ambiguity without hiding the others.
  for (const line of lines) {
    if (used.has(line.fingerprint)) continue;
    const exact = candidates.filter(
      (c) => available.has(c.id) && c.amountCents === Math.abs(line.amountCents) && withinDays(line.date, c.date),
    );
    const byReference = line.reference
      ? exact.filter((c) => c.reference === line.reference)
      : [];
    const chosen = byReference.length === 1 ? byReference : exact;
    if (chosen.length === 1) {
      available.delete(chosen[0].id);
      emit([line], "propuesta", [chosen[0].id]);
    } else if (chosen.length > 1) {
      emit([line], "revisar", chosen.map((c) => c.id));
    }
  }

  // 2) Groups: remaining lines within ±3 days of a candidate summing EXACTLY
  //    to its magnitude (varios-a-uno). Approximate sums never propose.
  const remaining = () => lines.filter((l) => !used.has(l.fingerprint));
  for (const candidate of [...byId.values()]) {
    if (!available.has(candidate.id)) continue;
    const pool = remaining()
      .filter((l) => withinDays(l.date, candidate.date))
      .sort((a, b) => daysKey(a.date) - daysKey(b.date));
    // Smallest exhaustive search bounded to the pool window.
    for (let size = 2; size <= pool.length; size += 1) {
      const found = combinationSumming(pool, candidate.amountCents, size);
      if (found) {
        available.delete(candidate.id);
        emit(found, "propuesta", [candidate.id]);
        break;
      }
    }
  }

  // 3) Everything unmatched stays unknown — visible, never auto-classified.
  for (const line of remaining()) {
    emit([line], "desconocido", []);
  }
  return proposals;
}

/** First combination of exactly `size` lines whose magnitudes sum exactly to `target`. */
function combinationSumming(pool: StatementLine[], target: number, size: number): StatementLine[] | null {
  const result: StatementLine[] = [];
  const search = (start: number, remaining: number, left: number): boolean => {
    if (remaining === 0) return left === 0;
    for (let i = start; i <= pool.length - remaining; i += 1) {
      const amount = Math.abs(pool[i].amountCents);
      if (amount > left) continue;
      result.push(pool[i]);
      if (search(i + 1, remaining - 1, left - amount)) return true;
      result.pop();
    }
    return false;
  };
  return search(0, size, target) ? result : null;
}
