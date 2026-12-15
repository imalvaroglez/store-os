// #654 — UI contract for the optional statement import in the monthly close.
// Pure-logic hooks/derivation tests plus the screen-level dialog journey:
// the operator picks a CSV, sees the AC preview (parse errors named, exact
// totals, coverage difference when balances are declared), and only a clean
// draft can be confirmed — an unreadable file never reaches «Confirmar».
import { describe, expect, it } from "vitest";
import {
  statementClassificationText,
  statementImportDraftFromText,
  statementImportPreviewView,
  statementImportProposalsView,
} from "./statementImportUi";
import { parseStatementCsv } from "./statementImport";
import type { StatementImportDoc } from "./statementImportStore";
import { classifyImportLine } from "./statementImportStore";

const scope = { accountId: "card-olivia", period: "2026-12" };

const VALID_CSV = [
  "fecha,descripcion,referencia,monto",
  "2026-12-02,Venta terminal,REF-1,1500.00",
  "2026-12-05,Comisión banco,REF-2,-58.30",
].join("\n");

const BROKEN_CSV = [
  "fecha,descripcion,referencia,monto",
  "2026-12-02,Venta terminal,REF-1,1500.00",
  "2026-11-30,Fuera de periodo,REF-2,-58.30",
].join("\n");

const now = "2026-12-14T18:00:00-06:00";

describe("statementImportDraftFromText", () => {
  it("builds a confirmable draft from a readable CSV", () => {
    const state = statementImportDraftFromText({ storeId: "s1", uid: "u1", now, fileName: "dic.csv", csvText: VALID_CSV, scope });
    expect(state.kind).toBe("borrador");
    if (state.kind !== "borrador") return;
    expect(state.draft.parseErrors).toHaveLength(0);
    expect(state.draft.totals.depositsCents).toBe(150000);
    expect(state.draft.totals.chargesCents).toBe(5830);
    expect(state.canConfirm).toBe(true);
  });

  it("keeps a failed read visible with named errors and blocks confirmation", () => {
    const state = statementImportDraftFromText({ storeId: "s1", uid: "u1", now, fileName: "dic.csv", csvText: BROKEN_CSV, scope });
    expect(state.kind).toBe("no-leido");
    if (state.kind !== "no-leido") return;
    expect(state.parseErrors.length).toBeGreaterThan(0);
    expect(state.parseErrors[0]).toContain("fuera del periodo");
  });
});

describe("statementImportPreviewView", () => {
  const base: StatementImportDoc = {
    id: "s1__x", storeId: "s1", status: "borrador", accountId: "card-olivia",
    period: "2026-12", fileName: "dic.csv", fileFingerprint: "x",
    lines: [], parseErrors: [], totals: { chargesCents: 0, depositsCents: 0, netCents: 0 },
    createdBy: "u1", createdAt: now,
  };

  it("shows exact control totals in the operator's currency format inputs", () => {
    const doc = { ...base, lines: [], totals: { chargesCents: 5830, depositsCents: 150000, netCents: 144170 } };
    const view = statementImportPreviewView(doc, undefined);
    expect(view.chargesText).toBe("$58.30");
    expect(view.depositsText).toBe("$1,500.00");
    expect(view.netText).toBe("$1,441.70");
    expect(view.coverage).toBe("sin-cotejar");
    expect(view.differenceText).toBeUndefined();
  });

  it("surfaces the exact difference when balances are declared — never adjusted", () => {
    const doc = { ...base, lines: [], totals: { chargesCents: 5830, depositsCents: 150000, netCents: 144170 } };
    const view = statementImportPreviewView(doc, { openingCents: 500000, closingCents: 644170 });
    expect(view.coverage).toBe("completa");
    expect(view.differenceText).toBe("$0.00");
    const off = statementImportPreviewView(doc, { openingCents: 500000, closingCents: 600000 });
    expect(off.coverage).toBe("incompleta");
    expect(off.differenceText).toBe("$441.70");
  });

  it("marks a confirmed import as read-only evidence", () => {
    const doc: StatementImportDoc = { ...base, status: "confirmada", confirmedBy: "u1", confirmedAt: now };
    const view = statementImportPreviewView(doc, undefined);
    expect(view.confirmed).toBe(true);
  });
});

