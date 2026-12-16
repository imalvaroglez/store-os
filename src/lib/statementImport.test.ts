// #654 — importación asistida de estados de cuenta (primer incremento:
// parser CSV, huella/dedupe y vista previa de cobertura). Contratos:
// - Importación OPCIONAL y privada; archivo no soportado o lectura
//   incompleta queda SIN confirmar (nunca se convierte en cero).
// - Dedupe estable por cuenta/periodo + huella del archivo y de línea;
//   cargos idénticos genuinos se marcan para revisión, no se descartan.
// - Centavos enteros exactos; todo importe firmado (+ abono / - cargo).
import { describe, expect, it } from "vitest";
import {
  MAX_STATEMENT_CSV_CHARS,
  lineFingerprint,
  parseStatementCsv,
  statementFingerprint,
  statementPreview,
} from "./statementImport";

/** Fixture bancario sintético del criterio 1 (#654). */
const BANK_CSV = [
  "fecha,descripcion,referencia,monto",
  "2026-11-02,Cobro pedido 1041,COBRO-1041,400.00",
  "2026-11-03,Traslado propio a ahorro,TRAS-9,400.00", // mismo importe que el cobro
  "2026-11-05,Pago tarjeta compartida,TARJ-PAGO-3,-150.00",
  "2026-11-30,Rendimiento saldo,REND-11,5.00",
].join("\n");

