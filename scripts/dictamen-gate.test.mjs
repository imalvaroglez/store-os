// Compuerta de despliegue por rango (#931): el contenido fin:F2/fin:F3
// integrado en el rango exige dictámenes vigentes, sin mirar etiquetas de
// estado. Pruebas puras con datos falsificables; ninguna llamada de red.
import { describe, expect, it } from "vitest";
import { evaluateDictamenGate } from "./dictamen-gate-lib.mjs";

const SHA = "8d40ec19af4561b50fc63774f125d91b5ce8de06";
const okFin = `Dictamen de Integridad Financiera F3 — SHA ${SHA}: APTO CON OBSERVACIONES`;
const okTest = `Dictamen Testing independiente — SHA ${SHA}: APTO`;

function fixture() {
  return {
    commits: [
      { sha: SHA, message: "feat(close): referencia canónica (Refs #917)" },
      { sha: "b".repeat(40), message: "fix(close): sello de costo (Refs #918)" },
      { sha: "c".repeat(40), message: "chore(orchestrator): lazo (Refs #913)" },
      { sha: "d".repeat(40), message: "merge de rama sin referencias" },
    ],
    issuesById: {
      917: { state: "open", labels: ["bug", "fin:F3"] },
      918: { state: "open", labels: ["bug", "fin:F2"] },
      913: { state: "open", labels: ["enhancement", "fin:F0"] },
    },
    commentsByIssue: {
      917: [okFin, okTest],
      918: [okFin, okTest],
      913: [],
    },
  };
}

describe("evaluateDictamenGate", () => {
  it("contenido acreditado → elegible", () => {
    const f = fixture();
    expect(evaluateDictamenGate(f)).toEqual({ eligible: true, gated: [] });
  });

  it("F3 del rango sin dictamen financiero → bloqueado con falta específica", () => {
    const f = fixture();
    f.commentsByIssue[917] = [okTest];
    const r = evaluateDictamenGate(f);
    expect(r.eligible).toBe(false);
    expect(r.gated).toEqual([{ number: 917, missing: ["Integridad Financiera"] }]);
  });

  it("F2 del rango sin dictamen de Testing → bloqueado", () => {
    const f = fixture();
    f.commentsByIssue[918] = [okFin];
    const r = evaluateDictamenGate(f);
    expect(r.gated).toEqual([{ number: 918, missing: ["Testing"] }]);
  });

  it("no omite contenido por etiqueta de estado: en-progreso con F3 en el rango también se evalúa", () => {
    const f = fixture();
    f.commits.push({ sha: "e".repeat(40), message: "feat(orders): empaques entregados (Refs #915)" });
    f.issuesById[915] = { state: "open", labels: ["enhancement", "fin:F3"] };
    f.commentsByIssue[915] = [okFin, okTest];
    expect(evaluateDictamenGate(f).eligible).toBe(true);
    f.commentsByIssue[915] = [];
    expect(evaluateDictamenGate(f).eligible).toBe(false);
  });

  it("issues cerradas y F0 del rango no se gating", () => {
    const f = fixture();
    f.commits.push({ sha: "f".repeat(40), message: "fix(orders): precio (#914)" });
    f.issuesById[914] = { state: "closed", closed_at: "2026-12-21T14:47:06Z", labels: ["bug", "fin:F3"] };
    // Cierre ANTERIOR al corte del rango: el contenido ya publicó en una
    // liberación previa; la mención del rango no reabre su gating.
    f.baseCommittedAt = "2026-12-21T20:02:24Z";
    expect(evaluateDictamenGate(f).eligible).toBe(true);
  });

  it("referencias duplicadas se evalúan una sola vez", () => {
    const f = fixture();
    f.commits.push({ sha: "0".repeat(40), message: "otra vez (Refs #917)" });
    f.commentsByIssue[917] = [];
    const r = evaluateDictamenGate(f);
    expect(r.gated).toEqual([{ number: 917, missing: ["Integridad Financiera", "Testing"] }]);
  });

  it("issue del rango sin datos (falla de obtención) → fail-closed", () => {
    const f = fixture();
    delete f.issuesById[918];
    const r = evaluateDictamenGate(f);
    expect(r.eligible).toBe(false);
    expect(r.gated).toContainEqual({ number: 918, missing: ["obtención-de-issue (fail-closed)"] });
  });

  it("rango sin referencias a issues → elegible", () => {
    expect(
      evaluateDictamenGate({ commits: [{ sha: SHA, message: "docs: notas" }], issuesById: {}, commentsByIssue: {} }),
    ).toEqual({ eligible: true, gated: [] });
  });
});

