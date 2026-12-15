// #851 — Exact-SHA complete-CI evidence verifier contract. Tests import the
// pure decision from scripts/check-exact-sha-ci.cjs and pin the release-window
// integration: the gate runs before dispatch and fails closed. No network,
// no credentials — all evidence is synthetic.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "..", "..");
// The script is CJS with a guarded `main()`; requiring it must not execute
// anything networked (main only runs without --self-test flags because the
// require is via createRequire on the module — verified by these tests).
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { verifyExactShaCi } = require(join(REPO_ROOT, "scripts", "check-exact-sha-ci.cjs"));

const WORKFLOW = readFileSync(join(REPO_ROOT, ".github", "workflows", "release-window.yml"), "utf8");

const SHA = "a".repeat(40);
const REQUIRED_JOBS = ["build-test", "rules-and-e2e"];

const ciRun = (id: number, overrides: Record<string, unknown> = {}) => ({
  id,
  name: "CI",
  path: ".github/workflows/ci.yml",
  event: "pull_request",
  head_branch: "feature",
  status: "completed",
  conclusion: "success",
  head_sha: SHA,
  ...overrides,
});

const guardsRun = (id: number) => ({
  id,
  name: "PR guards",
  path: ".github/workflows/pr-guards.yml",
  event: "pull_request",
  head_branch: "feature",
  status: "completed",
  conclusion: "success",
  head_sha: SHA,
});

const jobs = (id: number, overrides: Record<string, unknown> = {}) => ({
  [id]: REQUIRED_JOBS.map((name) => ({ name, conclusion: "success" })),
  ...overrides,
});

describe("#851 verificador de evidencia CI por SHA (decisión pura)", () => {
  it("contrato del issue: SHA con sólo runs de guards → rechazado (el defecto demostrado)", () => {
    const verdict = verifyExactShaCi({
      sha: SHA,
      runs: [guardsRun(201)],
      jobsByRunId: { 201: [{ name: "closing-refs", conclusion: "success" }] },
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.reasons.join(" ")).toContain("PR guards");
  });

  it("contrato del issue: SHA con CI verde + guards → aceptado", () => {
    const verdict = verifyExactShaCi({
      sha: SHA,
      runs: [ciRun(202), guardsRun(203)],
      jobsByRunId: { ...jobs(202), 203: [{ name: "closing-refs", conclusion: "success" }] },
    });
    expect(verdict.ok).toBe(true);
    expect(verdict.evidence.join(" ")).toContain("202");
  });

  it("contrato del issue: SHA con CI roto + guards verde → rechazado", () => {
    const verdict = verifyExactShaCi({
      sha: SHA,
      runs: [ciRun(204, { conclusion: "failure" }), guardsRun(205)],
      jobsByRunId: {
        204: [{ name: "build-test", conclusion: "success" }, { name: "rules-and-e2e", conclusion: "failure" }],
        205: [{ name: "closing-refs", conclusion: "success" }],
      },
    });
    expect(verdict.ok).toBe(false);
  });

  it("contrato del issue: SHA sin runs → rechazado (desconocido ≠ cero)", () => {
    expect(verifyExactShaCi({ sha: SHA, runs: [], jobsByRunId: {} }).ok).toBe(false);
  });

  it("jobs de guards con nombres de suite NO rescatan un CI roto", () => {
    const verdict = verifyExactShaCi({
      sha: SHA,
      runs: [ciRun(206, { conclusion: "failure" }), guardsRun(207)],
      jobsByRunId: {
        206: [{ name: "build-test", conclusion: "success" }, { name: "rules-and-e2e", conclusion: "failure" }],
        207: [
          { name: "closing-refs", conclusion: "success" },
          { name: "build-test", conclusion: "success" },
          { name: "rules-and-e2e", conclusion: "success" },
        ],
      },
    });
    expect(verdict.ok).toBe(false);
  });

  it("cualquier procedencia (pull_request, push, dispatch) acredita; la suite en curso no", () => {
    expect(verifyExactShaCi({ sha: SHA, runs: [ciRun(208)], jobsByRunId: jobs(208) }).ok).toBe(true);
    expect(
      verifyExactShaCi({ sha: SHA, runs: [ciRun(209, { event: "workflow_dispatch", head_branch: "main" })], jobsByRunId: jobs(209) }).ok
    ).toBe(true);
    expect(
      verifyExactShaCi({ sha: SHA, runs: [ciRun(210, { status: "in_progress", conclusion: null })], jobsByRunId: {} }).ok
    ).toBe(false);
  });

  it("workflow homónimo ajeno, otro SHA, suites omitidas y jobs duplicados no acreditan", () => {
    expect(
      verifyExactShaCi({ sha: SHA, runs: [ciRun(211, { path: ".github/workflows/escalation.yml" })], jobsByRunId: jobs(211) }).ok
    ).toBe(false);
    expect(verifyExactShaCi({ sha: SHA, runs: [ciRun(212, { head_sha: "c".repeat(40) })], jobsByRunId: jobs(212) }).ok).toBe(false);
    expect(
      verifyExactShaCi({
        sha: SHA,
        runs: [ciRun(213)],
        jobsByRunId: { 213: [{ name: "build-test", conclusion: "skipped" }, { name: "rules-and-e2e", conclusion: "skipped" }] },
      }).ok
    ).toBe(false);
    expect(
      verifyExactShaCi({
        sha: SHA,
        runs: [ciRun(214)],
        jobsByRunId: {
          214: [
            { name: "build-test", conclusion: "success" },
            { name: "build-test", conclusion: "failure" },
            { name: "rules-and-e2e", conclusion: "success" },
          ],
        },
      }).ok
    ).toBe(false);
  });

  it("un hermano fallido antes del run verde no deniega; sha malformado se rechaza estructuralmente", () => {
    expect(
      verifyExactShaCi({
        sha: SHA,
        runs: [ciRun(215, { conclusion: "failure" }), ciRun(216)],
        jobsByRunId: { ...jobs(216), 215: [{ name: "build-test", conclusion: "success" }] },
      }).ok
    ).toBe(true);
    expect(verifyExactShaCi({ sha: "abc123", runs: [], jobsByRunId: {} }).ok).toBe(false);
  });
});

describe("#851 integración en release-window.yml (compuerta antes del despacho)", () => {
  it("la ventana invoca el verificador del SHA exacto ANTES del paso de despacho", () => {
    const gateIdx = WORKFLOW.indexOf("node scripts/check-exact-sha-ci.cjs");
    const dispatchIdx = WORKFLOW.indexOf("id: dispatch");
    expect(gateIdx).toBeGreaterThan(-1);
    expect(dispatchIdx).toBeGreaterThan(gateIdx);
  });

  it("la compuerta falla cerrado y no despacha cuando el SHA no tiene CI completo", () => {
    const gate = WORKFLOW.slice(WORKFLOW.indexOf("Verificar CI completo del SHA exacto"), WORKFLOW.indexOf("id: dispatch"));
    expect(gate).toContain("exit 1");
    expect(gate).toContain("fail-closed");
    // Se ejecuta también en dry-run (sólo el despacho se salta): la compuerta
    // es diagnosticable sin liberar nada.
    expect(gate).toContain("skip_reason == ''");
    expect(gate).not.toContain("dry_run");
  });

  it("el verificador exige ambas suites del workflow CI por identidad de ruta", () => {
    expect(WORKFLOW).toContain("check-exact-sha-ci.cjs --repo");
  });
});