describe("parseStatementCsv", () => {
  it("parsea el fixture sintético con centavos exactos y firmas", () => {
    const result = parseStatementCsv(BANK_CSV, { accountId: "bank-1", period: "2026-11" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.lines.map((l) => l.amountCents)).toEqual([40000, 40000, -15000, 500]);
    expect(result.lines[0].date).toBe("2026-11-02");
    expect(result.lines[0].reference).toBe("COBRO-1041");
    expect(result.lines[1].description).toBe("Traslado propio a ahorro");
  });

  it("rechaza un archivo que excede el tamaño límite: sin confirmar, error nombrado", () => {
    const huge = "fecha,descripcion,referencia,monto\n" + "2026-11-02,x,REF,1.00\n".repeat(300000);
    const result = parseStatementCsv(huge, { accountId: "bank-1", period: "2026-11" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual([`archivo excede el tamaño límite (${MAX_STATEMENT_CSV_CHARS} caracteres)`]);
  });

  it("rechaza CSV sin encabezado válido: sin confirmar, con errores por fila", () => {
    const result = parseStatementCsv("col1,col2\n1,2\n", { accountId: "bank-1", period: "2026-11" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0]).toContain("encabezado");
  });

  it("una fila con fecha inválida o monto malformado queda como error, sin inventar valor", () => {
    const csv = [
      "fecha,descripcion,referencia,monto",
      "2026-11-31,Fecha imposible,REF-1,10.00",
      "2026-11-05,Monto malformado,REF-2,abc",
    ].join("\n");
    const result = parseStatementCsv(csv, { accountId: "bank-1", period: "2026-11" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toHaveLength(2);
    expect(result.errors.some((e) => e.includes("fecha"))).toBe(true);
    expect(result.errors.some((e) => e.includes("monto"))).toBe(true);
  });

  it("rechaza líneas de fecha fuera del periodo declarado", () => {
    const csv = [
      "fecha,descripcion,referencia,monto",
      "2026-12-01,Fuera de periodo,REF-3,10.00",
    ].join("\n");
    const result = parseStatementCsv(csv, { accountId: "bank-1", period: "2026-11" });
    expect(result.ok).toBe(false);
  });
});

describe("statementPreview", () => {
  it("totales de control exactos: cargos, abonos y delta", () => {
    const parsed = parseStatementCsv(BANK_CSV, { accountId: "bank-1", period: "2026-11" });
    if (!parsed.ok) throw new Error("fixture debe parsear");
    const preview = statementPreview(parsed.lines);
    expect(preview.depositsCents).toBe(80500);
    expect(preview.chargesCents).toBe(15000);
    expect(preview.netCents).toBe(65500);
    expect(preview.coverage).toBe("sin-cotejar");
  });

  it("cobertura completa cuando saldo inicial + neto = saldo final, al centavo", () => {
    const parsed = parseStatementCsv(BANK_CSV, { accountId: "bank-1", period: "2026-11" });
    if (!parsed.ok) throw new Error("fixture debe parsear");
    const ok = statementPreview(parsed.lines, { openingCents: 100000, closingCents: 165500 });
    expect(ok.coverage).toBe("completa");
    expect(ok.differenceCents).toBe(0);
  });

  it("diferencia visible y cobertura incompleta: nunca se ajusta al esperado", () => {
    const parsed = parseStatementCsv(BANK_CSV, { accountId: "bank-1", period: "2026-11" });
    if (!parsed.ok) throw new Error("fixture debe parsear");
    const bad = statementPreview(parsed.lines, { openingCents: 100000, closingCents: 160000 });
    expect(bad.coverage).toBe("incompleta");
    expect(bad.differenceCents).toBe(5500);
  });

  it("sin saldos declarados la cobertura queda sin cotejar, no en cero", () => {
    const parsed = parseStatementCsv(BANK_CSV, { accountId: "bank-1", period: "2026-11" });
    if (!parsed.ok) throw new Error("fixture debe parsear");
    const preview = statementPreview(parsed.lines);
    expect(preview.coverage).toBe("sin-cotejar");
    expect(preview.differenceCents).toBeUndefined();
  });
});

describe("huellas y dedupe", () => {
  it("el mismo archivo produce la misma huella; un cambio la cambia", () => {
    const a = statementFingerprint(BANK_CSV, { accountId: "bank-1", period: "2026-11" });
    const b = statementFingerprint(BANK_CSV, { accountId: "bank-1", period: "2026-11" });
    const c = statementFingerprint(BANK_CSV.replace("5.00", "6.00"), { accountId: "bank-1", period: "2026-11" });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it("cargar el mismo archivo dos veces detecta importación duplicada", () => {
    const f1 = statementFingerprint(BANK_CSV, { accountId: "bank-1", period: "2026-11" });
    const f2 = statementFingerprint(BANK_CSV, { accountId: "bank-1", period: "2026-11" });
    expect(f1).toBe(f2); // dedupe por huella de archivo
  });

  it("dos cargos idénticos genuinos comparten huella de línea: revisar, no descartar", () => {
    const csv = [
      "fecha,descripcion,referencia,monto",
      "2026-11-05,Compra insumos caja 1,,-250.00",
      "2026-11-05,Compra insumos caja 2,,-250.00",
    ].join("\n");
    const parsed = parseStatementCsv(csv, { accountId: "card-1", period: "2026-11" });
    if (!parsed.ok) throw new Error("fixture debe parsear");
    // Ambas líneas se conservan (no se descarta ninguna por heurística)…
    expect(parsed.lines).toHaveLength(2);
    // …y comparten huella: el área de conciliación las marca para revisar.
    const [h1, h2] = parsed.lines.map((l) => l.fingerprint);
    expect(h1).toBe(h2);
    expect(lineFingerprint({ accountId: "card-1", period: "2026-11", date: "2026-11-05", amountCents: -25000, reference: "" })).toBe(h1);
  });

  it("la huella de línea distingue cuenta y periodo ante el mismo movimiento", () => {
    const base = { date: "2026-11-05", amountCents: -25000, reference: "" } as const;
    expect(lineFingerprint({ ...base, accountId: "card-1", period: "2026-11" }))
      .not.toBe(lineFingerprint({ ...base, accountId: "card-2", period: "2026-11" }));
    expect(lineFingerprint({ ...base, accountId: "card-1", period: "2026-11" }))
      .not.toBe(lineFingerprint({ ...base, accountId: "card-1", period: "2026-12" }));
  });
});
