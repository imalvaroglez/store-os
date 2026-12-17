// #654 — importación asistida de estados de cuenta: primer incremento.
// Parser CSV puro (documento sintético aportado por la dueña), huella
// estable para dedupe y vista previa de cobertura. Contrato (issue #654):
// - Importación OPCIONAL: nunca sustituye la conciliación manual de
//   #631/#632 ni obliga a depender del banco.
// - Un archivo no soportado o con filas ilegibles queda SIN CONFIRMAR con
//   sus errores visibles; nada incompleto se presenta como final ni se
//   convierte en cero (AGENTS.md: unknown is never zero).
// - Centavos enteros exactos con importe firmado (+ abono / - cargo); los
//   totales de control cuadran al centavo o la diferencia es visible.
// - Dedupe por huella de archivo (misma carga no duplica) y huella de
//   línea (cargos idénticos genuinos se marcan para revisar, jamás se
//   descartan por heurística). Sin OCR/IA externos ni credenciales.
import { isValidCalendarDate } from "./dates";
import { moneyToCents } from "./money";

/** A parsed statement line. Amounts are signed cents: + abono, - cargo. */
export type StatementLine = {
  /** Effective date of the economic event (ISO calendar date). */
  date: string;
  amountCents: number;
  description: string;
  /** Bank reference when present; empty string when the row has none. */
  reference: string;
  /** Stable dedupe fingerprint (account, period, date, amount, reference). */
  fingerprint: string;
};

export type ParseSuccess = {
  ok: true;
  lines: StatementLine[];
};

export type ParseFailure = {
  ok: false;
  /** Every unreadable row, named — an incomplete read is never silent. */
  errors: string[];
};

export type StatementScope = {
  accountId: string;
  /** Period as YYYY-MM; lines must fall inside it. */
  period: string;
};

export type StatementPreview = {
  chargesCents: number;
  depositsCents: number;
  netCents: number;
  coverage: "completa" | "incompleta" | "sin-cotejar";
  /** opening + net − closing, exact. Present only when both balances exist. */
  differenceCents?: number;
};

const HEADER = ["fecha", "descripcion", "referencia", "monto"];

/** QA size gate (issue #654): monthly CSV statements are tiny; anything
 * larger is rejected unread with a named error rather than parsed. */
export const MAX_STATEMENT_CSV_CHARS = 2_000_000;

const PERIOD_RE = /^\d{4}-\d{2}$/;

// Stable, dependency-free 64-bit-ish string hash (FNV-1a twice with
// different offsets). Dedupe needs stability, not cryptography.
function stableHash(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    h1 = (h1 ^ c) * 0x01000193 >>> 0;
    h2 = (h2 + c * (i + 7)) * 0x85ebca6b >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

export function lineFingerprint(input: {
  accountId: string;
  period: string;
  date: string;
  amountCents: number;
  reference: string;
}): string {
  return stableHash([input.accountId, input.period, input.date, String(input.amountCents), input.reference].join("|"));
}

export function statementFingerprint(csvText: string, scope: StatementScope): string {
  return stableHash([scope.accountId, scope.period, csvText.trim()].join("|"));
}

/**
 * Parse a synthetic bank/card CSV statement. Rows with an invalid date,
 * malformed amount or a date outside the declared period fail the whole
 * read with named errors — the statement stays unconfirmed, never partial.
 */
export function parseStatementCsv(csvText: string, scope: StatementScope): ParseSuccess | ParseFailure {
  if (!PERIOD_RE.test(scope.period)) {
    return { ok: false, errors: ["periodo inválido: se requiere YYYY-MM"] };
  }
  if (csvText.length > MAX_STATEMENT_CSV_CHARS) {
    return { ok: false, errors: [`archivo excede el tamaño límite (${MAX_STATEMENT_CSV_CHARS} caracteres)`] };
  }
  const rows = csvText.split(/\r?\n/).filter((row) => row.trim().length > 0);
  if (rows.length === 0) {
    return { ok: false, errors: ["archivo vacío"] };
  }
  const header = rows[0].split(",").map((cell) => cell.trim().toLowerCase());
  if (HEADER.some((column) => !header.includes(column))) {
    return { ok: false, errors: [`encabezado no reconocido: se requiere ${HEADER.join(",")}`] };
  }
  const column = (name: string) => header.indexOf(name);
  const errors: string[] = [];
  const lines: StatementLine[] = [];
  rows.slice(1).forEach((row, index) => {
    const cells = row.split(",").map((cell) => cell.trim());
    const where = `fila ${index + 2}`;
    const date = cells[column("fecha")] ?? "";
    if (!isValidCalendarDate(date) || !date.startsWith(scope.period)) {
      errors.push(`${where}: fecha inválida o fuera del periodo ${scope.period} («${date}»)`);
      return;
    }
    const amountText = cells[column("monto")] ?? "";
    if (!/^-?\d+(\.\d{1,2})?$/.test(amountText)) {
      errors.push(`${where}: monto malformado («${amountText}»)`);
      return;
    }
    const amountCents = moneyToCents(Number(amountText));
    const reference = cells[column("referencia")] ?? "";
    lines.push({
      date,
      amountCents,
      description: cells[column("descripcion")] ?? "",
      reference,
      fingerprint: lineFingerprint({ accountId: scope.accountId, period: scope.period, date, amountCents, reference }),
    });
  });
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, lines };
}

/**
 * Control totals over parsed lines. When the owner declares opening and
 * closing balances the coverage verdict is exact: any difference stays
 * visible as `differenceCents` — nothing is adjusted toward the expected
 * figure. Without balances the statement is merely unread as final
 * ("sin-cotejar"), never presented as zero-difference.
 */
export function statementPreview(
  lines: StatementLine[],
  balances?: { openingCents: number; closingCents: number },
): StatementPreview {
  const chargesCents = lines.reduce((sum, line) => (line.amountCents < 0 ? sum - line.amountCents : sum), 0);
  const depositsCents = lines.reduce((sum, line) => (line.amountCents > 0 ? sum + line.amountCents : sum), 0);
  const netCents = depositsCents - chargesCents;
  if (!balances) {
    return { chargesCents, depositsCents, netCents, coverage: "sin-cotejar" };
  }
  const differenceCents = balances.openingCents + netCents - balances.closingCents;
  return {
    chargesCents,
    depositsCents,
    netCents,
    coverage: differenceCents === 0 ? "completa" : "incompleta",
    differenceCents,
  };
}
