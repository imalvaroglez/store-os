// #654 — unit contract for the statementImports temporary area.
import { describe, expect, it } from "vitest";
import { parseStatementCsv, type StatementScope } from "./statementImport";
import {
  buildDraftImport,
  canConfirmImport,
  canDeleteImport,
  confirmImport,
  statementImportId,
} from "./statementImportStore";

const scope: StatementScope = { accountId: "card-olivia", period: "2026-12" };

const VALID_CSV = [
  "fecha,descripcion,referencia,monto",
  "2026-12-02,Venta terminal,REF-1,1500.00",
  "2026-12-05,Comisión banco,REF-2,-58.30",
].join("\n");

const BROKEN_CSV = [
  "fecha,descripcion,referencia,monto",
  "2026-12-02,Venta terminal,REF-1,1500.00",
  "2026-12-05,Fecha de otro periodo,REF-2,-58.30".replace("2026-12-05", "2026-11-30"),
].join("\n");

function draft(parseInput = VALID_CSV) {
  return buildDraftImport({
    storeId: "s1",
    uid: "u1",
    now: "2026-12-14T12:00:00-06:00",
    fileName: "dic.csv",
    csvText: parseInput,
    scope,
    parse: parseStatementCsv(parseInput, scope),
  });
}

describe("statementImports draft", () => {
  it("derives a deterministic id from store + file fingerprint (retries dedupe)", () => {
    const a = draft();
    const again = draft();
    expect(a.id).toBe(again.id);
    expect(a.id).toBe(statementImportId("s1", a.fileFingerprint));
    expect(a.id.startsWith("s1__")).toBe(true);
  });

  it("stores exact totals that reconcile to the cent with its lines", () => {
    const doc = draft();
    expect(doc.totals).toEqual({ chargesCents: 5830, depositsCents: 150000, netCents: 144170 });
    expect(doc.totals.netCents).toBe(doc.totals.depositsCents - doc.totals.chargesCents);
  });

  it("keeps a failed read as a named-error draft, never as zero", () => {
    const doc = draft(BROKEN_CSV);
    expect(doc.status).toBe("borrador");
    expect(doc.lines).toHaveLength(0);
    expect(doc.parseErrors.length).toBeGreaterThan(0);
    expect(doc.parseErrors[0]).toContain("fuera del periodo");
    expect(doc.totals).toEqual({ chargesCents: 0, depositsCents: 0, netCents: 0 });
    expect(canConfirmImport(doc)).toBe(false);
  });
});

describe("confirmation and retention", () => {
  it("confirmation stamps who/when and changes nothing else", () => {
    const doc = draft();
    const confirmed = confirmImport(doc, "u1", "2026-12-14T13:00:00-06:00");
    expect(confirmed.status).toBe("confirmada");
    expect(confirmed.confirmedBy).toBe("u1");
    expect(confirmed.confirmedAt).toBe("2026-12-14T13:00:00-06:00");
    expect(confirmed.lines).toEqual(doc.lines);
    expect(confirmed.totals).toEqual(doc.totals);
    expect(confirmed.fileFingerprint).toBe(doc.fileFingerprint);
  });

  it("rejects confirming an already confirmed import (append-only evidence)", () => {
    const confirmed = confirmImport(draft(), "u1", "2026-12-14T13:00:00-06:00");
    expect(() => confirmImport(confirmed, "u1", "2026-12-14T14:00:00-06:00")).toThrow();
  });

  it("only drafts are deletable temporary material", () => {
    expect(canDeleteImport(draft())).toBe(true);
    expect(canDeleteImport(confirmImport(draft(), "u1", "2026-12-14T13:00:00-06:00"))).toBe(false);
  });
});
