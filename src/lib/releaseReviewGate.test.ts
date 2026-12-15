import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { verifyExactShaCiEvidence, changedFilesFromNameStatus, dedupeMergedPulls, evaluateReleaseReviewGate, financialClassForPullData, financialClassesFromReview, isNonProductReleasePull, linkedIssueNumbers, mergedPulls, validateDirectCommits, type ReleasePullRequest } from "../../scripts/release-review-gate.mjs";

const headSha = "a".repeat(40);
let nextReviewId = 1;

function review(
  role: "code" | "ux" | "financial" | "release",
  author: string,
  state: "APPROVED" | "CHANGES_REQUESTED",
  commitId = headSha,
  sessionId: string | null = `00000000-0000-4000-8000-${String(nextReviewId).padStart(12, "0")}`,
) {
  const reviewId = nextReviewId++;
  return {
    reviewId,
    author,
    state,
    commitId,
    body: `Store-OS-${role === "financial" ? "Financial" : role.toUpperCase()}: ${state === "APPROVED" ? "APPROVED" : "REJECTED"}${role === "financial" ? "\nStore-OS-Financial-Class: F3" : ""}\n${sessionId ? `Store-OS-Session: ${sessionId}` : ""}`,
    sessionId,
    submittedAt: "2026-12-11T12:00:00Z",
  };
}

function candidate(overrides: Partial<ReleasePullRequest> = {}): ReleasePullRequest {
  return {
    number: 900,
    author: "developer",
    headSha,
    financialClass: "F1",
    developmentSessionId: "00000000-0000-4000-8000-999999999999",
    reviews: [review("code", "code-reviewer", "APPROVED"), review("ux", "ux-reviewer", "APPROVED"), review("release", "release-reviewer", "APPROVED")],
    ...overrides,
  };
}

