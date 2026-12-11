const OPERATIONS = new Set(["product", "purchase", "receiving", "order"]);
const STAGES = new Set(["validation", "frontend", "persistence"]);
const ERROR_CODE = /^(?:validation\.(?:product|purchase|receiving|order)\.[a-z_]{1,48}|(?:firestore|functions|storage)\/[a-z-]{1,40}|unknown)$/;

export function isDevelopmentIncidentProject(projectId) {
  return projectId === "store-os-dev";
}

export function isDevelopmentDiagnosticsEnabled(projectId, enabled) {
  return isDevelopmentIncidentProject(projectId) && enabled === true;
}

export function sanitizeIncidentReport(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("invalid incident report");
  const { storeId, operationId, operation, stage, errorCode, appVersion, buildSha, sessionId } = input;
  if (typeof storeId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(storeId)) throw new TypeError("invalid store");
  if (typeof operationId !== "string" || !/^op_[a-f0-9]{16,32}$/.test(operationId)) throw new TypeError("invalid operation id");
  if (!OPERATIONS.has(operation)) throw new TypeError("invalid operation");
  if (!STAGES.has(stage)) throw new TypeError("invalid stage");
  if (typeof errorCode !== "string" || !ERROR_CODE.test(errorCode)) throw new TypeError("invalid error code");
  if (typeof appVersion !== "string" || !/^\d+\.\d+\.\d+$/.test(appVersion)) throw new TypeError("invalid version");
  if (typeof buildSha !== "string" || !/^(?:[a-f0-9]{7,40}|dev|unknown)$/.test(buildSha)) throw new TypeError("invalid build sha");
  if (sessionId !== undefined && (typeof sessionId !== "string" || !/^ses_[a-f0-9]{32}$/.test(sessionId))) throw new TypeError("invalid session id");
  return { schemaVersion: 1, storeId, operationId, operation, ...(sessionId ? { sessionId } : {}), stage, errorCode, appVersion, buildSha };
}

const EVENT_TYPES = new Set([
  "editor_create_opened", "editor_edit_opened", "editor_cancelled", "validation_rejected", "save_attempted", "save_succeeded", "save_rejected",
  "draft_saved", "draft_save_failed", "draft_restored", "line_added", "line_removed", "product_selected", "variant_selected", "size_selected",
  "variant_added", "variant_removed", "size_added", "size_removed", "product_status_selected", "receive_attempted", "receive_succeeded", "receive_rejected",
  "order_create_opened", "order_edit_opened", "order_product_selected", "order_variant_selected", "order_size_selected",
  "order_line_removed", "order_validation_rejected", "order_save_attempted", "order_save_succeeded",
  "order_save_rejected", "order_cancelled", "order_draft_saved", "order_draft_save_failed", "order_draft_restored",
]);
const REASONS = new Set([
  "archived_product", "missing_customer", "missing_tier", "ambiguous_product", "invalid_quantity", "invalid_unit_price", "missing_variant", "missing_size",
  "invalid_amount", "invalid_deposit", "draft_storage_unavailable", "delivery_evidence", "pending_delivery", "payment_evidence", "deposit_correction_reason", "invalid_installment_plan", "incident_evidence", "credit_coverage", "customer_change", "delivery_balance_confirmation", "stale_revision", "already_saved", "server_rejected",
  "missing_name", "invalid_fields", "incomplete_expense", "no_purchase_lines", "purchase_not_receivable", "network_unavailable", "image_upload_failed",
  "merged_product", "missing_sku", "missing_price", "missing_category", "missing_cover", "variant_invalid", "combination_invalid", "held_stock", "sku_conflict", "duplicate_variant_sku",
]);

export function sanitizeOperationalReport(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("invalid report");
  const { storeId, operationId, sessionId, operation, appVersion, buildSha, events } = input;
  if (typeof storeId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(storeId)) throw new TypeError("invalid store");
  if (typeof operationId !== "string" || !/^op_[a-f0-9]{16,32}$/.test(operationId)) throw new TypeError("invalid operation id");
  if (typeof sessionId !== "string" || !/^ses_[a-f0-9]{32}$/.test(sessionId)) throw new TypeError("invalid session id");
  if (!OPERATIONS.has(operation)) throw new TypeError("invalid operation");
  if (typeof appVersion !== "string" || !/^\d+\.\d+\.\d+$/.test(appVersion)) throw new TypeError("invalid version");
  if (typeof buildSha !== "string" || !/^(?:[a-f0-9]{7,40}|dev|unknown)$/.test(buildSha)) throw new TypeError("invalid build sha");
  if (!Array.isArray(events) || events.length < 1 || events.length > 25) throw new TypeError("invalid event batch");
  let previousSequence = 0;
  let previousElapsedMs = 0;
  const sanitizedEvents = events.map((event) => {
    if (!event || typeof event !== "object" || Array.isArray(event) || !EVENT_TYPES.has(event.type)) throw new TypeError("invalid event");
    if (!Number.isSafeInteger(event.sequence) || event.sequence < 1 || event.sequence > 1000 || !Number.isSafeInteger(event.elapsedMs) || event.elapsedMs < 0 || event.elapsedMs > 86_400_000) throw new TypeError("invalid chronology");
    if (event.sequence <= previousSequence || event.elapsedMs < previousElapsedMs) throw new TypeError("non-monotone chronology");
    previousSequence = event.sequence;
    previousElapsedMs = event.elapsedMs;
    const clean = { type: event.type, sequence: event.sequence, elapsedMs: event.elapsedMs };
    if (event.durationMs !== undefined) {
      if (!Number.isSafeInteger(event.durationMs) || event.durationMs < 0 || event.durationMs > 86_400_000) throw new TypeError("invalid duration");
      clean.durationMs = event.durationMs;
    }
    if (event.stage !== undefined) {
      if (!STAGES.has(event.stage)) throw new TypeError("invalid event stage");
      clean.stage = event.stage;
    }
    if (event.errorCode !== undefined) {
      if (typeof event.errorCode !== "string" || !ERROR_CODE.test(event.errorCode)) throw new TypeError("invalid event code");
      clean.errorCode = event.errorCode;
    }
    if (event.reason !== undefined) {
      if (!REASONS.has(event.reason)) throw new TypeError("invalid reason");
      clean.reason = event.reason;
    }
    for (const key of ["productId", "variantId", "sizeId"]) {
      if (event[key] !== undefined) {
        if (typeof event[key] !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(event[key])) throw new TypeError("invalid reference");
        clean[key] = event[key];
      }
    }
    if (event.productStatus !== undefined) {
      if (!["draft", "published", "archived"].includes(event.productStatus)) throw new TypeError("invalid product status");
      clean.productStatus = event.productStatus;
    }
    if (event.attempt !== undefined) {
      if (!Number.isSafeInteger(event.attempt) || event.attempt < 1 || event.attempt > 100) throw new TypeError("invalid attempt");
      clean.attempt = event.attempt;
    }
    return clean;
  });
  return { schemaVersion: 3, storeId, operationId, sessionId, operation, appVersion, buildSha, events: sanitizedEvents };
}
