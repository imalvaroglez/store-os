// #653 — distribución compensada y disponibilidad efectiva sin circularidad.
// Contrato aprobado (PO, 11-dic): la compensación es el mínimo entre la
// participación bruta AUTORIZADA de una contraparte y su saldo por cobrar
// ELEGIBLE confirmado, solo mismo titular/tienda, con autorización expresa y
// orden de aplicación explícito; la transferencia neta = bruto − compensación.
// El evento es NO monetario: no registra depósito, no suma caja, no reduce la
// utilidad. Todo en centavos exactos; desconocido nunca es cero.

import type { DistributionSplit } from "./profitDistribution";

export type ShareKey = keyof DistributionSplit;

/** Una contraparte con saldo por cobrar confirmado (#652 — clase por cobrar,
 * nunca la obligación de la tienda por adelantos). */
export type EligibleReceivable = {
  counterpartyId: string;
  /** Confirmed pending receivable balance, exact cents (> 0). */
  balanceCents: number;
  state: "pendiente" | "parcial" | "liquidado";
};

/** La elección explícita de la dueña: compensar `amountCents` de la
 * participación `shareKey` contra la deuda confirmada de `counterpartyId`. */
export type CompensationElection = {
  shareKey: ShareKey;
  counterpartyId: string;
  amountCents: number;
};

export type CompensatedShare = {
  grossCents: number;
  /** The counterparty's CONFIRMED eligible debt (before this compensation). */
  eligibleDebtCents: number;
  compensatedCents: number;
  netTransferCents: number;
  /** Remaining receivable of that counterparty after the compensation. */
  receivableRemainingCents: number;
};

export type CompensatedDistribution = {
  authorizedAmountCents: number;
  shares: Record<ShareKey, CompensatedShare>;
  totalCompensatedCents: number;
  totalNetTransferCents: number;
  /** Whether the store has ANY confirmed receivable evidence (#652): unknown
   * is a state, not zero — but it never blocks an uncompensated distribution. */
  receivablesEvidenceStatus: "confirmed" | "unknown";
  blockers: string[];
};

/** Clamps one election to min(elected, share gross, confirmed balance) and
 * caps the running use of each counterparty's balance. */