describe("release review gate", () => {
  it("excluye PRs que solo cambian documentación o metadatos de versión", () => {
    expect(isNonProductReleasePull(["LOOPS.md", "docs/runbook-release-window.md"])).toBe(true);
    expect(isNonProductReleasePull(["package.json", "src/releases/releases.json"])).toBe(true);
    expect(isNonProductReleasePull(["src/app/firebase/firestoreData.ts", "LOOPS.md"])).toBe(false);
    expect(isNonProductReleasePull([])).toBe(false);
  });

  it("trata cada marcador financiero como una evidencia independiente", () => {
    expect(financialClassesFromReview("Store-OS-Financial-Class: F3\nStore-OS-Financial-Class: F3")).toEqual(["F3", "F3"]);
    expect(financialClassesFromReview("Store-OS-Financial-Class: F3\n\nStore-OS-Financial-Class: F2")).toEqual(["F3", "F2"]);
    expect(financialClassesFromReview("Store-OS-Financial-Class: F0\nStore-OS-Financial-Class: F1")).toEqual(["F0", "F1"]);
  });

  it("conserva la fusión más reciente si una PR aparece más de una vez en el lote", () => {
    const recent = { number: 900, mergeSha: "new-merge", headSha: "new-head" };
    const old = { number: 900, mergeSha: "old-merge", headSha: "old-head" };
    expect(dedupeMergedPulls([recent, old])).toEqual([recent]);
  });

  it("no exime un renombre de código hacia docs como cambio solo documental", () => {
    const files = changedFilesFromNameStatus("R100\0src/critical.ts\0docs/critical.md\0M\0docs/runbook.md\0");
    expect(files).toEqual([
      { status: "R100", filename: "src/critical.ts" },
      { status: "R100", filename: "docs/critical.md" },
      { status: "M", filename: "docs/runbook.md" },
    ]);
    expect(isNonProductReleasePull(files)).toBe(false);
    expect(isNonProductReleasePull([{ status: "modified", filename: "docs/runbook.md" }])).toBe(true);
  });

  // #317: ordinary windows merge `chore(release)` bumps as direct first-parent
  // commits on main; the gate must exempt exactly those and stay fail-closed
  // for any other direct commit.
  describe("mergedPulls ante commits directos de main", () => {
    function initRepo() {
      const dir = mkdtempSync(join(tmpdir(), "gate-317-"));
      const git = (args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
      git(["init", "-q", "-b", "main"]);
      git(["config", "user.email", "gate@example.test"]);
      git(["config", "user.name", "Gate Test"]);
      writeFileSync(join(dir, "package.json"), "{}\n");
      git(["add", "."]);
      git(["commit", "-q", "-m", "base"]);
      return { dir, git };
    }

    it("exime un bump chore(release) directo junto a PRs verificables", () => {
      const { dir, git } = initRepo();
      // A real PR-shaped merge of a product change.
      git(["checkout", "-q", "-b", "feat/pr-1"]);
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src", "app.ts"), "export {};\n");
      git(["add", "."]);
      git(["commit", "-q", "-m", "feat: product change"]);
      git(["checkout", "-q", "main"]);
      git(["merge", "-q", "--no-ff", "-m", "Merge pull request #1 from store/feat-pr-1", "feat/pr-1"]);
      // A direct release-metadata bump on main's first parent.
      writeFileSync(join(dir, "package.json"), '{"version":"1.35.0"}\n');
      git(["add", "."]);
      git(["commit", "-q", "-m", "chore(release): 1.35.0"]);
      git(["tag", "release/last", "main~2"]);

      const pulls = mergedPulls("release/last..main", dir);
      expect(pulls.map((pull) => pull.number)).toEqual([1]);
      rmSync(dir, { recursive: true, force: true });
    });

    it("falla cerrada ante un commit directo que cambia producto", () => {
      const { dir, git } = initRepo();
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src", "app.ts"), "export {};\n");
      git(["add", "."]);
      git(["commit", "-q", "-m", "direct product change"]);
      git(["tag", "release/last", "main~1"]);

      expect(() => mergedPulls("release/last..main", dir)).toThrow(/commits directos no autorizados/);
      rmSync(dir, { recursive: true, force: true });
    });
  });

  it("permite commits directos solo de metadatos autorizados y docs dentro del lote", () => {
    expect(() => validateDirectCommits([
      { sha: "release-bump", files: changedFilesFromNameStatus("M\0package.json\0M\0package-lock.json\0M\0src/releases/releases.json\0") },
      { sha: "release-doc", files: changedFilesFromNameStatus("M\0docs/runbook-release-window.md\0") },
    ])).not.toThrow();
  });

  it("rechaza commits directos con cambios de producto aunque también incluyan metadatos", () => {
    expect(() => validateDirectCommits([
      { sha: "unauthorized", files: changedFilesFromNameStatus("M\0src/lib/money.ts\0M\0package.json\0") },
    ])).toThrow(/commits directos no autorizados: .*archivos fuera de la lista permitida/);
  });

  it("lee todas las historias citadas en la línea Refs", () => {
    expect(linkedIssueNumbers("Refs #752, #793, #191\ntexto #55 no vinculado")).toEqual([752, 793, 191]);
  });

  it("valida la clase de la PR contra todas sus historias y toma la exposición mayor", () => {
    const pull = { body: "Refs #752, #629", labels: [{ name: "fin:F3" }] };
    const issues = new Map([
      [752, { labels: [{ name: "fin:F1" }] }],
      [629, { labels: [{ name: "fin:F3" }] }],
    ]);
    expect(financialClassForPullData(pull, issues)).toBe("F3");
    expect(financialClassForPullData({ ...pull, labels: [{ name: "fin:F1" }] }, issues)).toBeNull();
    expect(financialClassForPullData(pull, new Map([[752, issues.get(752)!]]))).toBeNull();
  });

  it("mantiene el gate de dictámenes antes del despacho de producción", () => {
    const workflow = readFileSync(resolve(process.cwd(), ".github/workflows/release-window.yml"), "utf8");
    const gateIndex = workflow.indexOf("node scripts/release-review-gate.mjs");
    const dispatchIndex = workflow.indexOf("node scripts/release-window-dispatch.mjs");
    expect(gateIndex).toBeGreaterThan(-1);
    expect(gateIndex).toBeLessThan(dispatchIndex);
  });

  it("permite revisión vigente de Código y UX con clasificación financiera", () => {
    expect(evaluateReleaseReviewGate([candidate()])).toEqual({ eligible: true, blockers: [] });
  });

  it("acepta dictámenes de sesiones distintas publicados como COMMENTED por la cuenta dueña del PR", () => {
    const reviews = [
      { ...review("code", "shared-owner", "APPROVED"), state: "COMMENTED" },
      { ...review("ux", "shared-owner", "APPROVED"), state: "COMMENTED" },
      review("release", "shared-owner", "APPROVED"),
    ];
    expect(evaluateReleaseReviewGate([candidate({ reviews })])).toEqual({ eligible: true, blockers: [] });
  });

  it("acepta UX como NO_APLICA cuando la persona revisora firma su veredicto en el head actual", () => {
    const reviews = [
      review("code", "code-reviewer", "APPROVED"),
      { ...review("ux", "ux-reviewer", "APPROVED"), body: "Store-OS-UX: NO_APLICA\nJustificación: workflow sin interfaz de operador.\nStore-OS-Session: 00000000-0000-4000-8000-000000000042" },
      review("release", "release-reviewer", "APPROVED"),
    ];
    expect(evaluateReleaseReviewGate([candidate({ financialClass: "F0", reviews })])).toEqual({ eligible: true, blockers: [] });
  });

  it("rechaza UX como NO_APLICA cuando falta una justificación", () => {
    const reviews = [
      review("code", "code-reviewer", "APPROVED"),
      { ...review("ux", "ux-reviewer", "APPROVED"), body: "Store-OS-UX: NO_APLICA\nStore-OS-Session: 00000000-0000-4000-8000-000000000042" },
      review("release", "release-reviewer", "APPROVED"),
    ];
    const result = evaluateReleaseReviewGate([candidate({ financialClass: "F0", reviews })]);
    expect(result.eligible).toBe(false);
    expect(result.blockers).toContain("PR #900: UX NO_APLICA requiere una justificación en el dictamen vigente");
  });

  it("rechaza UX como NO_APLICA con una justificación vacía", () => {
    const reviews = [
      review("code", "code-reviewer", "APPROVED"),
      { ...review("ux", "ux-reviewer", "APPROVED"), body: "Store-OS-UX: NO_APLICA\nJustificación:   \nStore-OS-Session: 00000000-0000-4000-8000-000000000042" },
      review("release", "release-reviewer", "APPROVED"),
    ];
    const result = evaluateReleaseReviewGate([candidate({ financialClass: "F0", reviews })]);
    expect(result.eligible).toBe(false);
    expect(result.blockers).toContain("PR #900: UX NO_APLICA requiere una justificación en el dictamen vigente");
  });

  it("falla cerrado cuando falta una clase financiera", () => {
    const { eligible, blockers } = evaluateReleaseReviewGate([candidate({ financialClass: null })]);
    expect(eligible).toBe(false);
    expect(blockers).toContain("PR #900: falta clasificación fin:F0–F3");
  });

  it.each(["F2", "F3"] as const)("exige Integridad Financiera para %s", (financialClass) => {
    const result = evaluateReleaseReviewGate([candidate({ financialClass })]);
    expect(result.eligible).toBe(false);
    expect(result.blockers).toContain(`PR #900: falta dictamen de Integridad Financiera aprobado en el head SHA actual para ${financialClass}`);
  });

  it("rechaza dictámenes aprobados sobre un SHA anterior", () => {
    const staleReviews = [review("code", "code-reviewer", "APPROVED", "b".repeat(40)), review("ux", "ux-reviewer", "APPROVED", "b".repeat(40))];
    const result = evaluateReleaseReviewGate([candidate({ reviews: staleReviews })]);
    expect(result.eligible).toBe(false);
    expect(result.blockers).toContain("PR #900: falta dictamen de Código aprobado en el head SHA actual");
    expect(result.blockers).toContain("PR #900: falta dictamen de UX aprobado en el head SHA actual");
  });

  it("rechaza dictamen más reciente que solicita cambios", () => {
    const reviews = [
      review("code", "code-reviewer", "APPROVED"),
      { ...review("code", "code-reviewer", "CHANGES_REQUESTED"), submittedAt: "2026-12-11T12:01:00Z" },
      review("ux", "ux-reviewer", "APPROVED"),
    ];
    const result = evaluateReleaseReviewGate([candidate({ reviews })]);
    expect(result.eligible).toBe(false);
    expect(result.blockers).toContain("PR #900: falta dictamen de Código aprobado en el head SHA actual");
  });

  it("rechaza una solicitud de cambios vigente aunque no use el marcador de rol", () => {
    const reviews = [
      review("code", "code-reviewer", "APPROVED"),
      { reviewId: nextReviewId++, author: "other-reviewer", state: "CHANGES_REQUESTED", commitId: headSha, body: "blocker", submittedAt: "2026-12-11T12:01:00Z" },
      review("ux", "ux-reviewer", "APPROVED"),
    ];
    const result = evaluateReleaseReviewGate([candidate({ reviews })]);
    expect(result.eligible).toBe(false);
    expect(result.blockers).toContain("PR #900: hay una solicitud de cambios vigente en el head SHA actual");
  });

  it("acepta sesiones distintas que usan la misma cuenta de GitHub cuando cada rol tiene su review separada", () => {
    const reviews = [
      review("code", "shared-github-account", "APPROVED"),
      review("ux", "shared-github-account", "APPROVED"),
      review("financial", "shared-github-account", "APPROVED"),
      review("release", "shared-github-account", "APPROVED"),
    ];
    const result = evaluateReleaseReviewGate([candidate({ financialClass: "F3", reviews })]);
    expect(result).toEqual({ eligible: true, blockers: [] });
  });

  it("rechaza roles y revisiones que señalan la misma sesión aunque usen reviews separadas", () => {
    const sameSession = "00000000-0000-4000-8000-000000000123";
    const reviews = [
      review("code", "shared-github-account", "APPROVED", headSha, sameSession),
      review("ux", "shared-github-account", "APPROVED", headSha, sameSession),
      review("financial", "shared-github-account", "APPROVED", headSha, sameSession),
      review("release", "shared-github-account", "APPROVED", headSha, sameSession),
    ];
    const result = evaluateReleaseReviewGate([candidate({ financialClass: "F3", developmentSessionId: sameSession, reviews })]);
    expect(result.eligible).toBe(false);
    expect(result.blockers).toContain("PR #900: la sesión de Development debe ser distinta de todas las sesiones revisoras");
    expect(result.blockers).toContain("PR #900: Code, UX, Integridad Financiera y Release requieren sesiones distintas");
  });

  it("falla cerrado si faltan los IDs de la fuente de sesiones", () => {
    const reviews = [
      review("code", "shared-github-account", "APPROVED", headSha, null),
      review("ux", "shared-github-account", "APPROVED", headSha, null),
      review("release", "shared-github-account", "APPROVED", headSha, null),
    ];
    const result = evaluateReleaseReviewGate([candidate({ developmentSessionId: null, reviews })]);
    expect(result.eligible).toBe(false);
    expect(result.blockers).toContain("PR #900: falta sesión de Development verificable en el handoff");
    expect(result.blockers).toContain("PR #900: falta sesión verificable en el dictamen code");
    expect(result.blockers).toContain("PR #900: falta sesión verificable en el dictamen ux");
    expect(result.blockers).toContain("PR #900: falta sesión verificable en el dictamen release");
  });

  it("no permite cubrir varios roles con una sola review", () => {
    const oneReview = review("code", "shared-github-account", "APPROVED");
    oneReview.body = "Store-OS-Code: APPROVED\nStore-OS-UX: APPROVED\nStore-OS-Financial: APPROVED";
    const result = evaluateReleaseReviewGate([candidate({ financialClass: "F3", reviews: [oneReview] })]);
    expect(result.eligible).toBe(false);
    expect(result.blockers).toContain("PR #900: Código, UX e Integridad Financiera deben quedar en reviews separadas");
  });

  it("acepta dictamen F2 cuando coincide con la clasificación de la historia", () => {
    const reviews = [
      review("code", "code-reviewer", "APPROVED"),
      review("ux", "ux-reviewer", "APPROVED"),
      { ...review("financial", "financial-reviewer", "APPROVED"), body: "Store-OS-Financial: APPROVED\nStore-OS-Financial-Class: F2\nStore-OS-Session: 00000000-0000-4000-8000-000000000044" },
      review("release", "release-reviewer", "APPROVED"),
    ];
    expect(evaluateReleaseReviewGate([candidate({ financialClass: "F2", reviews })])).toEqual({ eligible: true, blockers: [] });
  });

  it("rechaza un dictamen financiero F2 como evidencia de una historia F3", () => {
    const reviews = [
      review("code", "code-reviewer", "APPROVED"),
      review("ux", "ux-reviewer", "APPROVED"),
      { ...review("financial", "financial-reviewer", "APPROVED"), body: "Store-OS-Financial: APPROVED\nStore-OS-Financial-Class: F2\nStore-OS-Session: 00000000-0000-4000-8000-000000000043" },
      review("release", "release-reviewer", "APPROVED"),
    ];
    const result = evaluateReleaseReviewGate([candidate({ financialClass: "F3", reviews })]);
    expect(result.eligible).toBe(false);
    expect(result.blockers).toContain("PR #900: falta dictamen de Integridad Financiera aprobado en el head SHA actual para F3");
  });

  it("permite F3 cuando las tres lentes independientes aprueban el mismo head SHA", () => {
    const reviews = [
      review("code", "code-reviewer", "APPROVED"),
      review("ux", "ux-reviewer", "APPROVED"),
      review("financial", "financial-reviewer", "APPROVED"),
      review("release", "release-reviewer", "APPROVED"),
    ];
    expect(evaluateReleaseReviewGate([candidate({ financialClass: "F3", reviews })])).toEqual({ eligible: true, blockers: [] });
  });

  it.each([
    ["Code", "Store-OS-Code: APPROVED", "Store-OS-Code: REJECTED"],
    ["UX", "Store-OS-UX: APPROVED", "Store-OS-UX: REJECTED"],
    ["Financial", "Store-OS-Financial: APPROVED", "Store-OS-Financial: REJECTED"],
    ["Release", "Store-OS-Release: APPROVED", "Store-OS-Release: REJECTED"],
  ])("rechaza marcadores de rol contradictorios en una misma review (%s)", (_role, approved, rejected) => {
    const reviews = [
      review("code", "code-reviewer", "APPROVED"),
      review("ux", "ux-reviewer", "APPROVED"),
      review("financial", "financial-reviewer", "APPROVED"),
      review("release", "release-reviewer", "APPROVED"),
    ];
    const markerName = approved.split(":")[0].toLowerCase();
    const target = reviews.find((item) => item.body.toLowerCase().startsWith(markerName));
    expect(target).toBeDefined();
    target!.body = `${approved}\n${rejected}\n${target!.body.split("\n").slice(1).join("\n")}`;

    const result = evaluateReleaseReviewGate([candidate({ financialClass: "F3", reviews })]);
    expect(result.eligible).toBe(false);
    expect(result.blockers).toContain(`PR #900: una review contiene marcadores duplicados o contradictorios para ${_role.toLowerCase()}`);
  });

  it.each([
    "Store-OS-Financial: APPROVED\nStore-OS-Financial-Class: F3\nStore-OS-Financial-Class: F3\nStore-OS-Session: 00000000-0000-4000-8000-000000000043",
    "Store-OS-Financial: APPROVED\nStore-OS-Financial-Class: F3\nStore-OS-Financial-Class: F2\nStore-OS-Session: 00000000-0000-4000-8000-000000000043",
  ])("rechaza dictámenes financieros con marcadores duplicados o discordantes", (financialBody) => {
    const reviews = [
      review("code", "code-reviewer", "APPROVED"),
      review("ux", "ux-reviewer", "APPROVED"),
      { ...review("financial", "financial-reviewer", "APPROVED"), body: financialBody },
      review("release", "release-reviewer", "APPROVED"),
    ];
    const result = evaluateReleaseReviewGate([candidate({ financialClass: "F3", reviews })]);
    expect(result.eligible).toBe(false);
    expect(result.blockers).toContain("PR #900: falta dictamen de Integridad Financiera aprobado en el head SHA actual para F3");
  });

  it.each([["F2", "F0"], ["F3", "F1"]] as const)(
    "falla cerrado si una review financiera mezcla %s con %s",
    (declaredClass, conflictingClass) => {
      const financialBody = `Store-OS-Financial: APPROVED\nStore-OS-Financial-Class: ${declaredClass}\nStore-OS-Financial-Class: ${conflictingClass}\nStore-OS-Session: 00000000-0000-4000-8000-000000000043`;
      const reviews = [
        review("code", "code-reviewer", "APPROVED"),
        review("ux", "ux-reviewer", "APPROVED"),
        { ...review("financial", "financial-reviewer", "APPROVED"), body: financialBody },
        review("release", "release-reviewer", "APPROVED"),
      ];
      const result = evaluateReleaseReviewGate([candidate({ financialClass: declaredClass, reviews })]);
      expect(result.eligible).toBe(false);
      expect(result.blockers).toContain(`PR #900: falta dictamen de Integridad Financiera aprobado en el head SHA actual para ${declaredClass}`);
    },
  );
});

describe("#851 wiring — evidencia CI completa por SHA exacto en el gate", () => {
  const SHA = "a".repeat(40);
  const ciRun = (id: number, overrides: Record<string, unknown> = {}) => ({
    id, name: "CI", path: ".github/workflows/ci.yml", status: "completed", conclusion: "success", head_sha: SHA, html_url: `run-${id}`,
    ...overrides,
  });
  const guardsRun = (id: number) => ({
    id, name: "PR guards", path: ".github/workflows/pr-guards.yml", status: "completed", conclusion: "success", head_sha: SHA,
  });
  const greenJobs = { 1: [{ name: "build-test", conclusion: "success" }, { name: "rules-and-e2e", conclusion: "success" }] };

  it("acepta: run del workflow CI verde con ambas suites únicas en success", () => {
    const verdict = verifyExactShaCiEvidence({ sha: SHA, runs: [guardsRun(9), ciRun(1)], jobsByRunId: greenJobs });
    expect(verdict.ok).toBe(true);
    expect(verdict.evidence).toContain("build-test y rules-and-e2e");
  });

  it("rechaza: sólo PR guards verde (el defecto demostrado de #841)", () => {
    const verdict = verifyExactShaCiEvidence({ sha: SHA, runs: [guardsRun(9)], jobsByRunId: {} });
    expect(verdict.ok).toBe(false);
    expect(verdict.reasons.join(" ")).toContain("PR guards");
  });

  it("rechaza: CI rojo + guards verde; y sin runs", () => {
    const red = verifyExactShaCiEvidence({ sha: SHA, runs: [ciRun(1, { conclusion: "failure" }), guardsRun(9)], jobsByRunId: greenJobs });
    expect(red.ok).toBe(false);
    const none = verifyExactShaCiEvidence({ sha: SHA, runs: [], jobsByRunId: {} });
    expect(none.ok).toBe(false);
  });

  it("rechaza: job requerido ausente, duplicado o reprobado dentro del run verde", () => {
    expect(verifyExactShaCiEvidence({ sha: SHA, runs: [ciRun(1)], jobsByRunId: { 1: [{ name: "build-test", conclusion: "success" }] } }).ok).toBe(false);
    expect(verifyExactShaCiEvidence({ sha: SHA, runs: [ciRun(1)], jobsByRunId: { 1: [...greenJobs[1], { name: "build-test", conclusion: "success" }] } }).ok).toBe(false);
    expect(verifyExactShaCiEvidence({ sha: SHA, runs: [ciRun(1)], jobsByRunId: { 1: [{ name: "build-test", conclusion: "success" }, { name: "rules-and-e2e", conclusion: "failure" }] } }).ok).toBe(false);
  });

  it("rechaza un workflow ajeno con el mismo nombre «CI» y SHA truncado", () => {
    const foreign = ciRun(1, { path: ".github/workflows/other-ci.yml" });
    expect(verifyExactShaCiEvidence({ sha: SHA, runs: [foreign], jobsByRunId: greenJobs }).ok).toBe(false);
    expect(verifyExactShaCiEvidence({ sha: SHA.slice(0, 8), runs: [ciRun(1)], jobsByRunId: greenJobs }).ok).toBe(false);
  });
});
