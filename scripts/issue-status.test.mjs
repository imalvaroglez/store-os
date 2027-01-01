// Contrato del modelo de estados por etiquetas `status:*` (PO, 2026-12-12).
// Todo el mecanismo opera por REST con un adaptador `gh` falsificable; las
// pruebas no consumen cuota real de GitHub ni GraphQL.
import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ALLOWED_TRANSITIONS,
  STATUS_LABELS,
  STATUS_KEYS,
  StatusError,
  labelForKey,
  planLabelRepair,
  setIssueStatus,
  statusForClosedIssue,
  statusFromLabels,
  tryStatusFromLabels,
  validateTransition,
} from "./issue-status-lib.mjs";

// Aislar el estado del tablero (cola del reconciliador) en un directorio
// temporal ANTES de importar el CLI (#900): aplicar una transición encola la
// sincronización vía board-reconcile.mjs; las pruebas jamás tocan la cola real.
const stateDir = mkdtempSync(path.join(tmpdir(), "issue-status-test-"));
process.env.STORE_OS_STATE_DIR = stateDir;
process.on("exit", () => rmSync(stateDir, { recursive: true, force: true }));
const { applyTransition } = await import("./issue-status.mjs");
const queueFile = path.join(stateDir, "board-queue.json");

function fakeGh(scratch) {
  return {
    calls: [],
    async getIssueLabels(number) {
      return [...scratch[number] ?? []];
    },
    async replaceLabels(number, names) {
      this.calls.push({ number, names: [...names] });
      scratch[number] = [...names];
    },
  };
}

describe("taxonomía", () => {
  it("define exactamente las 8 etiquetas canónicas con columna equivalente", () => {
    expect(STATUS_KEYS).toHaveLength(8);
    expect(STATUS_KEYS.map((k) => labelForKey(k))).toEqual([
      "status:por-iniciar",
      "status:en-progreso",
      "status:testing",
      "status:por-liberar",
      "status:bloqueado",
      "status:pendientes",
      "status:done",
      "status:cancelado",
    ]);
    for (const def of Object.values(STATUS_LABELS)) {
      expect(def.color).toMatch(/^[0-9a-f]{6}$/);
      expect(def.description.length).toBeGreaterThan(10);
    }
  });

  it("statusFromLabels exige exactamente una etiqueta de estado", () => {
    expect(statusFromLabels(["status:testing", "bug"])).toBe("testing");
    expect(() => statusFromLabels(["bug"])).toThrowError(StatusError);
    try {
      statusFromLabels(["bug"]);
    } catch (error) {
      expect(error.code).toBe("NO_STATUS");
    }
    try {
      statusFromLabels(["status:testing", "status:done"]);
    } catch (error) {
      expect(error.code).toBe("MULTIPLE_STATUS");
    }
  });

  it("tryStatusFromLabels devuelve null en vez de lanzar", () => {
    expect(tryStatusFromLabels(["bug"])).toBeNull();
    expect(tryStatusFromLabels(["status:done"])).toBe("done");
  });
});

describe("transiciones del SDLC", () => {
  it("permite el ciclo ordinario Development→Testing→Release", () => {
    expect(validateTransition({ from: "por-iniciar", to: "en-progreso" }).noOp).toBe(false);
    expect(validateTransition({ from: "en-progreso", to: "testing" }).noOp).toBe(false);
    expect(validateTransition({ from: "testing", to: "por-liberar" }).noOp).toBe(false);
    expect(validateTransition({ from: "por-liberar", to: "done" }).noOp).toBe(false);
  });

  it("permite las devoluciones bloqueantes", () => {
    expect(validateTransition({ from: "testing", to: "en-progreso" }).noOp).toBe(false);
    expect(validateTransition({ from: "por-liberar", to: "en-progreso" }).noOp).toBe(false);
  });

  it("permite estacionarse en bloqueado/pendientes y volver al retorno documentado", () => {
    expect(ALLOWED_TRANSITIONS.bloqueado).toContain("por-iniciar");
    expect(ALLOWED_TRANSITIONS.bloqueado).toContain("en-progreso");
    expect(ALLOWED_TRANSITIONS.pendientes).toContain("por-iniciar");
  });

  it("rechaza saltos inválidos y estados terminales", () => {
    expect(() => validateTransition({ from: "por-iniciar", to: "por-liberar" })).toThrowError(StatusError);
    expect(() => validateTransition({ from: "en-progreso", to: "done" })).toThrowError(StatusError);
    expect(() => validateTransition({ from: "done", to: "en-progreso" })).toThrowError(StatusError);
    expect(() => validateTransition({ from: "cancelado", to: "por-iniciar" })).toThrowError(StatusError);
    expect(() => validateTransition({ from: "testing", to: "nada" })).toThrowError(StatusError);
  });

  it("trata la transición al mismo estado como no-op idempotente", () => {
    expect(validateTransition({ from: "testing", to: "testing" })).toEqual({ noOp: true });
  });
});