export function compensatedDistribution(input: {
  authorizedAmountCents: number;
  split: DistributionSplit;
  receivables: EligibleReceivable[];
  elections: CompensationElection[];
  /** Defaults to "confirmed" when receivables are loaded and empty (a real
   * zero) — pass "unknown" when the #652 evidence could not be read. */
  receivablesEvidenceStatus?: "confirmed" | "unknown";
  /** Which counterparty HOLDS each share, when the store records it: an
   * election naming a different party is blocked (mismo titular). */
  holderByShare?: Partial<Record<ShareKey, string>>;
}): CompensatedDistribution {
  const blockers: string[] = [];
  const shares: Record<ShareKey, CompensatedShare> = {
    ferCents: { grossCents: input.split.ferCents, eligibleDebtCents: 0, compensatedCents: 0, netTransferCents: input.split.ferCents, receivableRemainingCents: 0 },
    oliviaCents: { grossCents: input.split.oliviaCents, eligibleDebtCents: 0, compensatedCents: 0, netTransferCents: input.split.oliviaCents, receivableRemainingCents: 0 },
    investorCents: { grossCents: input.split.investorCents, eligibleDebtCents: 0, compensatedCents: 0, netTransferCents: input.split.investorCents, receivableRemainingCents: 0 },
  };
  const balanceAvailable = new Map<string, number>();
  for (const receivable of input.receivables) {
    if (receivable.balanceCents > 0) balanceAvailable.set(receivable.counterpartyId, receivable.balanceCents);
  }
  // The counterparty elected on each share — several shares may elect the
  // SAME counterparty, so the remaining balance comes from one shared map.
  const electedParty = new Map<ShareKey, string>();

  for (const election of input.elections) {
    const share = shares[election.shareKey];
    // Solo el MISMO titular: when the store records which counterparty holds
    // each share, an election naming a different party is blocked outright
    // (a debt is never compensated against another participant's share).
    const holder = input.holderByShare?.[election.shareKey];
    if (holder !== undefined && holder !== election.counterpartyId) {
      blockers.push(
        `La contraparte ${election.counterpartyId} no es la titular de la participación ${election.shareKey}: solo el mismo titular se compensa.`,
      );
      continue;
    }
    const balance = balanceAvailable.get(election.counterpartyId) ?? 0;
    if (balance <= 0) {
      blockers.push(
        `La contraparte ${election.counterpartyId} no tiene saldo por cobrar confirmado elegible; no se compensó nada de esa participación.`,
      );
      continue;
    }
    // The debt the elected counterparty holds, surfaced on the share even
    // when the compensation ends up clamped (the desglose must show it).
    share.eligibleDebtCents = Math.max(share.eligibleDebtCents, balance);
    electedParty.set(election.shareKey, election.counterpartyId);
    const cap = Math.min(election.amountCents, share.grossCents, balance);
    if (cap < election.amountCents) {
      blockers.push(
        `La compensación de ${election.shareKey} contra ${election.counterpartyId} fue acotada a ${cap}: nunca excede la participación autorizada ni el saldo confirmado.`,
      );
    }
    if (cap <= 0) continue;
    share.compensatedCents += cap;
    share.netTransferCents -= cap;
    balanceAvailable.set(election.counterpartyId, balance - cap);
  }

  let totalCompensated = 0;
  let totalNetTransfer = 0;
  for (const [key, share] of Object.entries(shares) as Array<[ShareKey, CompensatedShare]>) {
    totalCompensated += share.compensatedCents;
    totalNetTransfer += share.netTransferCents;
    const party = electedParty.get(key);
    if (party !== undefined) {
      share.receivableRemainingCents = balanceAvailable.get(party) ?? 0;
    }
  }

  return {
    authorizedAmountCents: input.authorizedAmountCents,
    shares,
    totalCompensatedCents: totalCompensated,
    totalNetTransferCents: totalNetTransfer,
    receivablesEvidenceStatus: input.receivablesEvidenceStatus ?? "confirmed",
    blockers: [...new Set(blockers)],
  };
}

export type EffectiveDistributionLiquidity = {
  /** Cash − card obligations − committed distributions (never < 0 shown as free). */
  availableCents: number;
  /** Net transfers + effective new reserves this authorization needs. */
  requiredCents: number;
  status: "ok" | "blocked" | "unknown";
  blockers: string[];
};

/** The authorization's real capacity: what leaves the business (net
 * transfers) plus what must stay committed (new effective reserves) may not
 * exceed the funds usable after obligations and prior commitments. Unknown
 * cash is NEVER zero — it blocks the authorization. */
export function effectiveDistributionLiquidity(input: {
  registeredCashCents?: number;
  pendingCardObligationCents: number;
  pendingDistributionCents: number;
  netTransferCents: number;
  newReserveCents: number;
}): EffectiveDistributionLiquidity {
  const blockers: string[] = [];
  if (input.registeredCashCents === undefined) {
    return {
      availableCents: 0,
      requiredCents: input.netTransferCents + input.newReserveCents,
      status: "unknown",
      blockers: ["La caja registrada no está verificada: desconocido, no cero."],
    };
  }
  const available = Math.max(0, input.registeredCashCents - input.pendingCardObligationCents - input.pendingDistributionCents);
  const required = input.netTransferCents + input.newReserveCents;
  if (required > available) {
    blockers.push(
      `Las salidas (${required}) superan los fondos utilizables (${available}): no se autoriza aunque el escenario cuadre aritméticamente.`,
    );
  }
  return {
    availableCents: available,
    requiredCents: required,
    status: blockers.length > 0 ? "blocked" : "ok",
    blockers,
  };
}

/** Deterministic id — the idempotency key for the non-monetary event: one
 * compensation per (store, distribution, share); a retry replays it. */
export function compensationEventId(storeId: string, distributionId: string, shareKey: ShareKey): string {
  return `${storeId}__${distributionId}__${shareKey}`;
}
