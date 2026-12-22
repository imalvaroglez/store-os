import { httpsCallable } from "firebase/functions";
import { functionsInstance } from "./functions";
import type { DeliveryReconciliation, DeliveryReconciliationLine } from "../../types";

/** #886 incremento 2 — la corrección vinculada autorizada. La escritura vive
 * en el callable de confianza (Admin SDK): valida dueña, idempotencia por id,
 * pertenencia del `confirmationId` y emparejamiento de líneas contra la
 * confirmación vinculada, y agrega la entrada + el ajuste financiero en UNA
 * transacción. El cliente nunca escribe `deliveryReconciliations` directo. */
export async function applyDeliveryReconciliationTrusted(params: {
  storeId: string;
  orderId: string;
  confirmationId: string;
  reconciliation: {
    id: string;
    lines: DeliveryReconciliationLine[];
    amountCents: number;
    note: string;
  };
}): Promise<{ changed: boolean; reconciliation: DeliveryReconciliation }> {
  const result = await httpsCallable<
    typeof params,
    { changed: boolean; reconciliation: DeliveryReconciliation }
  >(functionsInstance(), "applyOrderDeliveryReconciliation")(params);
  return result.data;
}
