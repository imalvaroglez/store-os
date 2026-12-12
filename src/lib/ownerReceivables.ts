// #652 — cuentas por cobrar a propietarios y adelantos de terceros con
// trazabilidad. Contrato (PO, 11-dic):
// - Contraparte EXPLÍCITA y autorizada de la tienda: el adeudo nace solo de
//   un hecho confirmado (importe, fecha económica, concepto, origen vinculado,
//   evidencia privada verificable). Desconocido no es cero ni personal por
//   inferencia.
// - Cargo personal financiado por la tienda → cuenta por cobrar al
//   propietario. Adelanto de tercero ligado a compra/gasto existente →
//   obligación de la tienda. Un hecho no genera ambos efectos.
// - Un reembolso REAL reduce el adeudo e incrementa caja solo cuando se
//   recibe; no es venta ni utilidad. La compensación sin efectivo (otra
//   historia, #653) no registra depósito.
// - Idempotencia por evento: mismo id + mismo contenido = un movimiento;
//   mismo id con contenido distinto se rechaza (nada se descarta en
//   silencio). Las correcciones son eventos vinculados (reversal) que
//   conservan el original y su periodo.
// - Los derechos de cobro NUNCA se presentan como liquidez; el saldo
//   desconocido se distingue del saldo cero confirmado.
export type OwnerEventKind =
  | "personal_charge_covered" // la tienda asumió un cargo personal → por cobrar
  | "personal_withdrawal" // retiro personal por cobrar (confirmado)
  | "third_party_advance" // adelanto de tercero ligado a compra/gasto → obligación
  | "reimbursement" // reembolso real recibido (reduce por cobrar, sube caja)
  | "advance_settlement" // liquidación de adelanto de tercero
  | "reimbursement_reversal"; // corrección: un reembolso registrado no se recibió

export type OwnerEventInput = {
  /** Idempotency key: the economic event's durable id. */
  id: string;
  storeId: string;
  kind: OwnerEventKind;
  /** Authorized counterparty of this store (owner or third party). */
  counterpartyId: string;
  amountCents: number;
  /** The event's OWN effective date (#FINANCIAL-INTEGRITY), store TZ. */
  economicDate: string;
  concept: string;
  /** Linked source record (cargo/ticket/movimiento/compra/gasto). */
  originRef?: string;
  actor: string;
  registeredAt: string;
  /** A reversal names the movement it corrects (originals are never edited). */
  reverses?: string;
};

export type OwnerReceivablesInput = {
  storeId: string;
  events: OwnerEventInput[];
};

export type OwnerMovement = {
  id: string;
  kind: OwnerEventKind;
  amountCents: number;
  economicDate: string;
  concept: string;
  originRef?: string;
  reverses?: string;
  /** Positive raises the receivable/obligation; negative reduces it. */
  signedCents: number;
};

export type CounterpartyBalance = {
  counterpartyId: string;
  /** Por cobrar (>0) o, para adelantos, la obligación de la tienda. */
  balanceCents: number;
  state: "pendiente" | "parcial" | "liquidado";
  /** Total registered to be collected (gross), exact cents. */
  chargedCents: number;
  reimbursedCents: number;
  /** Reembolso por encima del adeudo — visible, never netted into liquidity. */
  overpaymentCents: number;
  movements: OwnerMovement[];
};

export type OwnerReceivables = {
  counterparties: Array<CounterpartyBalance & { isStoreObligation: boolean }>;
  /** Σ cuentas por cobrar — never liquidity (see notes). */
  totalReceivableCents: number;
  /** Σ obligaciones de la tienda por adelantos de terceros. */
  totalStoreObligationCents: number;
  /** Caja aportada SOLO por reembolsos efectivamente recibidos (una vez). */
  cashFromReimbursementsCents: number;
  /** Events whose id repeated with different content — rejected, listed. */
  rejectedEventIds: string[];
  /** True once any confirmed event exists: a no-evidence state ≠ zero balance. */
  hasAnyEvidence: boolean;
  notes: string[];
};

const RECEIVABLE_KINDS: ReadonlySet<OwnerEventKind> = new Set(["personal_charge_covered", "personal_withdrawal"]);
const OBLIGATION_KINDS: ReadonlySet<OwnerEventKind> = new Set(["third_party_advance"]);

/** Deduplicate: same id is ONE economic event. Same id with different content
 * is a collision — the event is rejected and surfaced, never silently
 * overwritten (an id is identity, not a slot). */
function deduplicate(events: OwnerEventInput[]): {
  unique: Map<string, OwnerEventInput>;
  rejected: string[];
} {
  const unique = new Map<string, OwnerEventInput>();
  const rejected: string[] = [];
  for (const event of events) {
    const existing = unique.get(event.id);
    if (!existing) {
      unique.set(event.id, event);
      continue;
    }
    const sameContent =
      existing.kind === event.kind &&
      existing.counterpartyId === event.counterpartyId &&
      existing.amountCents === event.amountCents &&
      existing.economicDate === event.economicDate &&
      existing.concept === event.concept &&
      existing.originRef === event.originRef &&
      existing.reverses === event.reverses;
    if (!sameContent && !rejected.includes(event.id)) rejected.push(event.id);
  }
  return { unique, rejected };
}

