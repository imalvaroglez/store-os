import { describe, expect, it } from "vitest";
import { createIncidentContext, createOperationalTracker, isDevelopmentIncidentCaptureEnabled, safeIncidentErrorCode } from "./incidentDiagnostics";

describe("development incident diagnostics", () => {
  it("only enables client capture in a dev build pointed at store-os-dev", () => {
    expect(isDevelopmentIncidentCaptureEnabled(true, "store-os-dev", true)).toBe(true);
    expect(isDevelopmentIncidentCaptureEnabled(true, "store-os-dev", false)).toBe(false);
    expect(isDevelopmentIncidentCaptureEnabled(true, "store-os-dev")).toBe(false);
    expect(isDevelopmentIncidentCaptureEnabled(false, "store-os-dev")).toBe(false);
    expect(isDevelopmentIncidentCaptureEnabled(true, "store-os-f7cf8")).toBe(false);
  });

  it("creates a correlation id without including business data", () => {
    const context = createIncidentContext("receiving", "store_olivia");
    expect(context).toMatchObject({ operation: "receiving", storeId: "store_olivia" });
    expect(context.operationId).toMatch(/^op_[a-f0-9]{32}$/);
    expect(JSON.stringify(context)).not.toMatch(/name|price|quantity|customer/i);
  });

  it("reduces errors to stable codes and never forwards messages", () => {
    expect(safeIncidentErrorCode(Object.assign(new Error("Customer Ada at $40"), { code: "firestore/unavailable" }), "product", "persistence"))
      .toBe("firestore/unavailable");
    expect(safeIncidentErrorCode(Object.assign(new Error("sensitive URL"), { code: "storage/unauthorized" }), "product", "frontend"))
      .toBe("storage/unauthorized");
    expect(safeIncidentErrorCode(Object.assign(new Error("secret"), { code: "unexpected/path" }), "order", "frontend"))
      .toBe("unknown");
    expect(safeIncidentErrorCode(new Error("invalid item name"), "purchase", "validation"))
      .toBe("validation.purchase.invalid_fields");
  });

  it("creates one pseudonymous session chronology across operational modules", () => {
    const tracker = createOperationalTracker();
    const opened = tracker.event("editor_create_opened");
    const rejected = tracker.event("validation_rejected", {
      reason: "missing_name",
      stage: "validation",
      errorCode: "validation.product.missing_name",
    });
    expect(tracker.sessionId).toMatch(/^ses_[a-f0-9]{32}$/);
    expect(rejected.sequence).toBe(opened.sequence + 1);
    expect(rejected.elapsedMs).toBeGreaterThanOrEqual(opened.elapsedMs);
    expect(rejected).toMatchObject({ stage: "validation", errorCode: "validation.product.missing_name" });
  });
});