describe("etiquetas de la API (objetos) se normalizan", () => {
  const SHA = "8d40ec19af4561b50fc63774f125d91b5ce8de06";
  it("reconoce fin:F3 cuando labels vienen como objetos {name} de la API REST", () => {
    const r = evaluateDictamenGate({
      commits: [{ sha: SHA, message: "feat(close): referencia (Refs #917)" }],
      issuesById: { 917: { state: "open", labels: [{ name: "bug" }, { name: "fin:F3" }] } },
      commentsByIssue: { 917: [] },
    });
    expect(r.eligible).toBe(false);
    expect(r.gated).toEqual([{ number: 917, missing: ["Integridad Financiera", "Testing"] }]);
  });
});

describe("menciones en commits sólo-documentales no constituyen contenido (#931)", () => {
  const SHA = "8d40ec19af4561b50fc63774f125d91b5ce8de06";
  const f3 = { state: "open", labels: [{ name: "fin:F3" }] };

  it("mención en commit que sólo toca docs/ no gating la issue", () => {
    const r = evaluateDictamenGate({
      commits: [
        { sha: SHA, message: "fix(delivery): el test cubre el hueco (#923)", files: ["docs/delivery/loop.mjs"] },
      ],
      issuesById: { 923: f3 },
      commentsByIssue: { 923: [] },
    });
    expect(r).toEqual({ eligible: true, gated: [] });
  });

  it("mención en commit con cambios de código sí gating la issue", () => {
    const r = evaluateDictamenGate({
      commits: [
        { sha: SHA, message: "feat(close): barra de cierre (Refs #903)", files: ["src/lib/monthlyClose.ts"] },
      ],
      issuesById: { 903: f3 },
      commentsByIssue: { 903: [] },
    });
    expect(r.eligible).toBe(false);
  });

  it("mención mixta (docs + código) gating; archivos desconocidos gating por fail-closed", () => {
    const mixto = evaluateDictamenGate({
      commits: [
        { sha: SHA, message: "fix: caso (Refs #628)", files: ["docs/delivery/x.mjs", "functions/src/close.mjs"] },
      ],
      issuesById: { 628: f3 },
      commentsByIssue: { 628: [] },
    });
    expect(mixto.eligible).toBe(false);
    const desconocido = evaluateDictamenGate({
      commits: [{ sha: SHA, message: "fix: caso (Refs #628)" }],
      issuesById: { 628: f3 },
      commentsByIssue: { 628: [] },
    });
    expect(desconocido.eligible).toBe(false);
  });
});

