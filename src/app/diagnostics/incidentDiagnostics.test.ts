import { describe, expect, it } from "vitest";
import {
  createScenarioTimeline,
  filterTimeline,
  sanitizeDiagnosticEvent,
  serializeDiagnosticExport,
  type DiagnosticEvent,
} from "./incidentDiagnostics";
import { isDevDiagnosticsRoute } from "./diagnosticRoute";

const build = { version: "1.32.0", sha: "fb61ae2" };

describe("synthetic incident diagnostics", () => {
  it("reconstructs the #783 recovered-order rejection in sequence", () => {
    const events = createScenarioTimeline("783", build);
    expect(events.map((event) => event.step)).toEqual([
      "product_created",
      "order_draft_saved",
      "order_draft_restored",
      "availability_checked",
      "order_save_rejected",
    ]);
    expect(events[events.length - 1]).toMatchObject({ result: "rejected", errorCode: "ORDER_STOCK_UNAVAILABLE", layer: "backend" });
    expect(events.every((event) => event.evidence === "synthetic" && event.build.sha === build.sha)).toBe(true);
  });

  it("reconstructs the #785 linked color variant rejected before receipt", () => {
    const events = createScenarioTimeline("785", build);
    expect(events.map((event) => event.step)).toEqual([
      "variant_created",
      "purchase_line_linked",
      "color_selected",
      "purchase_draft_saved",
      "purchase_draft_restored",
      "receipt_validated",
      "receipt_rejected",
    ]);
    expect(events[events.length - 1]).toMatchObject({ result: "rejected", errorCode: "PURCHASE_VARIANT_SELECTION_REQUIRED", layer: "frontend" });
  });

  it("filters by the allow-listed scenario, module, and error code", () => {
    const events = [...createScenarioTimeline("783", build), ...createScenarioTimeline("785", build)];
    expect(filterTimeline(events, { scenario: "785", module: "compras", errorCode: "PURCHASE_VARIANT_SELECTION_REQUIRED" }))
      .toHaveLength(1);
  });

  it("exposes the diagnostic route only in development", () => {
    expect(isDevDiagnosticsRoute(true, "/diagnostico-incidentes")).toBe(true);
    expect(isDevDiagnosticsRoute(false, "/diagnostico-incidentes")).toBe(false);
    expect(isDevDiagnosticsRoute(true, "/otra-ruta")).toBe(false);
  });

  it("rejects unexpected fields instead of exporting possible private data", () => {
    const event = createScenarioTimeline("785", build)[0];
    expect(sanitizeDiagnosticEvent({ ...event, customerName: "Ada", ticket: "private" })).toBeNull();
    expect(sanitizeDiagnosticEvent({ ...event, storeId: "real-store-id" })).toBeNull();
  });

  it("rejects malformed values, free text, URLs, and unknown error codes", () => {
    const event = createScenarioTimeline("783", build)[0];
    expect(sanitizeDiagnosticEvent({ ...event, step: "https://example.com/path" })).toBeNull();
    expect(sanitizeDiagnosticEvent({ ...event, errorCode: "customer@example.com" })).toBeNull();
    expect(sanitizeDiagnosticEvent({ ...event, build: { version: "1.0", sha: "a".repeat(80) } })).toBeNull();
    expect(sanitizeDiagnosticEvent({ ...event, step: "order_draft_saved" })).toBeNull();
  });

  it("rejects forged event identity and mixed scenario sequences", () => {
    const event = createScenarioTimeline("783", build)[0];
    expect(sanitizeDiagnosticEvent({ ...event, eventId: "synthetic-785-1", scenarioId: "synthetic-785" })).toBeNull();
    expect(sanitizeDiagnosticEvent({ ...event, sequence: 2, eventId: "synthetic-783-2" })).toBeNull();
  });

  it("fails closed for invalid scenario and build metadata", () => {
    expect(() => createScenarioTimeline("786" as "783", build)).toThrow(/escenario/i);
    expect(() => createScenarioTimeline("783", { version: "1.0", sha: "not-a-sha" })).toThrow(/compilación/i);
  });

  it("exports a bounded sanitized JSON envelope with no store or actor identity", () => {
    const events = createScenarioTimeline("783", build);
    const json = serializeDiagnosticExport(events);
    const parsed = JSON.parse(json) as { schemaVersion: number; events: DiagnosticEvent[] };
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.events).toEqual(events);
    expect(json.length).toBeLessThan(12_000);
    expect(json).not.toMatch(/storeId|actor|customer|ticket|https?:\/\//i);
  });

  it("fails closed for duplicate or over-limit events", () => {
    const event = createScenarioTimeline("783", build)[0];
    expect(() => serializeDiagnosticExport([event, event])).toThrow(/duplicad/i);
    expect(() => serializeDiagnosticExport(Array.from({ length: 41 }, (_, i) => ({
      ...event,
      eventId: `synthetic-783-${i + 1}`,
      sequence: i + 1,
    })))).toThrow(/límite/i);
  });

  it("rejects events exported out of sequence and corrupted evidence", () => {
    const events = createScenarioTimeline("783", build);
    expect(() => serializeDiagnosticExport([events[1], events[0]])).toThrow(/secuencia/i);
    expect(() => serializeDiagnosticExport([{ ...events[0], step: "purchase_line_linked" }])).toThrow(/no permitida/i);
  });

  it("keeps the largest valid combined export under the 12 KB bound", () => {
    const largestBuild = { version: "v".repeat(24), sha: "a".repeat(40) };
    const events = [
      ...createScenarioTimeline("783", largestBuild),
      ...createScenarioTimeline("785", largestBuild),
    ];
    const json = serializeDiagnosticExport(events);
    expect(new TextEncoder().encode(json).byteLength).toBeLessThanOrEqual(12_000);
  });
});
