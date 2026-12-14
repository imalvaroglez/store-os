// #524: trusted point-of-sale operations. The Firestore rules deny EVERY
// client write to pointEntries/pointOperations (the Admin SDK bypasses rules
// via IAM), so the first-surtido conversion goes through the
// convertOrderToFirstSurtido callable. The callable authenticates the
// caller, resolves membership and re-validates the order inside its own
// transaction; this module is the typed client (creditFunctions idiom).
import { httpsCallable } from "firebase/functions";
import { functionsInstance } from "./functions";
import type { PointOfSale } from "../../types";

export type PointRename = { storeId: string; pointId: string; expectedName: string; name: string };

// Refusals the callable explains in Spanish and the operator can act on.
const EXPLAINED_REFUSALS = new Set([
  "functions/already-exists", "functions/aborted", "functions/permission-denied",
  "functions/not-found", "functions/failed-precondition", "functions/invalid-argument",
]);

/** The reason to show next to the name: the callable's own when it gave one.
 * #611: the Functions SDK appends the HTTP status to the server's message
 * ("No tienes acceso… [403]") and, without one, writes the code's own name
 * ("not-found") — neither belongs on screen. Strip the suffix; a message that
 * is only the code's name gets the screen's own generic text. */
export function pointIdentityRefusal(error: unknown, fallback: string): string {
  if (error instanceof PointNameTakenError) return error.message;
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  if (typeof code !== "string" || !EXPLAINED_REFUSALS.has(code) || typeof message !== "string") return fallback;
  const bareCode = code.replace(/^functions\//, "");
  const reason = message.replace(/\s*\[\d+\]\s*$/, "").trim();
  return reason && reason !== bareCode ? reason : fallback;
}

export class PointNameTakenError extends Error {
  // #670: carries the holder's name when the callable gave it (message
  // already stripped of the HTTP status suffix), else the generic refusal.
  constructor(message?: string) {
    super(message || "Ya existe un punto activo con ese nombre.");
  }
}

type PointIdentityInput = ({ action: "rename" } & PointRename) | {
  action: "create";
  storeId: string;
  pointId: string;
  name: string;
  priceTierId?: string;
} | {
  /** #670: keeps the point's own name; only revalidates its uniqueness. */
  action: "reactivate";
  storeId: string;
  pointId: string;
};

export async function savePointIdentityTrusted(input: PointIdentityInput): Promise<PointOfSale | null> {
  const call = httpsCallable<PointIdentityInput, PointOfSale | null>(functionsInstance(), "savePointIdentity");
  try {
    return (await call(input)).data;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "functions/already-exists") {
      const { message } = error as { message?: unknown };
      const reason = typeof message === "string" ? message.replace(/\s*\[\d+\]\s*$/, "").trim() : "";
      throw new PointNameTakenError(reason && reason !== "already-exists" ? reason : undefined);
    }
    throw error;
  }
}


export interface ConvertOrderParams {
  storeId: string;
  pointId: string;
  orderId: string;
  /** Physical delivery date (YYYY-MM-DD) the pieces entered the point. */
  physicalDate: string;
  intentId: string;
  /** #568 (PO 28-nov): required when the order carries a delivery ledger —
   * Fer's explicit confirmation that every piece stayed at the point. */
  piecesStayedAtPoint?: boolean;
}

export interface ConvertOrderResult {
  converted: boolean;
  alreadyConverted?: boolean;
  entryCount?: number;
  units?: number;
  pointId?: string;
}

export async function convertOrderTrusted(params: ConvertOrderParams): Promise<ConvertOrderResult> {
  const call = httpsCallable<ConvertOrderParams, ConvertOrderResult>(functionsInstance(), "convertOrderToFirstSurtido");
  const res = await call(params);
  return res.data;
}

export type ExpectedPointAllocation = { entryId: string; quantity: number };

export interface RegisterPointCutParams {
  storeId: string;
  pointId: string;
  intentId: string;
  effectiveDate: string;
  commissionRate: number;
  observations?: string;
  expectedWriteOffAllocations: Array<{ lineIndex: number; allocations: ExpectedPointAllocation[] }>;
  expectedSaleAllocations: Array<{ lineIndex: number; allocations: ExpectedPointAllocation[] }>;
  commissionRateDecimal?: string;
  /** #461: lines/write-offs carry the exact color×talla combination they
   * moved — consumption targets entries of THAT combination only. */
  lines: Array<{ productId: string; variantId?: string; variantSizeId?: string; markedPriceCents: number; soldQty: number }>;
  writeOffs: Array<{ productId: string; variantId?: string; variantSizeId?: string; qty: number; reason: string }>;
}