describe("issues cerradas después del corte no eluden la compuerta (#931)", () => {
  const SHA = "8d40ec19af4561b50fc63774f125d91b5ce8de06";
  it("F3 cerrada tras la fecha del corte, sin dictámenes → bloqueada", () => {
    const r = evaluateDictamenGate({
      baseCommittedAt: "2026-12-21T20:02:24Z",
      commits: [{ sha: SHA, message: "feat(close): contenido (Refs #628)", files: ["src/lib/monthlyClose.ts"] }],
      issuesById: { 628: { state: "closed", closed_at: "2026-12-22T01:00:00Z", labels: [{ name: "fin:F3" }] } },
      commentsByIssue: { 628: [] },
    });
    expect(r.eligible).toBe(false);
  });
  it("F3 cerrada ANTES del corte con dictámenes (o sin referencia de contenido) no bloquea", () => {
    const cerradaAntes = evaluateDictamenGate({
      baseCommittedAt: "2026-12-21T20:02:24Z",
      commits: [{ sha: SHA, message: "chore: contexto (Refs #628)", files: ["src/lib/monthlyClose.ts"] }],
      issuesById: { 628: { state: "closed", closed_at: "2026-12-20T00:00:00Z", labels: [{ name: "fin:F3" }] } },
      commentsByIssue: { 628: [] },
    });
    expect(cerradaAntes.eligible).toBe(true);
    const cerradaConEvidencia = evaluateDictamenGate({
      baseCommittedAt: "2026-12-21T20:02:24Z",
      commits: [{ sha: SHA, message: "feat: contenido (Refs #628)", files: ["src/lib/monthlyClose.ts"] }],
      issuesById: { 628: { state: "closed", closed_at: "2026-12-22T01:00:00Z", labels: [{ name: "fin:F3" }] } },
      commentsByIssue: { 628: [`Dictamen de Integridad Financiera F3 — SHA ${SHA}: APTO CON OBSERVACIONES`, `Dictamen Testing independiente — SHA ${SHA}: APTO`] },
    });
    expect(cerradaConEvidencia.eligible).toBe(true);
  });
});

describe("mención contextual en el cuerpo sobre historia ya publicada (#914-caso)", () => {
  const SHA = "8d40ec19af4561b50fc63774f125d91b5ce8de06";
  const evidencia917 = [`Dictamen de Integridad Financiera F3 — SHA ${SHA}: APTO CON OBSERVACIONES`, `Dictamen Testing independiente — SHA ${SHA}: APTO`];
  it("issue F3 cerrada tras el corte, mencionada sólo en el cuerpo de un commit ajeno → no gating", () => {
    const r = evaluateDictamenGate({
      baseCommittedAt: "2026-12-21T20:02:24Z",
      commits: [
        {
          sha: SHA,
          message: "feat(close): referencia canónica de cierres (Refs #917)\n\n- periodHasAuthorizedClose centraliza las tres barreras (#773, #914 precio, #915 empaques).",
          files: ["src/app/firebase/firestoreData.ts"],
        },
      ],
      issuesById: {
        914: { state: "closed", closed_at: "2026-12-21T20:47:06Z", labels: [{ name: "fin:F3" }] },
        917: { state: "open", labels: [{ name: "fin:F3" }] },
        773: { state: "closed", closed_at: "2026-12-19T00:00:00Z", labels: [{ name: "fin:F1" }] },
        915: { state: "open", labels: [{ name: "fin:F3" }] },
      },
      commentsByIssue: { 914: [], 917: evidencia917, 915: evidencia917 },
    });
    expect(r).toEqual({ eligible: true, gated: [] });
  });
});

describe("mención en cuerpo de un commit ajeno no gating issues abiertas (#885-caso)", () => {
  const SHA = "8d40ec19af4561b50fc63774f125d91b5ce8de06";
  it("issue abierta F3 mencionada sólo en el cuerpo del commit de otra historia → no gating", () => {
    const r = evaluateDictamenGate({
      commits: [
        {
          sha: SHA,
          message: "feat(release): compuerta de dictámenes (Refs #931)\n\n- compuerta en deploy-functions (producción; Sev-1 preservada #885).",
          files: [".github/workflows/ci.yml"],
        },
      ],
      issuesById: {
        885: { state: "open", labels: [{ name: "fin:F3" }] },
        931: { state: "open", labels: [{ name: "fin:F0" }] },
      },
      commentsByIssue: { 885: [], 931: [] },
    });
    expect(r).toEqual({ eligible: true, gated: [] });
  });
});