/** Pure derivation — never writes, never infers a counterparty. */
export function ownerReceivables(input: OwnerReceivablesInput): OwnerReceivables {
  const notes: string[] = [];
  const { unique, rejected } = deduplicate(input.events.filter((event) => event.storeId === input.storeId));
  if (rejected.length > 0) {
    notes.push(`Eventos con el mismo id y contenido distinto fueron rechazados (${rejected.join(", ")}): un id es identidad, no un espacio editable.`);
  }

  type Bucket = { charged: number; reimbursed: number; movements: OwnerMovement[]; isObligation: boolean };
  const byCounterparty = new Map<string, Bucket>();
  const bump = (counterpartyId: string, isObligation: boolean): Bucket => {
    const bucket = byCounterparty.get(counterpartyId) ?? { charged: 0, reimbursed: 0, movements: [], isObligation };
    byCounterparty.set(counterpartyId, bucket);
    return bucket;
  };

  // Reversals apply AFTER the movements they correct (a reversal may be
  // registered before its target is imported by ordering), so process the
  // base movements first and keep reversals for a second pass.
  const reversals: OwnerEventInput[] = [];
  let cashFromReimbursements = 0;
  for (const event of unique.values()) {
    if (event.kind === "reimbursement_reversal") {
      reversals.push(event);
      continue;
    }
    const bucket = bump(event.counterpartyId, OBLIGATION_KINDS.has(event.kind));
    if (RECEIVABLE_KINDS.has(event.kind) || OBLIGATION_KINDS.has(event.kind)) {
      bucket.charged += event.amountCents;
      bucket.movements.push(toMovement(event, event.amountCents));
    } else if (event.kind === "reimbursement" || event.kind === "advance_settlement") {
      bucket.reimbursed += event.amountCents;
      bucket.movements.push(toMovement(event, -event.amountCents));
      if (event.kind === "reimbursement") cashFromReimbursements += event.amountCents;
    }
  }
  let cashReversed = 0;
  for (const reversal of reversals) {
    const bucket = bump(reversal.counterpartyId, false);
    bucket.reimbursed -= reversal.amountCents;
    bucket.movements.push(toMovement(reversal, reversal.amountCents));
    if (reversal.amountCents > 0) cashReversed += reversal.amountCents;
  }
  cashFromReimbursements -= cashReversed;

  const counterparties = [...byCounterparty.entries()].map(([counterpartyId, bucket]) => {
    const balance = Math.max(0, bucket.charged - bucket.reimbursed);
    const overpayment = Math.max(0, bucket.reimbursed - bucket.charged);
    const state = overpayment > 0 || balance === 0 ? "liquidado" : bucket.reimbursed > 0 ? "parcial" : "pendiente";
    return {
      counterpartyId,
      balanceCents: balance,
      state: state as CounterpartyBalance["state"],
      chargedCents: bucket.charged,
      reimbursedCents: bucket.reimbursed,
      overpaymentCents: overpayment,
      movements: bucket.movements.sort((a, b) => (a.economicDate < b.economicDate ? -1 : a.economicDate > b.economicDate ? 1 : a.id < b.id ? -1 : 1)),
      isStoreObligation: bucket.isObligation,
    };
  });

  const receivableParties = counterparties.filter((c) => !c.isStoreObligation);
  const obligationParties = counterparties.filter((c) => c.isStoreObligation);
  const totalReceivableCents = receivableParties.reduce((sum, c) => sum + c.balanceCents, 0);
  const totalStoreObligationCents = obligationParties.reduce((sum, c) => sum + c.balanceCents, 0);

  const hasAnyEvidence = unique.size > 0;
  if (!hasAnyEvidence) {
    notes.push("Sin evidencia registrada de cuentas por cobrar: desconocido, no cero (no es un saldo en cero).");
  } else {
    notes.push("Los derechos de cobro no son liquidez: no se presentan como dinero en banco.");
  }
  if (receivableParties.length > 0) {
    notes.push("El adeudo nace solo de hechos confirmados con contraparte autorizada; la obligación bancaria de la tarjeta vive en los ciclos (#632).");
  }
  if (counterparties.some((c) => c.overpaymentCents > 0)) {
    notes.push("Hay reembolsos por encima del adeudo: el exceso queda visible y no se netea como liquidez.");
  }
  if (cashFromReimbursements > 0) {
    notes.push("La caja solo aumenta con reembolsos efectivamente recibidos; un reembolso no es venta ni utilidad.");
  }
  if (reversals.length > 0) {
    notes.push("Las correcciones son eventos vinculados que conservan el original y su periodo.");
  }

  return {
    counterparties,
    totalReceivableCents,
    totalStoreObligationCents,
    cashFromReimbursementsCents: Math.max(0, cashFromReimbursements),
    rejectedEventIds: rejected,
    hasAnyEvidence,
    notes,
  };
}

function toMovement(event: OwnerEventInput, signedCents: number): OwnerMovement {
  return {
    id: event.id,
    kind: event.kind,
    amountCents: event.amountCents,
    economicDate: event.economicDate,
    concept: event.concept,
    originRef: event.originRef,
    reverses: event.reverses,
    signedCents,
  };
}

// ---------------------------------------------------------------------------
// Persistence adapter — the store's append-only OwnerLedgerEvent docs
// (firestore collection ownerLedgerEvents, same doctrine as cardPayments)
// feed the pure derivation. Corrections are reversal events; nothing is
// ever edited or removed, so the load is the full history, in any order —
// the pure model deduplicates and rejects id collisions itself.
// ---------------------------------------------------------------------------

import type { OwnerLedgerEvent } from "../types";

export function ownerEventsFromLedger(
  events: OwnerLedgerEvent[]
): OwnerEventInput[] {
  return events.map((event) => ({
    id: event.id,
    storeId: event.storeId,
    kind: event.kind,
    counterpartyId: event.counterpartyId,
    amountCents: event.amountCents,
    economicDate: event.economicDate,
    concept: event.concept,
    originRef: event.originRef,
    reverses: event.reverses,
    actor: event.createdBy,
    registeredAt: event.createdAt,
  }));
}
