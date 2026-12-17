import { httpsCallable } from "firebase/functions";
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
 * #883: `deliveredNotPerformed` is the operator-confirmed exception for a
 * cancelled order whose registered deliveries never physically happened. */
export async function releaseCancelledReservation(params: {
  storeId: string;
  orderId: string;
  revision: number;
  deliveredNotPerformed?: boolean;
  confirmed: Array<{ productId: string; variantId?: string; variantSizeId?: string; quantity: number; before?: number }>;
}): Promise<void> {
  await httpsCallable(functionsInstance(), "refundCancelledOrder")({ ...params, action: "releaseReservation" });
}
