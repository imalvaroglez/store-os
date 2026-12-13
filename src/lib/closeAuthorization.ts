import type { MediumReconciliation } from "./collectionReconciliation";
import type { MonthlyClose } from "./monthlyClose";

// #458 — the OFFICIAL close. A preview is never a close: this module derives
// the period's STATE and its human impediments, builds the versioned snapshot
// and computes the deterministic doc id (a retry lands on the SAME doc —
// idempotent by construction). Authorization is OWNER-ONLY (Firestore rules
// enforce it; the UI never relies on hiding a button).

export type CloseQueueKey = "pedidos" | "cobros" | "costo";

export type CloseImpediment = { reason: string; queue?: CloseQueueKey };

export type ExistingClose = {
  id: string;
  version: number;
  authorizedByUid: string;
  authorizedAt: string;
  totals: {
    salesCents?: number;
    costCents?: number;
    expensesCents?: number;
    operatingResultCents?: number;
    collectionsCents?: number;
  };
  coverageComplete?: boolean;
};

export type CloseStatus = {
  state: "en_curso" | "en_revision" | "listo" | "cerrado";
  /** Financial preparation is independent from calendar eligibility to close. */
  preparation: "al_dia" | "requiere_atencion";
  canClose: boolean;
  impediments: CloseImpediment[];
  closedBy?: string;
  closedAt?: string;
  closedVersion?: number;
};

const MONTH_NAMES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

function periodKey(month: { year: number; month: number }): string {
  return `${month.year}-${String(month.month).padStart(2, "0")}`;
}

/** Last day (CDMX calendar) of the month, as YYYY-MM-DD. */
function lastDayOfMonth(month: { year: number; month: number }): string {
  const last = new Date(Date.UTC(month.year, month.month, 0));
  return `${month.year}-${String(month.month).padStart(2, "0")}-${String(last.getUTCDate()).padStart(2, "0")}`;
}

/** The period's state from month end, coverage and any authorized snapshot.
 * `activationDate` (the store's createdAt, date part): when the store was
 * activated MID-month, that month is a PARTIAL financial period — it can
 * never be declared «íntegro» without an explicit PO policy (#458 r2
 * review MAYOR-3: fail closed with a human reason). */
export function closeStatus(input: {
  month: { year: number; month: number };
  today: string;
  close: MonthlyClose;
  existing?: ExistingClose;
  activationDate?: string;
  /** Failed payment evidence read means the collection total is incomplete. */
  paymentsFailed?: boolean;
  adjustmentsFailed?: boolean;
  /** #631 r2: a SAVED collections reconciliation whose source fingerprint no
   * longer matches the live origins — the verification is stale and must be
   * redone before the period can be declared íntegro. */
  reconciliationStale?: boolean;
  sourcesIssue?: string;
}): CloseStatus {
  const { month, today, close, existing } = input;
  const monthName = `${MONTH_NAMES[month.month - 1]}`;

  if (existing) {
    return {
      state: "cerrado",
      preparation: "al_dia",
      canClose: false,
      impediments: [],
      closedBy: existing.authorizedByUid,
      closedAt: existing.authorizedAt,
      closedVersion: existing.version,
    };
  }

  const periodOpen = today <= lastDayOfMonth(month);

  const firstDay = `${month.year}-${String(month.month).padStart(2, "0")}-01`;
  const partialFromActivation = !!input.activationDate && input.activationDate > firstDay;
  if (partialFromActivation) {
    return {
      state: periodOpen ? "en_curso" : "en_revision",
      preparation: "requiere_atencion",
      canClose: false,
      impediments: [
        {
          reason: `Periodo financiero parcial desde la activación (${input.activationDate}) — declararlo íntegro requiere una política explícita`,
        },
      ],
    };
  }

  const impediments: CloseImpediment[] = [];
  if (input.sourcesIssue) impediments.push({ reason: input.sourcesIssue });
  if (input.paymentsFailed) impediments.push({ reason: "No se pudieron verificar los cobros del periodo" });
  if (input.adjustmentsFailed) impediments.push({ reason: "No se pudieron verificar las correcciones pendientes del periodo" });
  const c = close.coverage;
  if (c.deliveredWithoutDate.length > 0) {
    impediments.push({ reason: `Faltan fechas de entrega verificables que podrían afectar ${monthName}`, queue: "pedidos" });
  }
  if (!close.settlement && c.unconfirmedCollections.length > 0) {
    impediments.push({ reason: "Hay cobros sin periodo confirmado; revisa su impacto antes de cerrar o repartir", queue: "cobros" });
  }
  if (c.linesWithoutCost.length > 0) {
    impediments.push({ reason: `Hay un costo desconocido que podría afectar ${monthName}`, queue: "costo" });
  }
  // #524 M2 (QA 25-nov): a month with point cuts whose cost is still pending
  // is a PARTIAL calculation — same discipline as linesWithoutCost. Sealing it
  // would freeze the gap: the closed month blocks annulling the cut.
  if (c.pointCortesWithoutCost.length > 0) {
    const units = c.pointCortesWithoutCost.reduce((sum, corte) => sum + corte.pendingUnits, 0);
    impediments.push({ reason: `Cortes de puntos de venta con costo de ${units} ${units === 1 ? "pieza pendiente" : "piezas pendientes"} que podrían afectar ${monthName}`, queue: "costo" });
  }
  if (c.deliveredWithoutLine.length > 0 || c.unreadableData.length > 0) {
    impediments.push({ reason: close.settlement ? "Hay pedidos o liquidaciones con evidencia pendiente de verificar" : "Hay entregas con evidencia que no se puede interpretar del todo", queue: "pedidos" });
  }
  if (c.unreadableExpenses.length > 0) {
    impediments.push({ reason: "Hay gastos con fecha no interpretable que podrían afectar este periodo" });
  }
  if (input.reconciliationStale && !close.settlement) {
    impediments.push({ reason: "La conciliación de cobros quedó desactualizada: los cobros cambiaron después de cotejarse. Vuelve a cotejar y guardar." });
  }

  if (!c.complete && impediments.length === 0) {
    impediments.push({ reason: "La cobertura financiera del periodo está incompleta." });
  }
  if (impediments.length > 0) {
    return { state: periodOpen ? "en_curso" : "en_revision", preparation: "requiere_atencion", canClose: false, impediments };
  }
  return periodOpen
    ? { state: "en_curso", preparation: "al_dia", canClose: false, impediments: [] }
    : { state: "listo", preparation: "al_dia", canClose: true, impediments: [] };
}