export interface RegisterPointCutResult {
  registered: boolean;
  alreadyRegistered?: boolean;
  intentMismatch?: boolean;
  existingOperation?: { id: string; units: number };
  corteId?: string;
  totals?: RegisterPointCutParams extends never ? never : Record<string, unknown>;
}

export type PointOperationIntentKind = "cut" | "withdraw";
export interface PointOperationIntent<TPayload extends object = Record<string, unknown>> {
  storeId: string;
  pointId: string;
  ownerUid: string;
  kind: PointOperationIntentKind;
  intentId: string;
  payload: TPayload;
  updatedAt?: unknown;
}
export async function managePointOperationIntentTrusted<TPayload extends object = Record<string, unknown>>(
  input: { action: "save"; storeId: string; pointId: string; kind: PointOperationIntentKind; payload: TPayload } |
    { action: "load"; storeId: string; pointId: string; kind: PointOperationIntentKind } |
    { action: "clear"; storeId: string; pointId: string; kind: PointOperationIntentKind; intentId: string }
): Promise<{ saved?: true; cleared?: true; intent?: PointOperationIntent<TPayload> | null }> {
  const call = httpsCallable(functionsInstance(), "managePointOperationIntent");
  const res = await call(input);
  return res.data as { saved?: true; cleared?: true; intent?: PointOperationIntent<TPayload> | null };
}

export async function registerPointCutTrusted(params: RegisterPointCutParams): Promise<RegisterPointCutResult> {
  const call = httpsCallable<RegisterPointCutParams, RegisterPointCutResult>(functionsInstance(), "registerPointCut");
  const res = await call(params);
  return res.data;
}

export interface RegisterPointCutPaymentParams {
  storeId: string;
  pointId: string;
  corteId: string;
  intentId: string;
  /** Real amount received in integer cents; omission records the full remainder. */
  amountCents?: number;
  method: "cash" | "transfer";
  date: string;
}

export interface RegisterPointCutPaymentResult {
  registered: boolean;
  alreadyRegistered?: boolean;
  amountCents?: number;
  remainingDueCents?: number;
  date?: string;
  method?: string;
}

export async function registerPointCutPaymentTrusted(params: RegisterPointCutPaymentParams): Promise<RegisterPointCutPaymentResult> {
  const call = httpsCallable<RegisterPointCutPaymentParams, RegisterPointCutPaymentResult>(functionsInstance(), "registerPointCutPayment");
  const res = await call(params);
  return res.data;
}

export async function refundPointCutCreditTrusted(params: RefundPointCutCreditParams) {
  const call = httpsCallable<RefundPointCutCreditParams, { registered: boolean; alreadyRegistered?: boolean; amountCents?: number; remainingCreditCents?: number }>(functionsInstance(), "refundPointCutCredit");
  return (await call(params)).data;
}

export async function applyPointCutCreditTrusted(params: ApplyPointCutCreditParams) {
  const call = httpsCallable<ApplyPointCutCreditParams, { applied: boolean; alreadyApplied?: boolean; amountCents?: number; sourceCreditCents?: number; targetDueCents?: number }>(functionsInstance(), "applyPointCutCredit");
  return (await call(params)).data;
}

export interface ApplyPendingPointCutAdjustmentParams {
  storeId: string;
  pointId: string;
  sourceOperationId: string;
  intentId: string;
  date: string;
}

export async function applyPendingPointCutAdjustmentTrusted(params: ApplyPendingPointCutAdjustmentParams) {
  const call = httpsCallable<ApplyPendingPointCutAdjustmentParams, { applied: boolean; alreadyApplied?: boolean; adjustmentId: string; date?: string }>(functionsInstance(), "applyPendingPointCutAdjustment");
  return (await call(params)).data;
}

export interface RefundPointCutCreditParams {
  storeId: string;
  pointId: string;
  corteId: string;
  intentId: string;
  amountCents: number;
  date: string;
  method: "cash" | "transfer";
  motive: string;
}

export interface ApplyPointCutCreditParams {
  storeId: string;
  pointId: string;
  sourceCorteId: string;
  targetCorteId: string;
  intentId: string;
  amountCents: number;
  date: string;
}

