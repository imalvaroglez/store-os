// #654 — propuestas de coincidencia entre líneas del estado de cuenta y
// registros existentes. Contratos clave (issue #654):
// - Sólo importe EXACTO (centavos) proponente; fecha dentro de ±3 días.
// - Varios-a-uno con comprobación de suma exacta (nunca aproximada).
// - Clasificación negocio/personal/desconocido EXPLÍCITA: sin coincidencia
//   la línea queda «desconocido», jamás se asume personal ni se crea
//   ingreso/gasto.
// - Las propuestas no se aplican solas: se confirman (aplicación es
//   persistencia posterior, fuera de este módulo).
import { describe, expect, it } from "vitest";
import { proposeMatches } from "./statementMatching";
import type { StatementLine } from "./statementImport";

function line(date: string, amountCents: number, reference = ""): StatementLine {
  return { date, amountCents, description: "", reference, fingerprint: `${date}:${amountCents}` };
}

const candidates = [
  { id: "cobro-1041", kind: "cobro" as const, date: "2026-11-02", amountCents: 40000 },
  { id: "compra-77", kind: "compra" as const, date: "2026-11-04", amountCents: 25000 },
  { id: "gasto-9", kind: "gasto" as const, date: "2026-11-06", amountCents: 10000 },
];

describe("proposeMatches", () => {
  it("propone coincidencia exacta por importe dentro de ±3 días", () => {
    const result = proposeMatches([line("2026-11-02", 40000)], candidates);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      lineFingerprint: "2026-11-02:40000",
      status: "propuesta",
      matchedCandidateIds: ["cobro-1041"],
      totalMatchedCents: 40000,
    });
  });

  it("descarta por diferencia de importe: la línea queda desconocido", () => {
    const result = proposeMatches([line("2026-11-02", 39999)], candidates);
    expect(result[0].status).toBe("desconocido");
    expect(result[0].matchedCandidateIds).toEqual([]);
  });

  it("descarta por fecha fuera de ±3 días aunque el importe coincida", () => {
    const result = proposeMatches([line("2026-11-20", 40000)], candidates);
    expect(result[0].status).toBe("desconocido");
  });

  it("varios-a-uno: dos líneas suman exactamente el candidato y se propone el grupo", () => {
    // Sin colisión de coincidencia exacta simple: aísla el caso de grupo.
    const clean = [candidates[0], candidates[1]];
    const result = proposeMatches(
      [line("2026-11-05", 15000), line("2026-11-06", 10000)],
      clean,
    );
    const group = result.find((m) => m.totalMatchedCents === 25000);
    expect(group).toBeDefined();
    expect(group?.matchedCandidateIds).toEqual(["compra-77"]);
    expect(group?.status).toBe("propuesta");
  });

  it("una suma aproximada NO propone: sin tolerancia", () => {
    const clean = [candidates[0], candidates[1]];
    const result = proposeMatches(
      [line("2026-11-05", 15000), line("2026-11-06", 9999)],
      clean,
    );
    expect(result.every((m) => m.status === "desconocido")).toBe(true);
  });

  it("una referencia exacta desambigua dos candidatos del mismo importe (#654 AC1)", () => {
    const dup = [
      { id: "rep-a", kind: "reparto" as const, date: "2026-11-05", amountCents: 40000, reference: "REP-A" },
      { id: "rep-b", kind: "reparto" as const, date: "2026-11-05", amountCents: 40000, reference: "REP-B" },
    ];
    const result = proposeMatches([line("2026-11-05", 40000, "REP-B")], dup);
    expect(result[0].status).toBe("propuesta");
    expect(result[0].matchedCandidateIds).toEqual(["rep-b"]);
  });

  it("una referencia que no coincide NO fuerza la propuesta: sigue «revisar»", () => {
    const dup = [
      { id: "rep-a", kind: "reparto" as const, date: "2026-11-05", amountCents: 40000, reference: "REP-A" },
      { id: "rep-b", kind: "reparto" as const, date: "2026-11-05", amountCents: 40000, reference: "REP-B" },
    ];
    const result = proposeMatches([line("2026-11-05", 40000, "OTRA")], dup);
    expect(result[0].status).toBe("revisar");
  });

  it("una línea con dos candidatos exactos queda «revisar» con ambos", () => {
    const dup = [...candidates, { id: "cobro-1042", kind: "cobro" as const, date: "2026-11-03", amountCents: 40000 }];
    const result = proposeMatches([line("2026-11-02", 40000)], dup);
    expect(result[0].status).toBe("revisar");
    expect(result[0].matchedCandidateIds.sort()).toEqual(["cobro-1041", "cobro-1042"]);
  });

  it("un candidato no puede proponerse a dos grupos distintos (sin doble conteo)", () => {
    const result = proposeMatches(
      [line("2026-11-02", 40000), line("2026-11-03", 40000)],
      candidates,
    );
    const proposed = result.filter((m) => m.status === "propuesta");
    expect(proposed).toHaveLength(1);
    const ids = proposed.flatMap((m) => m.matchedCandidateIds);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
