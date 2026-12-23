import { httpsCallable } from "firebase/functions";
import type { Order } from "../../types";
import { functionsInstance } from "./functions";

export type CancelledRefundParams = {
  storeId: string;
  orderId: string;
  paymentId: string;
  amountCents: number;
  method: "cash" | "transfer";
  date: string;
  note: string;
};

/** The server rechecks owner access and available money in one fresh transaction. */
export async function refundCancelledOrderTrusted(params: CancelledRefundParams): Promise<void> {
  const call = httpsCallable<CancelledRefundParams, { paymentId: string; alreadyRegistered: boolean }>(
    functionsInstance(),
    "refundCancelledOrder",
  );
  await call(params);
}

/** A separate physical confirmation, never part of a money request.
 * #883: releases only the still-PENDING units, without waiting for the
 * refund; deliveries are never touched. */
export async function releaseCancelledReservation(params: {
  storeId: string;
  orderId: string;
  revision: number;
  confirmed: Array<{ productId: string; variantId?: string; variantSizeId?: string; quantity: number; before?: number }>;
}): Promise<void> {
  await httpsCallable(functionsInstance(), "refundCancelledOrder")({ ...params, action: "releaseReservation" });
}

/** #887: what a trusted release WOULD do, derived from the same fresh reads
 * and the same pending-dimension math — per-dimension pending lines, the
 * fresh shelf `before`, the projected `after`, the order revision the caller
 * must present, and any eligibility blockers. Strictly read-only: no witness,
 * no shelf delta, no revision bump. Blocked state never carries a `plan`;
 * unknown/ambiguous state fails closed with a precise reason. */
export type ReservationReleasePreview = {
  action: "previewReservation";
  storeId: string;
  orderId: string;
  revision: number | null;
  pending: Array<{ productId: string; variantId?: string; variantSizeId?: string; quantity: number }>;
  blockers: string[];
  eligible?: boolean;
  wouldWrite?: boolean;
  plan?: Array<{ productId: string; variantId?: string; variantSizeId?: string; quantity: number; before: number; after: number }>;
  alreadyReleased?: boolean;
  reservationRelease?: Order["reservationRelease"];
};

export async function previewCancelledReservation(params: {
  storeId: string;
  orderId: string;
}): Promise<ReservationReleasePreview> {
  const call = httpsCallable<{ storeId: string; orderId: string; action: string }, ReservationReleasePreview>(
    functionsInstance(),
    "refundCancelledOrder",
  );
  const result = await call({ ...params, action: "previewReservation" });
  return result.data;
}

/** #883 lado servidor — completa las liberaciones de reservas de pedidos
 * cancelados que la vía client-side (best-effort) no logró. El `before` se
 * lee SIEMPRE fresco dentro de la transacción del servidor; las dimensiones
 * ambiguas se saltan y se reportan como excepciones, nunca se incrementan
 * especulativamente. Idempotente: el testigo reservationRelease es la llave
 * de unicidad. Solo dueña del store o admin de plataforma. */
export type ReservationReconciliationLine = {
  productId: string; variantId?: string; variantSizeId?: string;
  quantity: number; before: number; after: number;
};
export type ReservationReconciliationResult = {
  action: "reconcile";
  storeId: string;
  scanned: number;
  released: Array<{ orderId: string; lines: ReservationReconciliationLine[] }>;
  skipped: Array<{ orderId: string; reason: string }>;
  exceptions: Array<{ orderId: string; reasons: string[] }>;
};

export async function reconcileCancelledReservations(storeId: string): Promise<ReservationReconciliationResult> {
  const call = httpsCallable<{ storeId: string; action: string }, ReservationReconciliationResult>(
    functionsInstance(),
    "refundCancelledOrder",
  );
  const result = await call({ storeId, action: "reconcile" });
  return result.data;
}