describe("setIssueStatus", () => {
  it("sustituye el estado preservando etiquetas funcionales y financieras", async () => {
    const gh = fakeGh({ 632: ["area:cierre-resultados", "fin:F3", "status:testing"] });
    const result = await setIssueStatus({
      gh,
      number: 632,
      to: "por-liberar",
      promotionEvidence: { sha: "8d40ec19af4561b50fc63774f125d91b5ce8de06", evidence: { testing: true, financial: true } },
    });
    expect(result).toMatchObject({ from: "testing", to: "por-liberar", changed: true });
    expect(gh.calls[0].names).toEqual(["area:cierre-resultados", "fin:F3", "status:por-liberar"]);
  });

  it("es idempotente: no muta cuando el estado ya vigente", async () => {
    const gh = fakeGh({ 1: ["status:por-liberar", "fin:F2"] });
    const result = await setIssueStatus({ gh, number: 1, to: "por-liberar" });
    expect(result.changed).toBe(false);
    expect(gh.calls).toHaveLength(0);
  });

  it("detecta transición obsoleta contra el estado esperado", async () => {
    const gh = fakeGh({ 2: ["status:en-progreso"] });
    await expect(
      setIssueStatus({ gh, number: 2, to: "por-liberar", from: "testing" }),
    ).rejects.toMatchObject({ code: "STALE_TRANSITION" });
    expect(gh.calls).toHaveLength(0);
  });

  it("rechaza la asignación inicial sin allowInitial", async () => {
    const gh = fakeGh({ 3: ["bug"] });
    await expect(setIssueStatus({ gh, number: 3, to: "por-iniciar" })).rejects.toMatchObject({
      code: "NO_STATUS",
    });
    await expect(
      setIssueStatus({ gh, number: 3, to: "por-iniciar", allowInitial: true }),
    ).resolves.toMatchObject({ from: null, to: "por-iniciar", changed: true });
  });

  it("rechaza transición inválida sin mutar", async () => {
    const gh = fakeGh({ 4: ["status:por-iniciar"] });
    await expect(setIssueStatus({ gh, number: 4, to: "done" })).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
    });
    expect(gh.calls).toHaveLength(0);
  });

  it("recupera un cambio concurrente que preserva etiquetas ajenas", async () => {
    const scratch = { 5: ["status:testing"] };
    const gh = fakeGh(scratch);
    let writes = 0;
    const base = gh.replaceLabels.bind(gh);
    gh.replaceLabels = async (number, names) => {
      await base(number, names);
      writes += 1;
      if (writes === 1) scratch[number] = [...names, "bug", "capa:datos"];
    };
    const result = await setIssueStatus({
      gh,
      number: 5,
      to: "por-liberar",
      promotionEvidence: { sha: "8d40ec19af4561b50fc63774f125d91b5ce8de06", evidence: { testing: true, financial: true } },
    });
    expect(result.changed).toBe(true);
    expect([...scratch[5]].sort()).toEqual(["bug", "capa:datos", "status:por-liberar"]);
  });

  it("M2: jamás sobrescribe una transición canónica legítima concurrente", async () => {
    // Release aplica status:done en la ventana entre nuestro PUT y el
    // read-after-write: el reintento NO debe pisar ese estado ajeno.
    const gh = fakeGh({ 8: ["status:por-liberar", "fin:F3"] });
    const base = gh.replaceLabels.bind(gh);
    let writes = 0;
    gh.replaceLabels = async (number, names) => {
      await base(number, names);
      writes += 1;
      if (writes === 1) {
        // actor concurrente legítimo: sustituye por done preservando lo demás
        await base(number, ["fin:F3", "status:done"]);
      }
    };
    await expect(setIssueStatus({ gh, number: 8, to: "en-progreso" })).rejects.toMatchObject({
      code: "CONCURRENT_CHANGE",
    });
    expect((await gh.getIssueLabels(8)).sort()).toEqual(["fin:F3", "status:done"]);
  });

  it("falla cerrado ante un conflicto concurrente persistente", async () => {
    const gh = fakeGh({ 6: ["status:testing"] });
    const base = gh.replaceLabels.bind(gh);
    gh.replaceLabels = async (number, names) => {
      await base(number, [...names.filter((n) => !n.startsWith("status:")), "status:done"]);
    };
    await expect(
      setIssueStatus({
        gh,
        number: 6,
        to: "por-liberar",
        promotionEvidence: { sha: "8d40ec19af4561b50fc63774f125d91b5ce8de06", evidence: { testing: true, financial: true } },
      }),
    ).rejects.toMatchObject({
      code: "CONCURRENT_CHANGE",
    });
  });

  it("preserva el estado cuando otra etiqueta muta por separado", async () => {
    const gh = fakeGh({ 7: ["status:en-progreso", "fin:F1"] });
    await setIssueStatus({ gh, number: 7, to: "testing" });
    expect(gh.calls[0].names).toContain("fin:F1");
    expect(gh.calls[0].names).not.toContain("status:en-progreso");
  });
});