/** Deterministic doc id: retry of the same intent = the same doc. */
export function closeDocId(storeId: string, month: { year: number; month: number }, version: number): string {
  return `${storeId}__${periodKey(month)}__v${version}`;
}

export function nextCloseVersion(latest?: number): number {
  return (latest ?? 0) + 1;
}

/** #631 r3: canonical exact signature of the COLLECTION SOURCES a saved
 * reconciliation cotejó. It records each source identity and its date,
 * medium, and cents, including undated sources. Do not replace this with a
 * short non-cryptographic hash: a collision could approve a changed source. */
export function collectionsSourcesFingerprint(close: MonthlyClose): string {
  const stableOrder = (a: unknown[], b: unknown[]) => {
    const left = JSON.stringify(a);
    const right = JSON.stringify(b);
    return left < right ? -1 : left > right ? 1 : 0;
  };
  const collections = close.details.collections
    .map((row) => [row.sourceId ?? row.reference, row.orderId ?? "", row.date, row.collectionMethod ?? "", row.amountCents])
    .sort(stableOrder);
  const excluded = close.details.excludedCollections
    .map((row) => [row.sourceId ?? row.reference, row.orderId, row.amountCents, row.cause])
    .sort(stableOrder);
  return `sources:v2:${JSON.stringify({ collections, excluded })}`;
}

/** Stable fingerprint of the close's sources — changes when the underlying
 * contributions change (same inputs, same hash). */
export function snapshotFingerprint(close: MonthlyClose): string {
  const source = JSON.stringify({
    s: close.details.sales,
    c: close.details.costs,
    e: close.details.expenses,
    p: close.details.collections,
  });
  let hash = 0;
  for (let i = 0; i < source.length; i++) {
    hash = (hash * 31 + source.charCodeAt(i)) | 0;
  }
  return `fp_${(hash >>> 0).toString(36)}`;
}

export class CloseSourcesConflict extends Error {
  constructor() {
    super("Las fuentes del cierre cambiaron o no se pudieron verificar. Vuelve a revisar las cifras antes de cerrar.");
    this.name = "CloseSourcesConflict";
  }
}

/** The immutable versioned snapshot (Firestore rules demand id==body.id and
 * createdBy==uid — the #202 closes collection contract). */
export function buildCloseSnapshot(input: {
  storeId: string;
  close: MonthlyClose;
  uid: string;
  now: string;
  version: number;
  reconciliation?: {
    current: boolean;
    media: MediumReconciliation[];
  };
}) {
  const { storeId, close, uid, now, version } = input;
  const id = closeDocId(storeId, close.month, version);
  return {
    id,
    storeId,
    period: periodKey(close.month),
    version,
    monthLabel: close.monthLabel,
    ...(close.settlement ? {
      recognitionBasis: "settlement" as const,
      ...(input.reconciliation ? { collectionReview: input.reconciliation } : {}),
      reconciliationPending: !input.reconciliation?.current ||
        !["cash", "transfer"].every((medium) => input.reconciliation?.media.some((row) =>
          row.medium === medium && row.observedCents !== null && row.status === "cuadra")) ||
        close.coverage.unconfirmedCollections.length > 0
        || (close.settlement.reconciliationNotes?.length ?? 0) > 0,
    } : {}),
    totals: {
      salesCents: close.salesCents,
      costCents: close.costCents,
      expensesCents: close.expensesCents,
      operatingResultCents: close.operatingResultCents,
      collectionsCents: close.collectionsCents,
    },
    coverageComplete: close.coverage.complete,
    fingerprint: snapshotFingerprint(close),
    state: "closed" as const,
    authorizedByUid: uid,
    authorizedAt: now,
    createdBy: uid,
    createdAt: now,
  };
}

/** Firestore document shape for the closes collection (#202 rules contract). */
export type CloseSnapshotDoc = {
  id: string;
  storeId: string;
  period: string;
  version: number;
  monthLabel: string;
  recognitionBasis?: "settlement";
  reconciliationPending?: boolean;
  collectionReview?: { current: boolean; media: MediumReconciliation[] };
  totals: {
    salesCents: number;
    costCents: number;
    expensesCents: number;
    operatingResultCents: number;
    collectionsCents: number;
  };
  coverageComplete: boolean;
  fingerprint: string;
  state: "closed";
  authorizedByUid: string;
  authorizedAt: string;
  createdBy: string;
  createdAt: string;
};
