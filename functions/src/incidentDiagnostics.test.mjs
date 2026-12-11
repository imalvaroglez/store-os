import { describe, expect, it } from "vitest";
import { isDevelopmentIncidentProject, isDevelopmentDiagnosticsEnabled, sanitizeIncidentReport, sanitizeOperationalReport } from "./incidentDiagnosticsSchema.mjs";

const valid = {
  storeId: "store_opaque_1",
  operationId: "op_0123456789abcdef",
  operation: "receiving",
  stage: "persistence",
  errorCode: "firestore/unavailable",
  appVersion: "1.32.0",
  buildSha: "abcdef123456",
};

describe("sanitizeIncidentReport", () => {
  it("fails closed outside the dev project", () => {
    expect(isDevelopmentIncidentProject("store-os-dev")).toBe(true);
    expect(isDevelopmentIncidentProject("store-os-f7cf8")).toBe(false);
    expect(isDevelopmentIncidentProject(undefined)).toBe(false);
  });

  it("requires the explicit server-side diagnostics switch even in dev", () => {
    expect(isDevelopmentDiagnosticsEnabled("store-os-dev", true)).toBe(true);
    expect(isDevelopmentDiagnosticsEnabled("store-os-dev", false)).toBe(false);
    expect(isDevelopmentDiagnosticsEnabled("store-os-f7cf8", true)).toBe(false);
    expect(isDevelopmentDiagnosticsEnabled("store-os-dev", undefined)).toBe(false);
  });

  it("accepts only the bounded allowlist and derives a log-safe event", () => {
    expect(sanitizeIncidentReport({ ...valid, customerName: "PII", amount: 1234 })).toEqual({
      schemaVersion: 1,
      storeId: valid.storeId,
      operationId: valid.operationId,
      operation: valid.operation,
      stage: valid.stage,
      errorCode: valid.errorCode,
      appVersion: valid.appVersion,
      buildSha: valid.buildSha,
    });
  });
  it("preserves the optional operator session correlation identifier", () => {
    expect(sanitizeIncidentReport({ ...valid, sessionId: `ses_${"b".repeat(32)}` }).sessionId).toBe(`ses_${"b".repeat(32)}`);
  });

  it.each([
    [{ ...valid, storeId: "../other" }],
    [{ ...valid, operation: "payment" }],
    [{ ...valid, stage: "raw-message" }],
    [{ ...valid, errorCode: "arbitrary customer text" }],
    [{ ...valid, buildSha: "not a sha" }],
    [{ ...valid, sessionId: "operator-email@example.com" }],
  ])("rejects invalid or unbounded values", (report) => {
    expect(() => sanitizeIncidentReport(report)).toThrow();
  });
});

describe("sanitizeOperationalReport", () => {
  const validOperational = {
    storeId: "store_opaque_1", operationId: "op_0123456789abcdef", sessionId: `ses_${"a".repeat(32)}`, operation: "order",
    appVersion: "1.32.0", buildSha: "abcdef123456",
    events: [{ type: "order_validation_rejected", sequence: 1, elapsedMs: 800, reason: "archived_product", productId: "p_1", variantId: "v_1", productStatus: "archived" }],
  };
  it("keeps only safe fields while retaining chronology and archived-product reason", () => {
    expect(sanitizeOperationalReport({ ...validOperational, events: [{ ...validOperational.events[0], customerName: "private", notes: "private", amount: 90 }] })).toEqual({
      schemaVersion: 3, storeId: validOperational.storeId, operationId: validOperational.operationId, operation: "order",
      sessionId: validOperational.sessionId, appVersion: validOperational.appVersion, buildSha: validOperational.buildSha,
      events: validOperational.events,
    });
  });
  it("accepts normalized cross-module persistence outcomes and strips free text", () => {
    const event = {
      type: "save_rejected", sequence: 2, elapsedMs: 1200, durationMs: 380, stage: "persistence",
      errorCode: "firestore/unavailable", reason: "network_unavailable", notes: "private text",
    };
    expect(sanitizeOperationalReport({ ...validOperational, operation: "purchase", events: [event] }))
      .toMatchObject({ operation: "purchase", events: [{ type: "save_rejected", sequence: 2, elapsedMs: 1200, durationMs: 380, stage: "persistence", errorCode: "firestore/unavailable", reason: "network_unavailable" }] });
  });
  it.each([
    [{ ...validOperational.events[0], sequence: 1 }, { ...validOperational.events[0], sequence: 1, elapsedMs: 900 }],
    [{ ...validOperational.events[0], sequence: 2 }, { ...validOperational.events[0], sequence: 1, elapsedMs: 900 }],
    [{ ...validOperational.events[0], sequence: 1, elapsedMs: 900 }, { ...validOperational.events[0], sequence: 2, elapsedMs: 899 }],
  ])("rejects operational batches with non-monotone event chronology", (events) => {
    expect(() => sanitizeOperationalReport({ ...validOperational, events })).toThrow();
  });

  it.each([
    { events: [{ ...validOperational.events[0], reason: "clienta: Fer" }] },
    { events: [{ ...validOperational.events[0], elapsedMs: -1 }] },
    { events: [{ ...validOperational.events[0], productId: "name with spaces" }] },
    { events: Array.from({ length: 26 }, (_, i) => ({ type: "order_create_opened", sequence: i + 1, elapsedMs: i })) },
  ])("rejects invalid or oversized operational data", (override) => {
    expect(() => sanitizeOperationalReport({ ...validOperational, ...override })).toThrow();
  });
});