describe("planLabelRepair (m1)", () => {
  it("crea ausentes, repara divergentes y conserva vigentes", () => {
    const def = STATUS_LABELS["por-iniciar"];
    expect(planLabelRepair(null, def)).toBe("create");
    expect(planLabelRepair({ name: def.label, color: def.color, description: def.description }, def)).toBe("keep");
    expect(planLabelRepair({ name: def.label, color: "000000", description: def.description }, def)).toBe("repair");
    expect(planLabelRepair({ name: def.label, color: def.color, description: "rancia" }, def)).toBe("repair");
  });
});

describe("cierre de issues", () => {
  it("done sólo con completion demostrada; not_planned y duplicados son cancelado", () => {
    expect(statusForClosedIssue({ stateReason: "completed" })).toBe("done");
    expect(statusForClosedIssue({ stateReason: "not_planned" })).toBe("cancelado");
    expect(statusForClosedIssue({ stateReason: "completed", labelNames: ["duplicate"] })).toBe("cancelado");
    expect(statusForClosedIssue({ stateReason: undefined })).toBe("done");
  });
});

describe("compuerta de promoción por dictámenes (#931)", () => {
  const SHA = "8d40ec19af4561b50fc63774f125d91b5ce8de06";
  const evidenciaCompleta = { sha: SHA, evidence: { testing: true, financial: true } };
  const evidenciaSinFinanciero = { sha: SHA, evidence: { testing: true, financial: false } };

  it("rechaza promover a por-liberar sin ejecutar la comprobación de evidencia (fail-closed, sin bypass)", async () => {
    const gh = fakeGh({ 20: ["status:testing"] });
    await expect(setIssueStatus({ gh, number: 20, to: "por-liberar" })).rejects.toMatchObject({
      code: "MISSING_PROMOTION_EVIDENCE_CHECK",
    });
    expect(gh.calls).toHaveLength(0);
  });

  it("exige el SHA del candidato (40 hex) para promover a por-liberar", async () => {
    const gh = fakeGh({ 21: ["status:testing"] });
    await expect(
      setIssueStatus({
        gh,
        number: 21,
        to: "por-liberar",
        promotionEvidence: { evidence: { testing: true, financial: true } },
      }),
    ).rejects.toMatchObject({ code: "MISSING_CANDIDATE_SHA" });
    await expect(
      setIssueStatus({
        gh,
        number: 21,
        to: "por-liberar",
        promotionEvidence: { sha: "abc123", evidence: { testing: true, financial: true } },
      }),
    ).rejects.toMatchObject({ code: "MISSING_CANDIDATE_SHA" });
    expect(gh.calls).toHaveLength(0);
  });

  it("F3 exige dictamen de Integridad Financiera además de Testing", async () => {
    const gh = fakeGh({ 23: ["fin:F3", "status:testing"] });
    await expect(
      setIssueStatus({ gh, number: 23, to: "por-liberar", promotionEvidence: evidenciaSinFinanciero }),
    ).rejects.toMatchObject({ code: "MISSING_DICTAMEN_EVIDENCE" });
    expect(gh.calls).toHaveLength(0);
    await expect(
      setIssueStatus({ gh, number: 23, to: "por-liberar", promotionEvidence: evidenciaCompleta }),
    ).resolves.toMatchObject({ to: "por-liberar", changed: true });
    expect(gh.calls[0].names).toEqual(["fin:F3", "status:por-liberar"]);
  });

  it("F0 exige Testing pero no dictamen financiero", async () => {
    const gh = fakeGh({ 24: ["fin:F0", "status:testing"] });
    await expect(
      setIssueStatus({ gh, number: 24, to: "por-liberar", promotionEvidence: evidenciaSinFinanciero }),
    ).resolves.toMatchObject({ to: "por-liberar", changed: true });
  });

  it("la ausencia de Testing bloquea también en F0", async () => {
    const gh = fakeGh({ 25: ["fin:F0", "status:testing"] });
    await expect(
      setIssueStatus({
        gh,
        number: 25,
        to: "por-liberar",
        promotionEvidence: { sha: SHA, evidence: { testing: false, financial: true } },
      }),
    ).rejects.toMatchObject({ code: "MISSING_DICTAMEN_EVIDENCE" });
    expect(gh.calls).toHaveLength(0);
  });

  it("la idempotencia no exige evidencia cuando el estado ya es por-liberar", async () => {
    const gh = fakeGh({ 26: ["status:por-liberar"] });
    const result = await setIssueStatus({ gh, number: 26, to: "por-liberar" });
    expect(result.changed).toBe(false);
    expect(gh.calls).toHaveLength(0);
  });
});

