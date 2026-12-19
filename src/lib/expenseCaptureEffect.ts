// #655 — summarized effect of a loose expense BEFORE saving (issue contract:
// "inventario, gasto del periodo, obligación y/o caja según clasificación,
// sin exigir conocimientos contables"). Pure presentation over the SAME
// classification rules as position.ts: cash/account leave the registered
// box, credit card increases card debt (cash moves only when the card is
// paid), third-party advances stay a third-party debt, and an absent method
// is a PENDING state — never cash, never zero. Exact cents everywhere; the
// only rounding is the display boundary (formatMoneyExact).
import { moneyToCents, formatMoneyExact } from "./money";
import { PURCHASE_PAYMENT_METHOD_LABEL } from "../features/financial/position";
import type { LooseExpenseCategory, PurchasePaymentMethod } from "../types";

export type ExpenseCaptureEffect = {
  /** Where the amount lands (assignment/period/stash), in plain Spanish. */
  destination: string;
  /** What the payment method does to caja/adeudos. */
  money: string;
  /** Optional exact details (per-unit cost range for supplies). */
  details: string[];
};

const pesos = (cents: number) => formatMoneyExact(cents / 100);

export function expenseCaptureEffect(input: {
  amount: number;
  category: LooseExpenseCategory;
  simplified: boolean;
  /** Supplies units (decided in this capture when the stash is created). */
  quantity?: number;
  paymentMethod: PurchasePaymentMethod | "";
  /** Economic date of the capture (the form's date). */
  expenseDate?: string;
  /** Position activation instant, when already loaded in the session. */
  activatedAt?: string;
}): ExpenseCaptureEffect | null {
  if (!Number.isFinite(input.amount) || input.amount <= 0) return null;
  const cents = moneyToCents(input.amount);
  const methodName = input.paymentMethod ? PURCHASE_PAYMENT_METHOD_LABEL[input.paymentMethod] : undefined;

  const destination = (() => {
    if (input.simplified) {
      return `Gasto del periodo: ${pesos(cents)} se reconoce en el mes de la fecha económica y no vuelve a contarse al vender.`;
    }
    if (input.category === "supplies" && (input.quantity ?? 0) >= 1) {
      return `Insumos: ${Math.round(input.quantity!)} unidades al almacén — el costo sale por unidad al consumirse, no hoy.`;
    }
    return `Pendiente de asignar: ${pesos(cents)} — al asociarlo a una compra se vuelve costo de inventario; a un pedido, gasto de venta. Mientras tanto queda pendiente y visible.`;
  })();

  const money = (() => {
    switch (input.paymentMethod) {
      case "cash":
        return `Efectivo: salen ${pesos(cents)} de la caja registrada hoy.`;
      case "account":
        return `Cuenta (débito): salen ${pesos(cents)} de la caja registrada hoy.`;
      case "credit_card":
        return `Tarjeta de crédito: aumenta el adeudo de tarjeta en ${pesos(cents)}; la caja no cambia hasta que la pagues.`;
      case "third_party_advance":
        return `Adelanto de tercero: queda como deuda con tercero por ${pesos(cents)}.`;
      default:
        // Unknown is never zero: an unclassified outflow is a pending state.
        return "Sin forma de pago: queda pendiente de clasificar — no cuenta como caja ni como cero hasta que lo clasifiques.";
    }
  })();

  const details: string[] = [];
  // qa-20261218-01 M4: the position only counts outflows from its activation
  // (position.ts onOrAfter). An expense dated BEFORE that day would be
  // announced with a caja/adeudo effect it will never have — say so plainly
  // when the activation is already loaded. Same comparison as the position.
  if (input.activatedAt && input.expenseDate
    && input.expenseDate.slice(0, 10) < input.activatedAt.slice(0, 10)) {
    details.push(
      `La fecha del gasto (${input.expenseDate.slice(0, 10)}) es anterior al inicio de la posición (${input.activatedAt.slice(0, 10)}): este importe no entra en caja ni en adeudos de la posición, que cuenta solo desde esa fecha.`
    );
  }
  if (!input.simplified && input.category === "supplies" && (input.quantity ?? 0) >= 1) {
    const units = Math.round(input.quantity!);
    const unitCents = Math.floor(cents / units);
    const remainder = cents - unitCents * units;
    details.push(remainder > 0
      ? `Costo por unidad: ${formatMoneyExact(unitCents / 100)}–${formatMoneyExact((unitCents + 1) / 100)} (las primeras ${remainder} cargan un centavo más; el total siempre suma exacto).`
      : `Costo por unidad: ${formatMoneyExact(unitCents / 100)}.`);
  }
  if (!methodName && input.paymentMethod === "") {
    details.push("Puedes guardarlo así y clasificarlo después desde «Pendientes de forma de pago».");
  }
  return { destination, money, details };
}
