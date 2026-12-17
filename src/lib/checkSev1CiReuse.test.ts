// #885 — Sev-1 CI evidence reuse by complete Git tree identity. Tests import
// the pure decisions from scripts/check-sev1-ci-reuse.cjs and pin the exact
// failure modes demanded by the issue: only an IDENTICAL complete tree, with
// correct provenance and a qualifying push-run on the accredited candidate,
// may skip the suites. Everything else fails closed. No network, no
// credentials — all evidence is synthetic.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "..", "..");
// The script is CJS with a guarded `main()`; requiring it must not execute
// anything networked (main only runs when the module is the process entry).
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { verifyReusableCi, verifySev1TreeReuse } = require(join(REPO_ROOT, "scripts", "check-sev1-ci-reuse.cjs"));

const CI_WORKFLOW = readFileSync(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");

const DISPATCH_SHA = "b".repeat(40);
const ACCREDITED_SHA = "a".repeat(40);
const SHARED_TREE = "d".repeat(40);
const OTHER_TREE = "e".repeat(40);

const pushRun = (id: number, overrides: Record<string, unknown> = {}) => ({
  id,
  name: "CI",
  path: ".github/workflows/ci.yml",
  event: "push",
  head_branch: "main",
  status: "completed",
  conclusion: "success",
  head_sha: ACCREDITED_SHA,
  ...overrides,
});

const suites = (id: number, overrides: Record<string, unknown> = {}) => ({
  [id]: [
    { name: "build-test", conclusion: "success" },
    { name: "rules-and-e2e", conclusion: "success" },
  ],
  ...overrides,
});

const reuse = (overrides: Record<string, unknown> = {}) =>
  verifySev1TreeReuse({
    dispatchSha: DISPATCH_SHA,
    accreditedSha: ACCREDITED_SHA,
    mainHeadSha: DISPATCH_SHA,
    dispatchTree: SHARED_TREE,
    accreditedTree: SHARED_TREE,
    accreditedIsAncestor: true,
    runs: [pushRun(301)],
    jobsByRunId: suites(301),
    ...overrides,
  });

describe("#885 reuso de evidencia Sev-1 por identidad completa de árbol (decisión pura)", () => {
  it("precedente 1.38.1: árbol idéntico + ancestro + push-run verde del acreditado → reuso aprobado", () => {
    const verdict = reuse();
    expect(verdict.ok).toBe(true);
    expect(verdict.evidence.join(" ")).toContain("301");
    // Tree identity is itself the workflow-identity proof: the CI workflow and
    // the job scripts are byte-identical between the dispatch and the
    // accredited candidate.
    expect(verdict.evidence.join(" ")).toContain("byte-id");
  });

  it("despacho sobre el propio commit acreditado (A === S) → aprobado", () => {
    expect(reuse({ dispatchSha: ACCREDITED_SHA, mainHeadSha: ACCREDITED_SHA }).ok).toBe(true);
  });

  it("árbol distinto → rechazado (un diff parcial o un guards-check no acreditan nada)", () => {
    const verdict = reuse({ accreditedTree: OTHER_TREE });
    expect(verdict.ok).toBe(false);
    expect(verdict.reasons.join(" ")).toContain("árboles");
  });

  it("árbol acreditado no resoluble (commit inalcanzable) → rechazado", () => {
    expect(reuse({ accreditedTree: null }).ok).toBe(false);
    expect(reuse({ dispatchTree: null }).ok).toBe(false);
  });

  it("el acreditado NO es ancestro del despacho (cherry-pick/historia no relacionada) → rechazado", () => {
    const verdict = reuse({ accreditedIsAncestor: false });
    expect(verdict.ok).toBe(false);
    expect(verdict.reasons.join(" ")).toContain("no es ancestro");
  });

  it("ascendencia indeterminable (fallo de git) → rechazado, nunca se infiere", () => {
    expect(reuse({ accreditedIsAncestor: null }).ok).toBe(false);
  });

  it("el despacho no es la punta vigente de origin/main → rechazado", () => {
    const verdict = reuse({ mainHeadSha: "f".repeat(40) });
    expect(verdict.ok).toBe(false);
    expect(verdict.reasons.join(" ")).toContain("no es la punta de origin/main");
  });

  it("punta de main no resoluble → rechazado", () => {
    expect(reuse({ mainHeadSha: null }).ok).toBe(false);
  });

  it("la evidencia del acreditado con evento pull_request NO acredita (igual que hoy)", () => {
    const verdict = reuse({ runs: [pushRun(302, { event: "pull_request", head_branch: "feature" })] });
    expect(verdict.ok).toBe(false);
    expect(verdict.reasons.join(" ")).toContain("SHA acreditado");
  });

  it("push solo-documentación del acreditado (run verde SIN las suites) → rechazado", () => {
    const verdict = reuse({
      runs: [pushRun(303)],
      jobsByRunId: { 303: [{ name: "env-select", conclusion: "success" }] },
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.reasons.join(" ")).toContain("solo-documentación");
  });

  it("suites fallidas del acreditado → rechazado", () => {
    const verdict = reuse({
      runs: [pushRun(304)],
      jobsByRunId: {
        304: [
          { name: "build-test", conclusion: "success" },
          { name: "rules-and-e2e", conclusion: "failure" },
        ],
      },
    });
    expect(verdict.ok).toBe(false);
  });

  it("corrida sin evidencia alguna para el acreditado → rechazado (desconocido ≠ cero)", () => {
    expect(reuse({ runs: [], jobsByRunId: {} }).ok).toBe(false);
  });

  it("workflow homónimo ajeno, otro SHA y suites omitidas no acreditan al acreditado", () => {
    expect(reuse({ runs: [pushRun(305, { path: ".github/workflows/escalation.yml" })] }).ok).toBe(false);
    expect(reuse({ runs: [pushRun(306, { head_sha: "c".repeat(40) })] }).ok).toBe(false);
    expect(
      reuse({
        runs: [pushRun(307)],
        jobsByRunId: {
          307: [
            { name: "build-test", conclusion: "skipped" },
            { name: "rules-and-e2e", conclusion: "skipped" },
          ],
        },
      }).ok
    ).toBe(false);
  });

  it("un hermano fallido antes del run verde del acreditado no deniega; jobs de otra corrida no rescatan", () => {
    expect(
      reuse({
        runs: [pushRun(308, { conclusion: "failure" }), pushRun(309)],
        jobsByRunId: { ...suites(309), 308: [{ name: "build-test", conclusion: "success" }] },
      }).ok
    ).toBe(true);
    expect(
      reuse({
        runs: [pushRun(310)],
        jobsByRunId: {
          311: [
            { name: "build-test", conclusion: "success" },
            { name: "rules-and-e2e", conclusion: "success" },
          ],
        },
      }).ok
    ).toBe(false);
  });

  it("SHAs malformados (despacho o acreditado) → rechazados estructuralmente", () => {
    expect(reuse({ dispatchSha: "abc123", mainHeadSha: "abc123" }).ok).toBe(false);
    expect(reuse({ accreditedSha: "xyz" }).ok).toBe(false);
  });
});

describe("#885 clavos de integración en ci.yml (despacho Sev-1 por árbol)", () => {
  it("declara el input sev1_reuse_tree como cadena opcional", () => {
    expect(CI_WORKFLOW).toMatch(/sev1_reuse_tree:\n\s+description: /);
    expect(CI_WORKFLOW).toContain("type: string");
  });

  it("release-ci-verify pasa el SHA acreditado al verificador con --tree-of", () => {
    expect(CI_WORKFLOW).toContain("--tree-of");
    expect(CI_WORKFLOW).toContain("check-sev1-ci-reuse.cjs --repo");
  });

  it("release-ci-verify también corre en modo árbol y sólo en dispatch de producción sobre main", () => {
    expect(CI_WORKFLOW).toContain("inputs.sev1_reuse_tree != ''");
    expect(CI_WORKFLOW).toContain("inputs.sev1_reuse_ci == true");
    expect(CI_WORKFLOW).toContain("inputs.release_reuse_ci == true");
  });

  it("build-test y rules-and-e2e se saltan también con reuso por árbol, sólo en dispatch de producción", () => {
    const skipCount = (CI_WORKFLOW.match(/inputs\.sev1_reuse_tree != ''/g) ?? []).length;
    // One occurrence in release-ci-verify's if, one in each suite job's skip
    // condition, and one in the ambiguity guard inside the verify step.
    expect(skipCount).toBeGreaterThanOrEqual(3);
    const buildIdx = CI_WORKFLOW.indexOf("  build-test:");
    const rulesIdx = CI_WORKFLOW.indexOf("  rules-and-e2e:");
    const buildBlock = CI_WORKFLOW.slice(buildIdx, rulesIdx);
    expect(buildBlock).toContain("inputs.sev1_reuse_tree != ''");
    expect(buildBlock).toContain("inputs.release_production == true");
  });

  it("modos de reuso ambiguos fallan cerrado dentro del paso de verificación", () => {
    const verifyStep = CI_WORKFLOW.slice(CI_WORKFLOW.indexOf("id: verify"));
    expect(verifyStep).toContain("Modo ambiguo");
  });

  it("ci-required recibe el input de árbol para su decisión pura", () => {
    expect(CI_WORKFLOW).toContain("CI_SEV1_REUSE_TREE: ${{ inputs.sev1_reuse_tree }}");
  });
});

describe("veredicto exact-SHA previo sigue intacto (regresión del extractor)", () => {
  it("camino verde, procedencia PR y SHA no-punta se comportan como en #227/#317", () => {
    expect(
      verifyReusableCi({ sha: ACCREDITED_SHA, headSha: ACCREDITED_SHA, runs: [pushRun(320)], jobsByRunId: suites(320) }).ok
    ).toBe(true);
    expect(
      verifyReusableCi({
        sha: ACCREDITED_SHA,
        headSha: ACCREDITED_SHA,
        runs: [pushRun(321, { event: "pull_request", head_branch: "feature" })],
        jobsByRunId: suites(321),
      }).ok
    ).toBe(false);
    expect(
      verifyReusableCi({ sha: ACCREDITED_SHA, headSha: "f".repeat(40), runs: [pushRun(322)], jobsByRunId: suites(322) }).ok
    ).toBe(false);
  });
});