describe("statementImportProposalsView", () => {
  const base: StatementImportDoc = {
    id: "s1__x", storeId: "s1", status: "borrador", accountId: "card-olivia",
    period: "2026-12", fileName: "dic.csv", fileFingerprint: "x",
    lines: [], parseErrors: [], totals: { chargesCents: 0, depositsCents: 0, netCents: 0 },
    createdBy: "u1", createdAt: now,
  };
  const line = (date: string, amountCents: number, fingerprint: string) => ({ date, description: "x", reference: "r", amountCents, fingerprint });

  const doc: StatementImportDoc = {
    ...base,
    lines: [
      line("2026-12-02", 150000, "L1"),
      line("2026-12-03", -5830, "L2"),
      line("2026-12-04", -4000, "L3"),
      line("2026-12-05", -1800, "L4"),
    ],
    totals: { chargesCents: 11630, depositsCents: 150000, netCents: 138370 },
  };

  const cobro = { id: "cob-1", kind: "cobro" as const, date: "2026-12-02", amountCents: 150000 };
  const compra = { id: "cmp-1", kind: "compra" as const, date: "2026-12-06", amountCents: 5830 };
  const compraDup = { id: "cmp-1b", kind: "compra" as const, date: "2026-12-06", amountCents: 5830 };

  it("groups lines per proposal with exact amounts and named status", () => {
    const view = statementImportProposalsView(doc, [cobro, compra, compraDup, { id: "cmp-2", kind: "compra" as const, date: "2026-12-06", amountCents: 5800 }]);
    // L1 exact single; L2 exact but two candidates → revisar; L3+L4 sum 5800 exact → varios-a-uno.
    const statuses = view.proposals.map((p) => p.status);
    expect(statuses).toContain("propuesta");
    expect(statuses).toContain("revisar");
    expect(view.proposals.some((p) => p.lineFingerprints.includes("L1") && p.status === "propuesta" && p.candidateLabels[0]?.includes("cob-1"))).toBe(true);
    const variosAUno = view.proposals.find((p) => p.lineFingerprints.includes("L3") && p.lineFingerprints.includes("L4"));
    expect(variosAUno?.status).toBe("propuesta");
    expect(variosAUno?.totalText).toBe("$58.00");
  });

  it("keeps unmatched lines as visible unknowns and never classifies them", () => {
    const view = statementImportProposalsView(doc, [cobro]);
    const unknowns = view.proposals.filter((p) => p.status === "desconocido").flatMap((p) => p.lineFingerprints);
    expect(unknowns).toContain("L2");
    expect(unknowns).toContain("L3");
    expect(unknowns).toContain("L4");
    expect(view.proposals.every((p) => p.candidateLabels.length === 0 || p.status !== "desconocido")).toBe(true);
  });

  it("the count never hides a line: every statement line appears exactly once", () => {
    const view = statementImportProposalsView(doc, [cobro, compra]);    const all = view.proposals.flatMap((p) => p.lineFingerprints);
    expect(all.sort()).toEqual(["L1", "L2", "L3", "L4"]);
  });
});

describe("explicit classification view (#654 AC2)", () => {
  it("sin clasificar no hay etiqueta: la línea sigue desconocida, nunca personal", () => {
    const state = statementImportDraftFromText({ storeId: "s1", uid: "u1", now, fileName: "dic.csv", csvText: VALID_CSV, scope });
    if (state.kind !== "borrador") throw new Error("draft esperado");
    expect(statementClassificationText(state.draft, state.draft.lines[0].fingerprint)).toBeUndefined();
  });

  it("la etiqueta explícita de la operaria se muestra tal cual", () => {
    const state = statementImportDraftFromText({ storeId: "s1", uid: "u1", now, fileName: "dic.csv", csvText: VALID_CSV, scope });
    if (state.kind !== "borrador") throw new Error("draft esperado");
    const draft = classifyImportLine(state.draft, state.draft.lines[1].fingerprint, "personal", "u1", now);
    expect(statementClassificationText(draft, draft.lines[1].fingerprint)).toBe("Personal");
    expect(statementClassificationText(draft, draft.lines[0].fingerprint)).toBeUndefined();
  });
});

describe("parse gate", () => {
  it("the dialog never reaches confirm without a clean parse (model reused as-is)", () => {
    const bad = parseStatementCsv(BROKEN_CSV, scope);
    expect(bad.ok).toBe(false);
    const state = statementImportDraftFromText({ storeId: "s1", uid: "u1", now, fileName: "dic.csv", csvText: BROKEN_CSV, scope });
    expect(state.kind === "borrador" && state.canConfirm).toBe(false);
  });
});
