import type { LooseExpense, Purchase, PurchaseTicket } from "../types";
import { moneyToCents } from "./money";

// #655 — the payment-method pending queue. A ticket or expense captured
// without its payment method is a STATE (pending classification), never a
// value: it must not silently count as cash or vanish from the operator's
// radar. Derivation is pure from synced state; no extra reads.

export type PendingMethodKind = "expense" | "purchase_ticket";

export type PendingMethodRow = {
  kind: PendingMethodKind;
  id: string;
  /** Purchase id when the row is a purchase ticket (stable React keys). */
  purchaseId?: string;
  date: string;
  /** How the operator recognizes the record (never a folio invention). */
  label: string;
  amount: number;
  linkPath: string;
};

export type PendingMethodQueue = {
  rows: PendingMethodRow[];
  totalCents: number;
};

function ticketAmount(ticket: PurchaseTicket): number {
  // The confirmed total of the ticket is the classification unit (#558);
  // the purchase total is only the sum of its tickets.
  return ticket.totalConfirmed;
}

function purchaseTickets(purchase: Purchase): PurchaseTicket[] {
  return purchase.tickets ?? [];
}

/** A purchase ticket's EFFECTIVE method mirrors PurchaseForm: the received
 * evidence overlay wins, then the ticket's own field. Absent = pending.
 * Structural on the purchase side so the close's narrow input type (and any
 * consumer carrying just the overlay) uses the ONE canonical precedence. */
export function effectiveTicketMethod(
  purchase: { ticketPaymentMethods?: Record<string, PurchaseTicket["paymentMethod"]> },
  ticket: Pick<PurchaseTicket, "id" | "paymentMethod">,
) {
  return purchase.ticketPaymentMethods?.[ticket.id] ?? ticket.paymentMethod;
}

/** Pure derivation of records still lacking a payment method. */
export function pendingMethodQueue(input: {
  storeId: string;
  purchases: Purchase[];
  expenses: LooseExpense[];
}): PendingMethodQueue {
  const rows: PendingMethodRow[] = [];

  for (const purchase of input.purchases) {
    if (purchase.storeId !== input.storeId) continue;
    for (const ticket of purchaseTickets(purchase)) {
      if (effectiveTicketMethod(purchase, ticket) !== undefined) continue;
      rows.push({
        kind: "purchase_ticket",
        id: ticket.id,
        purchaseId: purchase.id,
        date: purchase.date,
        label: purchase.name
          ?? ticket.supplierName
          ?? ticket.folio
          ?? "Compra sin clasificar",
        amount: ticketAmount(ticket),
        // Deep link via the existing ?abrir= editor (#457 r2: never force
        // re-searching what the row already names).
        linkPath: `/productos/compras?abrir=${purchase.id}`,
      });
    }
  }

  for (const expense of input.expenses) {
    if (expense.storeId !== input.storeId) continue;
    if (expense.paymentMethod !== undefined) continue;
    rows.push({
      kind: "expense",
      id: expense.id,
      date: expense.date,
      label: expense.description ?? "Gasto suelto",
      amount: expense.amount,
      linkPath: "/productos/gastos",
    });
  }

  // Oldest economic date first: the pending queue reflects the chronological
  // order in which the operator should regularize.
  rows.sort((a, b) => a.date.localeCompare(b.date));

  return {
    rows,
    // Exact cents through the canonical conversion (Testing menor: never an
    // ad-hoc Math.round at a second site).
    totalCents: rows.reduce((sum, row) => sum + moneyToCents(row.amount), 0),
  };
}