// #900: toda transición REST encola la sincronización del tablero en la misma
// cola del reconciliador único; el fallo de encolado nunca falla la transición.
// (Los casos usan transiciones sin promoción: la compuerta #931 de
// por-liberar vive en la lib y ya tiene su propia cobertura.)
describe("transición con encolado automático del tablero (#900)", () => {
  it("encola en board-queue.json al cambiar el estado (sin corrida manual)", async () => {
    rmSync(queueFile, { force: true }); // aislamiento: sin cola previa
    const gh = fakeGh({ 901: ["status:testing"] });
    const { result, board } = await applyTransition({ gh, number: 901, to: "en-progreso", evidence: "QA13" });
    expect(result.changed).toBe(true);
    expect(board).toEqual({ queued: true, updated: false });
    const saved = JSON.parse(readFileSync(queueFile, "utf8"));
    expect(saved.pending).toHaveLength(1);
    expect(saved.pending[0]).toMatchObject({ issue: 901, target: "en-progreso", evidence: "QA13" });
  });

  it("no encola cuando la transición es no-op idempotente", async () => {
    rmSync(queueFile, { force: true });
    const gh = fakeGh({ 902: ["status:testing"] });
    const { result, board } = await applyTransition({ gh, number: 902, to: "testing" });
    expect(result.changed).toBe(false);
    expect(board).toBeUndefined();
    expect(existsSync(queueFile)).toBe(false);
  });

  it("falla suave: encolar que falla deja la transición aplicada y avisa", async () => {
    rmSync(queueFile, { force: true });
    writeFileSync(queueFile, "{corrupto", "utf8"); // cola ilegible: encolar debe fallar
    const gh = fakeGh({ 903: ["status:testing"] });
    const { result, board } = await applyTransition({ gh, number: 903, to: "en-progreso" });
    expect(result.changed).toBe(true); // la transición SÍ se aplicó
    expect(board.error).toMatch(/no se pudo encolar/);
  });
});