export interface AnnulPointCutParams {
  storeId: string;
  pointId: string;
  corteId: string;
  intentId: string;
  motive: string;
}

export interface AnnulPointCutResult {
  registered: boolean;
  alreadyRegistered?: boolean;
  financialAdjustmentPending?: boolean;
  adjustmentId?: string;
}

export async function annulPointCutTrusted(params: AnnulPointCutParams): Promise<AnnulPointCutResult> {
  const call = httpsCallable<AnnulPointCutParams, AnnulPointCutResult>(functionsInstance(), "annulPointCut");
  const res = await call(params);
  return res.data;
}

export interface CorrectPointCutParams {
  storeId: string;
  pointId: string;
  corteId: string;
  intentId: string;
  motive: string;
  observations?: string;
  commissionRate?: number;
  commissionRateDecimal?: string;
  lines: Array<{ productId: string; variantId?: string; variantSizeId?: string; markedPriceCents: number; soldQty: number }>;
  writeOffs: Array<{ productId: string; variantId?: string; variantSizeId?: string; qty: number; reason: string }>;
}

export interface CorrectPointCutResult {
  corrected: boolean;
  alreadyApplied?: boolean;
  corteId?: string;
  totals?: Record<string, unknown>;
}

export async function correctPointCutTrusted(params: CorrectPointCutParams): Promise<CorrectPointCutResult> {
  const call = httpsCallable<CorrectPointCutParams, CorrectPointCutResult>(functionsInstance(), "correctPointCut");
  const res = await call(params);
  return res.data;
}

export interface StockPointLine {
  productId: string;
  variantId?: string;
  /** #461: the exact color×talla combination the line surts; the callable
   * moves only that combination's shelf and the entry keeps its identity. */
  variantSizeId?: string;
  qty: number;
  markedPriceCents: number;
  unitCostCents?: number;
}

export interface StockPointResult {
  stocked: boolean;
  alreadyStocked?: boolean;
  entryCount?: number;
  units?: number;
}

export async function stockPointTrusted(params: {
  storeId: string;
  pointId: string;
  intentId: string;
  physicalDate: string;
  lines: StockPointLine[];
}): Promise<StockPointResult> {
  const call = httpsCallable<Parameters<typeof stockPointTrusted>[0], StockPointResult>(functionsInstance(), "stockPointFromWarehouse");
  const res = await call(params);
  return res.data;
}

export type CorrectPointStockingChange = {
  entryId: string;
  expected: { quantity: number; variantId?: string | null; variantSizeId?: string | null; markedPriceCents: number };
  after: { quantity: number; variantId?: string | null; variantSizeId?: string | null; markedPriceCents: number };
};

export type CorrectPointStockingParams = {
  storeId: string;
  pointId: string;
  originalOperationId: string;
  intentId: string;
  motive: string;
  changes: CorrectPointStockingChange[];
};

export type CorrectPointStockingResult = {
  corrected: boolean;
  alreadyApplied?: boolean;
  operationId?: string;
};

export async function correctPointStockingTrusted(params: CorrectPointStockingParams): Promise<CorrectPointStockingResult> {
  const call = httpsCallable<CorrectPointStockingParams, CorrectPointStockingResult>(functionsInstance(), "correctPointStocking");
  return (await call(params)).data;
}

export interface WithdrawLine {
  productId: string;
  variantId?: string;
  /** #461: the exact combination the returned pieces belong to; absent =
   * color-only (or plain) pieces returning to their own shelf. */
  variantSizeId?: string;
  qty: number;
}

export interface WithdrawResult {
  withdrawn: boolean;
  alreadyWithdrawn?: boolean;
  intentMismatch?: boolean;
  existingOperation?: { id: string; units: number };
  units?: number;
}

export interface WithdrawFromPointParams {
  storeId: string;
  pointId: string;
  intentId: string;
  /** #672: the withdrawal's own physical date (YYYY-MM-DD), same convention
   * as the surtido — a confirmed withdrawal needs its effective date to stay
   * correctable later. */
  physicalDate: string;
  lines: WithdrawLine[];
  expectedAllocations: ExpectedPointAllocation[];
}

export async function withdrawFromPointTrusted(params: WithdrawFromPointParams): Promise<WithdrawResult> {
  const call = httpsCallable<Parameters<typeof withdrawFromPointTrusted>[0], WithdrawResult>(functionsInstance(), "withdrawFromPoint");
  const res = await call(params);
  return res.data;
}

