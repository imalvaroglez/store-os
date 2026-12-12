/**
 * Reconcile a cut from its immutable monetary evidence. Every amount is an
 * integer number of cents. A missing array means the source was not provided,
 * not that it contained no events; callers must provide complete collections.
 */
export type PointSettlementInput = {
  netCents: number | undefined;
  receipts: readonly (number | undefined)[] | undefined;
  refunds: readonly (number | undefined)[] | undefined;
  creditApplied: readonly (number | undefined)[] | undefined;
  creditReceived: readonly (number | undefined)[] | undefined;
};

export type PointSettlement = {
  /** Real cash ever received. Applications from another cut are excluded. */
  receivedCents: number;
  /** Real cash already returned from this cut's available surplus. */
  refundedCents: number;
  /** Current amount still due after cash and incoming cut credit. */
  dueCents: number;
  /** Available surplus after confirmed refunds and applications. */
  creditCents: number;
};

export function pointSettlement(input: PointSettlementInput): PointSettlement | null {
  if (!isCents(input.netCents)) return null;
  const receivedCents = total(input.receipts);
  const refundedCents = total(input.refunds);
  const creditAppliedCents = total(input.creditApplied);
  const creditReceivedCents = total(input.creditReceived);
  if (receivedCents === null || refundedCents === null || creditAppliedCents === null || creditReceivedCents === null) return null;

  const totalFunding = add(receivedCents, creditReceivedCents);
  if (totalFunding === null) return null;
  const dueCents = Math.max(0, input.netCents - totalFunding);
  const grossCredit = Math.max(0, totalFunding - input.netCents);
  const consumedCredit = add(refundedCents, creditAppliedCents);
  if (consumedCredit === null || consumedCredit > grossCredit) return null;

  return {
    receivedCents,
    refundedCents,
    dueCents,
    creditCents: grossCredit - consumedCredit,
  };
}

function total(values: readonly (number | undefined)[] | undefined): number | null {
  if (!Array.isArray(values)) return null;
  let sum = 0;
  for (const value of values) {
    if (!isCents(value)) return null;
    const next = add(sum, value);
    if (next === null) return null;
    sum = next;
  }
  return sum;
}

function isCents(value: number | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function add(left: number, right: number): number | null {
  const sum = left + right;
  return Number.isSafeInteger(sum) ? sum : null;
}

type CutEvidence = {
  id: string;
  storeId: string;
  pointId: string;
  kind: string;
  status?: string;
  replacesCorteId?: string;
  replacedByCorteId?: string;
  newCorteId?: string;
  corteId?: string;
  creditFromCorteId?: string;
  creditToCorteId?: string;
  amountCents?: number;
  totals?: { netCents: number };
};

/** Resolve receipts across a verified replacement chain; malformed evidence stays unknown. */
export function pointCutReceipts<T extends CutEvidence>(cut: T, operations: T[]) {
  if (cut.kind !== "corte") return null;
  const scoped = operations.filter((operation) =>
    operation.storeId === cut.storeId && operation.pointId === cut.pointId
  );
  const cuts = new Map(scoped.filter((operation) => operation.kind === "corte").map((operation) => [operation.id, operation]));
  const visited = new Set([cut.id]);
  let original = cut;
  while (original.replacesCorteId) {
    const previous = cuts.get(original.replacesCorteId);
    if (!previous || previous.replacedByCorteId !== original.id || visited.has(previous.id)) return null;
    visited.add(previous.id);
    original = previous;
  }

  const chain = new Set([original.id]);
  let active = original;
  while (active.replacedByCorteId) {
    const next = cuts.get(active.replacedByCorteId);
    if (!next || next.replacesCorteId !== active.id || chain.has(next.id)) return null;
    chain.add(next.id);
    active = next;
  }
  if (active.id !== cut.id) return null;

  return {
    effectiveNetCents: active.status === "anulado" ? 0 : active.totals?.netCents,
    receipts: scoped.filter((operation) => operation.kind === "cobro" && operation.corteId && chain.has(operation.corteId)),
  };
}

/** Compute the visible balance from the active cut and immutable events. */
export function pointCutSettlement<T extends CutEvidence>(cut: T, operations: T[]) {
  const evidence = pointCutReceipts(cut, operations);
  if (!evidence) return null;
  const chainCuts = new Set<string>();
  let active = cut;
  chainCuts.add(active.id);
  const scopedCuts = new Map(operations.filter((operation) => operation.kind === "corte").map((operation) => [operation.id, operation]));
  while (active.replacesCorteId) {
    const parent = scopedCuts.get(active.replacesCorteId);
    if (!parent || parent.replacedByCorteId !== active.id || chainCuts.has(parent.id)) return null;
    chainCuts.add(parent.id);
    active = parent;
  }
  const events = operations.filter((operation) => operation.storeId === cut.storeId && operation.pointId === cut.pointId);
  const receipts = events.filter((operation) => operation.kind === "cobro" && chainCuts.has(operation.corteId ?? ""));
  const refunds = events.filter((operation) => operation.kind === "devolucion" && chainCuts.has(operation.corteId ?? ""));
  const creditApplied = events.filter((operation) => operation.kind === "aplicacion_saldo" && chainCuts.has(operation.creditFromCorteId ?? ""));
  const creditReceived = events.filter((operation) => operation.kind === "aplicacion_saldo" && chainCuts.has(operation.creditToCorteId ?? ""));
  const settlement = pointSettlement({
    netCents: evidence.effectiveNetCents,
    receipts: receipts.map((event) => event.amountCents),
    refunds: refunds.map((event) => event.amountCents),
    creditApplied: creditApplied.map((event) => event.amountCents),
    creditReceived: creditReceived.map((event) => event.amountCents),
  });
  if (!settlement) return null;
  const chainOperations = events.filter((operation) => {
    if (operation.kind === "corte") return chainCuts.has(operation.id);
    if (operation.kind === "correccion") return chainCuts.has(operation.corteId ?? "") || chainCuts.has(operation.replacedByCorteId ?? "") || chainCuts.has(operation.newCorteId ?? "");
    if (operation.kind === "cobro" || operation.kind === "devolucion") return chainCuts.has(operation.corteId ?? "");
    if (operation.kind === "aplicacion_saldo") return chainCuts.has(operation.creditFromCorteId ?? "") || chainCuts.has(operation.creditToCorteId ?? "");
    return false;
  });
  return { ...settlement, events: chainOperations };
}
