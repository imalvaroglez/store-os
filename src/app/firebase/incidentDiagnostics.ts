import { httpsCallable } from "firebase/functions";
import { LATEST_RELEASE } from "../../releases/notes";
import { functionsInstance } from "./functions";
import { FIREBASE_DEV_PROJECT_ID } from "./projectIds";

export type IncidentOperation = "product" | "purchase" | "receiving" | "order";
export type IncidentStage = "validation" | "frontend" | "persistence";

export function isDevelopmentIncidentCaptureEnabled(isDev: boolean, projectId: string | undefined, explicitlyEnabled = false): boolean {
  return isDev && projectId === FIREBASE_DEV_PROJECT_ID && explicitlyEnabled;
}

const MAX_DIAGNOSTIC_BATCHES_PER_SESSION = 40;
const diagnosticBatchesBySession = new Map<string, number>();

function canSendDiagnosticBatch(sessionId: string): boolean {
  const sent = diagnosticBatchesBySession.get(sessionId) ?? 0;
  if (sent >= MAX_DIAGNOSTIC_BATCHES_PER_SESSION) return false;
  diagnosticBatchesBySession.set(sessionId, sent + 1);
  return true;
}

export type IncidentContext = {
  operationId: string;
  operation: IncidentOperation;
  storeId: string;
  sessionId?: string;
};

export type OperationalEventType =
  | "editor_create_opened" | "editor_edit_opened" | "editor_cancelled"
  | "order_create_opened" | "order_edit_opened" | "order_product_selected" | "order_variant_selected" | "order_size_selected" | "order_line_removed" | "order_line_closure_pending" | "order_validation_rejected" | "order_save_attempted" | "order_save_succeeded" | "order_save_rejected" | "order_cancelled" | "order_draft_saved" | "order_draft_save_failed" | "order_draft_restored"
  | "validation_rejected" | "save_attempted" | "save_succeeded" | "save_rejected" | "draft_saved" | "draft_save_failed" | "draft_restored"
  | "line_added" | "line_removed" | "product_selected" | "variant_selected" | "size_selected"
  | "variant_added" | "variant_removed" | "size_added" | "size_removed" | "product_status_selected"
  | "receive_attempted" | "receive_succeeded" | "receive_rejected";

export type OperationalEvent = {
  type: OperationalEventType;
  sequence: number;
  elapsedMs: number;
  durationMs?: number;
  reason?: "archived_product" | "missing_customer" | "missing_tier" | "ambiguous_product" | "missing_variant" | "missing_size" | "invalid_quantity" | "invalid_unit_price" | "invalid_amount" | "invalid_deposit" | "draft_storage_unavailable" | "delivery_evidence" | "pending_delivery" | "payment_evidence" | "deposit_correction_reason" | "price_correction_reason" | "cost_correction_reason" | "line_closure_reason" | "invalid_installment_plan" | "incident_evidence" | "credit_coverage" | "customer_change" | "delivery_balance_confirmation" | "cancel_delivery_confirmation" | "stale_revision" | "already_saved" | "server_rejected" | "missing_name" | "invalid_fields" | "incomplete_expense" | "no_purchase_lines" | "purchase_not_receivable" | "network_unavailable" | "image_upload_failed" | "merged_product" | "missing_sku" | "missing_price" | "missing_category" | "missing_cover" | "variant_invalid" | "combination_invalid" | "held_stock" | "sku_conflict" | "duplicate_variant_sku";
  stage?: IncidentStage;
  errorCode?: string;
  productId?: string;
  variantId?: string;
  sizeId?: string;
  productStatus?: "draft" | "published" | "archived";
  attempt?: number;
};

export function createOperationalTracker() {
  const sessionId = `ses_${crypto.randomUUID().replace(/-/g, "")}`;
  const startedAt = typeof performance === "undefined" ? Date.now() : performance.now();
  let sequence = 0;
  return {
    sessionId,
    event(type: OperationalEventType, fields: Omit<OperationalEvent, "type" | "sequence" | "elapsedMs"> = {}): OperationalEvent {
      const now = typeof performance === "undefined" ? Date.now() : performance.now();
      return { type, sequence: ++sequence, elapsedMs: Math.max(0, Math.round(now - startedAt)), ...fields };
    },
  };
}

type IncidentReport = IncidentContext & {
  stage: IncidentStage;
  errorCode: string;
  appVersion: string;
  buildSha: string;
};

const FIREBASE_CODES = new Set([
  "aborted", "already-exists", "cancelled", "deadline-exceeded", "failed-precondition",
  "internal", "invalid-argument", "not-found", "permission-denied", "resource-exhausted",
  "unauthenticated", "unavailable", "unknown", "unauthorized", "retry-limit-exceeded",
  "object-not-found", "bucket-not-found", "quota-exceeded", "invalid-checksum",
]);

export function createIncidentContext(operation: IncidentOperation, storeId: string, sessionId?: string): IncidentContext {
  return { operationId: `op_${crypto.randomUUID().replace(/-/g, "")}`, operation, storeId, ...(sessionId ? { sessionId } : {}) };
}

export function safeIncidentErrorCode(error: unknown, operation: IncidentOperation, stage: IncidentStage): string {
  if (stage === "validation") return `validation.${operation}.invalid_fields`;
  const code = error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : "";
  const [prefix, rawCode] = code.includes("/") ? code.split("/", 2) : ["", code];
  if (!FIREBASE_CODES.has(rawCode)) return "unknown";
  const service = prefix === "functions" || prefix === "storage" ? prefix : "firestore";
  return `${service}/${rawCode}`;
}

export async function reportIncidentFailure(
  context: IncidentContext,
  stage: IncidentStage,
  error: unknown,
): Promise<void> {
  // This is deliberately unavailable to previews and production bundles.
  if (!isDevelopmentIncidentCaptureEnabled(import.meta.env.DEV, import.meta.env.VITE_FIREBASE_PROJECT_ID, import.meta.env.VITE_STORE_OS_DIAGNOSTICS_ENABLED === "true")) return;
  const report: IncidentReport = {
    ...context,
    stage,
    errorCode: safeIncidentErrorCode(error, context.operation, stage),
    appVersion: LATEST_RELEASE.version,
    buildSha: typeof __BUILD_SHA__ !== "undefined" ? __BUILD_SHA__ : "dev",
  };
  if (!canSendDiagnosticBatch(context.sessionId ?? context.operationId)) return;
  try {
    await httpsCallable<IncidentReport, { recorded: boolean }>(functionsInstance(), "recordDevelopmentIncident")(report);
  } catch {
    // Diagnostics never change the result of the business operation.
  }
}

export async function reportOperationalEvents(
  context: IncidentContext,
  sessionId: string,
  events: OperationalEvent[],
): Promise<void> {
  if (!isDevelopmentIncidentCaptureEnabled(import.meta.env.DEV, import.meta.env.VITE_FIREBASE_PROJECT_ID, import.meta.env.VITE_STORE_OS_DIAGNOSTICS_ENABLED === "true") || events.length === 0 || !canSendDiagnosticBatch(sessionId)) return;
  const report = {
    ...context,
    sessionId,
    appVersion: LATEST_RELEASE.version,
    buildSha: typeof __BUILD_SHA__ !== "undefined" ? __BUILD_SHA__ : "dev",
    events: events.slice(0, 25),
  };
  try {
    await httpsCallable(functionsInstance(), "recordDevelopmentOperationalEvents")(report);
  } catch {
    // Diagnostics never change the result of the business operation.
  }
}