// #524 Exhibidores tab: same trusted-callable contract as the stock moves —
// the registry is evidence, so the client never writes pointExhibitors.

export interface DeliverExhibitorLine {
  name: string;
  quantity: number;
  /** Absent = pending valuation, confirmable later on the same record. */
  unitCostCents?: number;
}

export interface DeliverExhibitorsResult {
  delivered: boolean;
  alreadyDelivered?: boolean;
  pieces?: number;
}

export async function deliverExhibitorsTrusted(params: {
  storeId: string;
  pointId: string;
  intentId: string;
  physicalDate: string;
  opening: boolean;
  lines: DeliverExhibitorLine[];
}): Promise<DeliverExhibitorsResult> {
  const call = httpsCallable<Parameters<typeof deliverExhibitorsTrusted>[0], DeliverExhibitorsResult>(functionsInstance(), "deliverPointExhibitors");
  const res = await call(params);
  return res.data;
}

export interface ConfirmExhibitorCostResult {
  confirmed?: number;
  alreadyConfirmed?: number;
}

export async function confirmExhibitorCostTrusted(params: {
  storeId: string;
  pointId: string;
  items: Array<{ exhibitorId: string; unitCostCents: number }>;
}): Promise<ConfirmExhibitorCostResult> {
  const call = httpsCallable<Parameters<typeof confirmExhibitorCostTrusted>[0], ConfirmExhibitorCostResult>(functionsInstance(), "confirmPointExhibitorCost");
  const res = await call(params);
  return res.data;
}

export interface WithdrawExhibitorLine {
  deliveryId: string;
  lineIndex: number;
  quantity: number;
}

export interface WithdrawExhibitorsResult {
  withdrawn: boolean;
  alreadyWithdrawn?: boolean;
  pieces?: number;
}

export async function withdrawExhibitorsTrusted(params: {
  storeId: string;
  pointId: string;
  intentId: string;
  physicalDate: string;
  lines: WithdrawExhibitorLine[];
}): Promise<WithdrawExhibitorsResult> {
  const call = httpsCallable<Parameters<typeof withdrawExhibitorsTrusted>[0], WithdrawExhibitorsResult>(functionsInstance(), "withdrawPointExhibitors");
  const res = await call(params);
  return res.data;
}

// #670 — the point's lifecycle: deactivation is a server decision over the
// point's own evidence (five balances), and reactivation revalidates the
// active-name uniqueness the same way a create does.
export type PointDeactivationBlocker =
  | { kind: "merchandise"; entryId: string; remainingUnits: number; productName?: string }
  | { kind: "exhibitors"; pieceId: string; name?: string }
  | { kind: "receivable"; corteId: string; dueCents: number }
  | { kind: "credit"; corteId: string; creditCents: number }
  | { kind: "pendingAdjustment"; operationId: string; sourcePeriod?: string };

export type PointConfigurationResult =
  | { active: boolean; blockers: PointDeactivationBlocker[] }
  | { deactivated: boolean; pointId: string; deactivatedAt: string };

export async function configurePointCall(action: "status" | "deactivate", storeId: string, pointId: string): Promise<PointConfigurationResult> {
  const call = httpsCallable<{ action: string; storeId: string; pointId: string }, PointConfigurationResult>(
    functionsInstance(), "configurePoint",
  );
  return (await call({ action, storeId, pointId })).data;
}

export async function reactivatePointTrusted(storeId: string, pointId: string): Promise<PointOfSale | null> {
  return savePointIdentityTrusted({ action: "reactivate", storeId, pointId });
}

// #672 — correction of a confirmed withdrawal: a linked adjustment that
// reverts the ORIGINAL's own allocations back to the point. The client
// wrapper only transports the operator's request; eligibility stays a
// server-side transaction decision.
export interface CorrectWithdrawFromPointParams {
  storeId: string;
  pointId: string;
  intentId: string;
  /** The confirmed retiro being corrected. */
  operationId: string;
  motive: string;
  observations?: string;
}

export interface CorrectWithdrawFromPointResult {
  corrected: boolean;
  alreadyCorrected?: boolean;
  units?: number;
}

export async function correctWithdrawFromPointTrusted(params: CorrectWithdrawFromPointParams): Promise<CorrectWithdrawFromPointResult> {
  const call = httpsCallable<CorrectWithdrawFromPointParams, CorrectWithdrawFromPointResult>(functionsInstance(), "correctWithdrawFromPoint");
  return (await call(params)).data;
}
