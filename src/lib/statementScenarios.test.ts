// #654 — escenarios de aceptación del contrato CSV (decisión sustitutiva PO
// 14-dic: sin PDF; fixtures sintéticos de CSV generados por Development).
// Cada prueba replica un criterio de aceptación de la issue con el modelo
// real (parser + propuestas) y sin tolerancias: centavos exactos.
import { describe, expect, it } from "vitest";
import { parseStatementCsv, statementPreview } from "./statementImport";
import { proposeMatches, type MatchCandidate } from "./statementMatching";

function parse(csvText: string, accountId = "bank", period = "2026-11") {
  const parsed = parseStatementCsv(csvText, { accountId, period });
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  return parsed.lines;
}

function candidate(id: string, kind: MatchCandidate["kind"], date: string, amountCents: number): MatchCandidate {
  return { id, kind, date, amountCents };
}

describe("AC1 — fixture bancario sintético", () => {
  const CSV = [
    "fecha,descripcion,referencia,monto",
    "2026-11-03,Cobro venta 400,REF-1,400.00",
    "2026-11-05,Traslado a ahorro propio,REF-2,400.00",
    "2026-11-10,Pago tarjeta,REF-3,-150.00",
    "2026-11-28,Rendimiento pagado,REF-4,5.00",
  ].join("\n");

  it("concilia sin reconocer dos ingresos ni crear gasto por el pago", () => {
    const lines = parse(CSV);
    // Registros existentes: cobro, transferencia interna y pago YA capturados.
    const candidates = [
      { ...candidate("cobro-1", "cobro", "2026-11-03", 40000), reference: "REF-1" },
      { ...candidate("transfer-1", "transferencia", "2026-11-05", 40000), reference: "REF-2" },
      candidate("pago-1", "pago", "2026-11-10", 15000),
    ];
    const proposals = proposeMatches(lines, candidates);

    const matchedKinds = new Set(
      proposals.flatMap((p) => p.matchedCandidateIds.map((id) => candidates.find((c) => c.id === id)!.kind)),
    );
    // Sólo el cobro es ingreso: el traslado y el pago se enlazan a sus
    // registros, no generan un segundo ingreso ni un gasto nuevo.
    expect(matchedKinds.has("cobro")).toBe(true);
    expect(matchedKinds.has("transferencia")).toBe(true);
    expect(matchedKinds.has("pago")).toBe(true);
    expect(proposals.filter((p) => p.status === "propuesta")).toHaveLength(3);

    // El rendimiento sin registro queda desconocido: nunca ingreso automático.
    const rend = proposals.find((p) => p.status === "desconocido");
    expect(rend).toBeDefined();
    expect(rend!.totalMatchedCents).toBe(500);
  });

  it("totales de control exactos: 805 abonos, 150 cargos, neto 655", () => {
    const preview = statementPreview(parse(CSV));
    expect(preview.depositsCents).toBe(80500);
    expect(preview.chargesCents).toBe(15000);
    expect(preview.netCents).toBe(65500);
  });
});

describe("AC2 — fixture tarjeta por ciclo", () => {
  const CSV = [
    "fecha,descripcion,referencia,monto",
    "2026-11-02,Compra insumos,REF-C1,-250.00",
    "2026-11-15,Devolución compra,REF-C2,50.00",
    "2026-11-20,Consumo (personal confirmado),REF-C3,-40.00",
    "2026-11-25,Cargo sin identificar,REF-C4,-60.00",
  ].join("\n");

  it("concilia por ciclo: desconocido NO se asume personal ni negocio", () => {
    const lines = parse(CSV, "card");
    const candidates = [
      candidate("compra-1", "compra", "2026-11-02", 25000),
      candidate("reembolso-1", "reembolso", "2026-11-15", 5000),
      candidate("gasto-1", "gasto", "2026-11-20", 4000),
    ];
    const proposals = proposeMatches(lines, candidates);
    expect(proposals.filter((p) => p.status === "propuesta")).toHaveLength(3);

    // El cargo de 60 sin registro queda explícito como desconocido.
    const unknown = proposals.find((p) => p.status === "desconocido");
    expect(unknown).toBeDefined();
    expect(unknown!.totalMatchedCents).toBe(6000);
    expect(unknown!.matchedCandidateIds).toEqual([]);
  });

  it("saldo y totales exactos del ciclo", () => {
    const preview = statementPreview(parse(CSV, "card"));
    expect(preview.chargesCents).toBe(35000);
    expect(preview.depositsCents).toBe(5000);
    expect(preview.netCents).toBe(-30000);
  });
});

describe("AC3 — repartos anteriores y dedupe", () => {
  const CSV = [
    "fecha,descripcion,referencia,monto",
    "2026-11-08,Transferencia reparto A,REP-A,300.00",
    "2026-11-09,Transferencia reparto B,REP-B,200.00",
  ].join("\n");

  it("dos transferencias de reparto se enlazan sin duplicar autorización", () => {
    const lines = parse(CSV);
    const candidates = [
      candidate("reparto-a", "reparto", "2026-11-08", 30000),
      candidate("reparto-b", "reparto", "2026-11-09", 20000),
    ];
    const proposals = proposeMatches(lines, candidates);
    const matched = proposals.flatMap((p) => p.matchedCandidateIds).sort();
    // Cada reparto queda enlazado exactamente una vez: sin doble conteo.
    expect(matched).toEqual(["reparto-a", "reparto-b"]);
    expect(proposals.filter((p) => p.status === "propuesta")).toHaveLength(2);
  });
});
