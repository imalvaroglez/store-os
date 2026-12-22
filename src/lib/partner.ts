import type { Customer, Order } from "../types";
import { agreedCommissionCents } from "../../functions/src/creditMath.mjs";
import { orderItems } from "./orders";

export const segmentLabels = { regular: "Regular", entrepreneur: "Emprendedora", partner: "Partner" };
export const segmentOptions = (Object.keys(segmentLabels) as Array<keyof typeof segmentLabels>)
  .map(value => ({ value, label: segmentLabels[value] }));

export const rateError = "Escribe un porcentaje de 0 a 100 con hasta 6 decimales.";

export function parsePartnerPercent(text: string): number | undefined {
  const match = /^(\d{1,3})(?:[.,](\d{1,6}))?$/.exec(text.trim());
  if (!match) return undefined;
  const micros = Number(match[1]) * 1000000 + Number((match[2] ?? "").padEnd(6, "0"));
  return micros <= 100000000 ? micros : undefined;
}

export function partnerPercentText(micros?: number): string {
  if (micros == null || !Number.isSafeInteger(micros) || micros < 0 || micros > 100000000) return "";
  return (micros / 1000000).toFixed(6).replace(/\.?0+$/, "");
}

// M1 (UX #923): porcentaje fuera de rango nunca se renderiza como «%» vacío.
export function partnerPercentLabel(micros?: number): string {
  const text = partnerPercentText(micros);
  return text ? `${text}%` : "por verificar";
}

export function orderSegment(order: Order, current?: Customer): keyof typeof segmentLabels {
  if (order.partner) return "partner";
  return current?.segment === "entrepreneur" ? "entrepreneur" : "regular";
}

export function editableQuote(order: Partial<Order>) {
  return (order.orderStatus === "asked" || order.orderStatus === "quoted") && !order.deposit
    && order.paymentsReceivedCents === undefined && !order.creditLedger && !order.deliveries && !order.incidents;
}

export function partnerEditError(previous: Order | undefined, next: Order): string | undefined {
  if (!previous?.partner && !next.partner) return;
  if (next.deposit) return "Registra el anticipo en Cobros después de confirmar el pedido.";
  agreedCommissionCents(next);
  if (!previous) return;
  if (previous.customerId === next.customerId && !!previous.partner !== !!next.partner) {
    return "Conserva la condición de partner acordada en este pedido.";
  }
  if (editableQuote(previous)) return;
  if (previous.customerId !== next.customerId || previous.partner?.percentMicros !== next.partner?.percentMicros
    || JSON.stringify(orderItems(previous)) !== JSON.stringify(orderItems(next))
    || next.orderStatus === "asked" || next.orderStatus === "quoted") {
    return "El acuerdo del partner ya está confirmado. Cambiar cliente, comisión o piezas requiere una corrección autorizada.";
  }
}
