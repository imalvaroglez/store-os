// Contrato de evidencia de dictámenes para las compuertas #931: promoción a
// por-liberar y despliegue efectivo a producción. Pruebas puras, sin red.
import { describe, expect, it } from "vitest";
import {
  commentCitesAnySha,
  commentHasFinancialDictamen,
  commentHasTestingDictamen,
  collectPromotionEvidence,
  issueRequiresFinancialDictamen,
} from "./dictamen-evidence.mjs";

const SHA = "8d40ec19af4561b50fc63774f125d91b5ce8de06";

describe("reconocimiento de evidencia de dictámenes", () => {
  it("acepta un dictamen de Integridad Financiera que cite el SHA exacto", () => {
    const comment = `## Dictamen de Integridad Financiera F3 — SHA ${SHA}: APTO CON OBSERVACIONES`;
    expect(commentHasFinancialDictamen(comment)).toBe(true);
  });

  it("rechaza la frase financiera sin SHA de 40 hex", () => {
    expect(commentHasFinancialDictamen("Integridad Financiera validada por la sesión")).toBe(false);
  });

  it("acepta dictamen de Testing independiente con SHA y lo distingue del financiero", () => {
    const comment = `**Dictamen Testing independiente — SHA ${SHA}: APTO** (303/303)`;
    expect(commentHasTestingDictamen(comment)).toBe(true);
    expect(commentHasFinancialDictamen(comment)).toBe(false);
  });

  it("detecta citas de cualquier SHA de 40 hex para la compuerta de despliegue", () => {
    expect(commentCitesAnySha(`reacreditado por delta de árbol (${SHA})`)).toBe(true);
    expect(commentCitesAnySha("sin evidencia de árbol")).toBe(false);
  });

  it("collectPromotionEvidence exige que la frase cite EL SHA del candidato", () => {
    const other = "a".repeat(40);
    const comments = [
      `Dictamen de Integridad Financiera F2 — SHA ${other}: APTO`,
      `Dictamen Testing independiente — SHA ${other}: APTO`,
    ];
    const evidence = collectPromotionEvidence(comments, SHA);
    expect(evidence.testing).toBe(false);
    expect(evidence.financial).toBe(false);
    const propios = comments.map((c) => c.replace(other, SHA));
    const propio = collectPromotionEvidence(propios, SHA);
    expect(propio.testing).toBe(true);
    expect(propio.financial).toBe(true);
  });

  it("sólo las etiquetas fin:F2 y fin:F3 exigen dictamen financiero", () => {
    expect(issueRequiresFinancialDictamen(["bug", "fin:F3"])).toBe(true);
    expect(issueRequiresFinancialDictamen(["bug", "fin:F2"])).toBe(true);
    expect(issueRequiresFinancialDictamen(["bug", "fin:F0"])).toBe(false);
    expect(issueRequiresFinancialDictamen(["bug"])).toBe(false);
  });
});

describe("polaridad del veredicto en la evidencia", () => {
  const SHA = "8d40ec19af4561b50fc63774f125d91b5ce8de06";
  it("un comentario que NO acredita (pendiente/negación) no cuenta como dictamen", () => {
    const pendiente = `Falta el dictamen de Integridad Financiera sobre ${SHA}; pendiente de Testing independiente.`;
    const negado = `Dictamen de Testing independiente sobre ${SHA}: NO APTO, devuelto a Development.`;
    expect(commentHasFinancialDictamen(pendiente)).toBe(false);
    expect(commentHasTestingDictamen(negado)).toBe(false);
  });
  it("SHA en mayúsculas se reconoce", () => {
    const upper = `Dictamen Testing independiente — SHA ${SHA.toUpperCase()}: APTO`;
    expect(commentHasTestingDictamen(upper)).toBe(true);
  });
});
