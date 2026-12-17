#!/usr/bin/env node
// #227/#317 — same-SHA CI reuse guard. #885 — reuse by complete Git tree
// identity. A release dispatch may skip the suites ONLY when the trusted
// evidence already exists, in one of two fail-closed modes:
//
//   Exact-SHA mode (default): the dispatched commit itself already passed the
//   suites on a push to main.
//   Tree mode (--tree-of <accreditedSha>): the dispatched commit S is the
//   current tip of origin/main and its COMPLETE tree is identical to an
//   accredited candidate A that passed the suites on a push to main, with A
//   an ancestor of S (or A === S). Tree identity guarantees the CI workflow
//   and the evidence-dependent job scripts are byte-identical between S and A
//   (verified per the #885 handoff: compare `git rev-parse <commit>^{tree}`
//   identifiers; a partial diff proves nothing).
//
// This script FAILS CLOSED: missing evidence, ambiguous mode, unreachable
// commit, different tree, or broken provenance → no deploy. Unknown is never
// green.
//
// What exact-SHA mode proves before allowing reuse:
//   1. --sha is a full 40-char commit id.
//   2. The dispatched commit IS the current tip of origin/main (freshness:
//      containment releases the hotfix that just landed, never a stale SHA).
//   3. At least one COMPLETED + SUCCESSFUL run of THIS workflow ("CI") exists
//      for that exact sha with event == "push" (main provenance — never a PR).
//   4. That run's jobs include "build-test" AND "rules-and-e2e", both
//      "success" — a documentary-only push yields a green run WITHOUT those
//      jobs and must NOT qualify as reusable CI.
//
// What tree mode additionally proves (all mandatory, no partial pass):
//   5. --tree-of is a full 40-char commit id, resolved server-side here via
//      git in the runner — client-side claims are never trusted.
//   6. S is still the current tip of origin/main at verification time (the
//      evidence cannot predate a protection or workflow change on main).
//   7. `git rev-parse S^{tree}` === `git rev-parse A^{tree}` (complete tree
//      identity — not a diff, not partial).
//   8. A is an ancestor of S or A === S (procedence: S is a merge or
//      fast-forward descendant of the accredited candidate; unrelated or
//      cherry-picked histories never qualify).
//   9. The SAME trusted CI evidence requirements as exact-SHA mode, evaluated
//      on A (completed+successful "CI" push run on main with both required
//      jobs unique and successful; PR-only evidence never qualifies).
//
// Usage (from the workflow, on the dispatched commit):
//   node scripts/check-sev1-ci-reuse.cjs --repo owner/repo --sha $GITHUB_SHA
//   node scripts/check-sev1-ci-reuse.cjs --repo owner/repo --sha $GITHUB_SHA --tree-of <accreditedSha>
//   GH_TOKEN with actions:read is required (the workflow's GITHUB_TOKEN has it).
// Offline pure-logic check: node scripts/check-sev1-ci-reuse.cjs --self-test
"use strict";

const { execFileSync, spawnSync } = require("node:child_process");

const REQUIRED_JOBS = ["build-test", "rules-and-e2e"];
const WORKFLOW_NAME = "CI";
// H1 (adversarial): identity is pinned by PATH, not just display name — a
// foreign workflow named "CI" must never supply release evidence.
const WORKFLOW_PATH = ".github/workflows/ci.yml";

function argumentValue(flag) {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : null;
}

function failWith(message) {
  console.error(message);
  process.exit(1);
}

function isFullSha(value) {
  return /^[0-9a-f]{40}$/.test(value ?? "");
}

/**
 * Shared evidence core for both modes: over already-fetched runs and jobs,
 * find the reusable push-of-main run for `sha`. Structural reasons live in
 * the callers; per-run notes are informational — a non-reusable sibling run
 * (e.g. the same SHA pushed to a backup branch) must NOT deny a release that
 * has valid evidence (H2, adversarial: order-dependent denial).
 * @param {{sha: string, runs: Array<any>, jobsByRunId: Record<string, Array<any>>}} input
 * @returns {{reusableRun: any|null, hadQualifying: boolean, notes: string[], evidence: string[]}}
 */
function findReusableRun({ sha, runs, jobsByRunId }) {
  const notes = [];
  const evidence = [];
  const qualifying = (runs ?? []).filter(
    (run) =>
      run.head_sha === sha &&
      run.name === WORKFLOW_NAME &&
      run.path === WORKFLOW_PATH &&
      run.event === "push" &&
      run.head_branch === "main" &&
      run.status === "completed" &&
      run.conclusion === "success"
  );
  if (qualifying.length === 0) {
    return { reusableRun: null, hadQualifying: false, notes, evidence };
  }
  for (const run of qualifying) {
    const jobs = jobsByRunId[run.id] ?? [];
    const blocking = [];
    for (const required of REQUIRED_JOBS) {
      // H3 (adversarial): duplicate job names must never average out to
      // success — uniqueness is part of the evidence.
      const matches = jobs.filter((job) => job.name === required);
      if (matches.length === 0) blocking.push(`sin job ${required}`);
      else if (matches.length > 1) blocking.push(`${required} duplicado (${matches.length} jobs con ese nombre)`);
      else if (matches[0].conclusion !== "success") blocking.push(`${required}=${matches[0].conclusion}`);
    }
    if (blocking.length === 0) {
      evidence.push(`run ${run.id} (push de main, exitoso): ${REQUIRED_JOBS.join(" y ")} en success — ${run.html_url ?? run.url ?? ""}`);
      return { reusableRun: run, hadQualifying: true, notes, evidence };
    }
    notes.push(`run ${run.id} no reutilizable: ${blocking.join(" · ")}`);
  }
  return { reusableRun: null, hadQualifying: true, notes, evidence };
}

/**
 * Pure decision over already-fetched evidence. Everything the guard concludes
 * lives here so --self-test can pin it without touching the network.
 * @param {{sha: string, headSha: string, runs: Array<any>, jobsByRunId: Record<string, Array<any>>}} input
 * @returns {{ok: boolean, reasons: string[], evidence: string[]}}
 */
function verifyReusableCi({ sha, headSha, runs, jobsByRunId }) {
  const structuralReasons = [];
  if (!isFullSha(sha)) {
    structuralReasons.push(`--sha no es un id de commit completo (40 hex): "${sha}"`);
  }
  if (!headSha) {
    structuralReasons.push("no se pudo resolver la punta de origin/main");
  } else if (sha && headSha !== sha) {
    structuralReasons.push(`el commit despachado (${sha ? sha.slice(0, 8) : "?"}) no es la punta de origin/main (${headSha.slice(0, 8)}): despacha desde la punta tras integrar el hotfix`);
  }
  const runVerdict = findReusableRun({ sha, runs, jobsByRunId });
  if (!runVerdict.hadQualifying) {
    structuralReasons.push(`no hay corrida COMPLETADA y EXITOSA de "${WORKFLOW_NAME}" (${WORKFLOW_PATH}, push de main) para este commit`);
  } else if (!runVerdict.reusableRun) {
    structuralReasons.push("ninguna corrida del commit tiene ambas suites únicas y en success (un push solo-documentación da run verde SIN esos jobs: no cuenta)");
  }
  return { ok: structuralReasons.length === 0 && runVerdict.reusableRun !== null, reasons: [...structuralReasons, ...runVerdict.notes], evidence: runVerdict.evidence };
}

/**
 * #885 — pure tree-reuse decision over already-resolved facts. `dispatchTree`
 * and `accreditedTree` are complete-tree ids resolved via git in the runner;
 * `accreditedIsAncestor` is true/false/null where null means git could not
 * decide (unknown denies, it never approves). The trusted evidence for the
 * accredited candidate uses exactly the same requirements as exact-SHA mode.
 * @param {{
 *   dispatchSha: string,
 *   accreditedSha: string,
 *   mainHeadSha: string,
 *   dispatchTree: string|null,
 *   accreditedTree: string|null,
 *   accreditedIsAncestor: boolean|null,
 *   runs: Array<any>,
 *   jobsByRunId: Record<string, Array<any>>,
 * }} input
 * @returns {{ok: boolean, reasons: string[], evidence: string[]}}
 */
function verifySev1TreeReuse({ dispatchSha, accreditedSha, mainHeadSha, dispatchTree, accreditedTree, accreditedIsAncestor, runs, jobsByRunId }) {
  const structuralReasons = [];
  const evidence = [];
  if (!isFullSha(dispatchSha)) {
    structuralReasons.push(`--sha no es un id de commit completo (40 hex): "${dispatchSha}"`);
  }
  if (!isFullSha(accreditedSha)) {
    structuralReasons.push(`--tree-of no es un id de commit completo (40 hex): "${accreditedSha}"`);
  }
  if (!mainHeadSha) {
    structuralReasons.push("no se pudo resolver la punta de origin/main");
  } else if (dispatchSha && mainHeadSha !== dispatchSha) {
    structuralReasons.push(`el commit despachado (${dispatchSha ? dispatchSha.slice(0, 8) : "?"}) no es la punta de origin/main (${mainHeadSha.slice(0, 8)}): despacha desde la punta tras integrar el hotfix`);
  }
  if (!dispatchTree) {
    structuralReasons.push(`no se pudo resolver el árbol completo del commit despachado${dispatchSha ? ` (${dispatchSha.slice(0, 8)})` : ""}`);
  }
  if (!accreditedTree) {
    structuralReasons.push(`no se pudo resolver el árbol completo del SHA acreditado${accreditedSha ? ` (${accreditedSha.slice(0, 8)})` : ""}: ¿existe y es alcanzable desde el despacho?`);
  }
  if (dispatchTree && accreditedTree && dispatchTree !== accreditedTree) {
    structuralReasons.push(`los árboles completos difieren (despacho ${dispatchTree.slice(0, 8)} vs acreditado ${accreditedTree.slice(0, 8)}): el reuso exige identidad de árbol COMPLETA, no un diff parcial`);
  }
  if (accreditedIsAncestor === null || accreditedIsAncestor === undefined) {
    structuralReasons.push("no se pudo determinar la ascendencia entre el SHA acreditado y el commit despachado (fallo al ejecutar git merge-base)");
  } else if (!accreditedIsAncestor) {
    structuralReasons.push(`el SHA acreditado${accreditedSha ? ` (${accreditedSha.slice(0, 8)})` : ""} no es ancestro del commit despachado${dispatchSha ? ` (${dispatchSha.slice(0, 8)})` : ""}: la procedencia no acredita que la punta integrada derive del candidato aprobado`);
  } else if (dispatchTree && dispatchTree === accreditedTree) {
    // Tree identity IS the workflow-identity proof: with identical complete
    // trees, ci.yml and every script the evidence depends on are
    // byte-identical between S and A; nothing further to compare.
    evidence.push(`árbol completo del despacho idéntico al del candidato acreditado (tree ${dispatchTree.slice(0, 8)}): el workflow CI y sus scripts quedan byte-idénticos entre ambos commits`);
    evidence.push("procedencia correcta: el SHA acreditado es ancestro (o igual) del commit despachado");
  }
  const runVerdict = findReusableRun({ sha: accreditedSha, runs, jobsByRunId });
  if (!runVerdict.hadQualifying) {
    structuralReasons.push(`no hay corrida COMPLETADA y EXITOSA de "${WORKFLOW_NAME}" (${WORKFLOW_PATH}, push de main) para el SHA acreditado (una corrida sólo de PR no acredita)`);
  } else if (!runVerdict.reusableRun) {
    structuralReasons.push("ninguna corrida del SHA acreditado tiene ambas suites únicas y en success (un push solo-documentación da run verde SIN esos jobs: no cuenta)");
  }
  return {
    ok: structuralReasons.length === 0 && runVerdict.reusableRun !== null,
    reasons: [...structuralReasons, ...runVerdict.notes],
    evidence: [...evidence, ...runVerdict.evidence],
  };
}

/**
 * Complete-tree id of a commit, resolved by git inside the runner (the
 * checkout runs with fetch-depth 0, so an ancestor candidate is present).
 * Anything that is not a resolvable 40-hex tree id returns null — unknown
 * must deny reuse, never guess.
 */
function resolveTree(commit) {
  try {
    const out = execFileSync("git", ["rev-parse", `${commit}^{tree}`], { encoding: "utf8" }).trim();
    return isFullSha(out) ? out : null;
  } catch {
    return null;
  }
}

/**
 * Provenance check: is `ancestor` an ancestor of `descendant`? A commit is
 * its own ancestor (exit 0), so A === S passes. Exit 1 means "not an
 * ancestor". Any other outcome (missing object, git failure) is UNKNOWN and
 * returns null — the caller treats it as a structural failure.
 */
function isAncestor(ancestor, descendant) {
  const result = spawnSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], { encoding: "utf8" });
  if (result.error || (result.status !== 0 && result.status !== 1)) return null;
  return result.status === 0;
}

let SELF_TEST_CHECKS = 0;

function assertEqual(actual, expected, label) {
  SELF_TEST_CHECKS += 1;
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    failWith(`self-test FALLÓ (${label}): esperaba ${JSON.stringify(expected)}, obtuve ${JSON.stringify(actual)}`);
  }
}

function selfTest() {
  const sha = "a".repeat(40);
  const run = (id, overrides = {}) => ({
    id,
    name: WORKFLOW_NAME,
    path: WORKFLOW_PATH,
    event: "push",
    head_branch: "main",
    status: "completed",
    conclusion: "success",
    head_sha: sha,
    ...overrides,
  });
  const jobs = (id, overrides = {}) => ({ [id]: REQUIRED_JOBS.map((name) => ({ name, conclusion: "success" })), ...overrides });
  // Happy path: same-sha push run with both suites green.
  assertEqual(verifyReusableCi({ sha, headSha: sha, runs: [run(101)], jobsByRunId: jobs(101) }).ok, true, "camino verde");
  // Documentary-only push: green run without the suite jobs → refuse.
  assertEqual(
    verifyReusableCi({ sha, headSha: sha, runs: [run(102)], jobsByRunId: { 102: [{ name: "env-select", conclusion: "success" }] } }).ok,
    false,
    "push solo-documentación no reutilizable"
  );
  // rules-and-e2e failed → refuse.
  assertEqual(
    verifyReusableCi({ sha, headSha: sha, runs: [run(103)], jobsByRunId: { 103: [{ name: "build-test", conclusion: "success" }, { name: "rules-and-e2e", conclusion: "failure" }] } }).ok,
    false,
    "suite fallida no reutilizable"
  );
  // PR provenance → refuse even if green.
  assertEqual(verifyReusableCi({ sha, headSha: sha, runs: [run(104, { event: "pull_request" })], jobsByRunId: jobs(104) }).ok, false, "corrida de PR no cuenta");
  // Stale dispatch (sha is not main's tip) → refuse.
  assertEqual(verifyReusableCi({ sha, headSha: "b".repeat(40), runs: [run(105)], jobsByRunId: jobs(105) }).ok, false, "sha no es la punta de main");
  // Run for a different sha must not be mixed in.
  assertEqual(verifyReusableCi({ sha, headSha: sha, runs: [run(106, { head_sha: "c".repeat(40) })], jobsByRunId: jobs(106) }).ok, false, "corrida de otro commit no cuenta");
  // Malformed sha → refuse.
  assertEqual(verifyReusableCi({ sha: "abc123", headSha: "abc123", runs: [], jobsByRunId: {} }).ok, false, "sha malformado");
  // No runs at all → refuse.
  assertEqual(verifyReusableCi({ sha, headSha: sha, runs: [], jobsByRunId: {} }).ok, false, "sin corridas");
  // Jobs from ANOTHER run must not rescue a doc-only run (keyed strictly).
  assertEqual(
    verifyReusableCi({ sha, headSha: sha, runs: [run(107)], jobsByRunId: { 108: [{ name: "build-test", conclusion: "success" }, { name: "rules-and-e2e", conclusion: "success" }] } }).ok,
    false,
    "jobs de otra corrida no rescatan"
  );
  // H1: a foreign workflow NAMED "CI" (different path) must not qualify.
  assertEqual(verifyReusableCi({ sha, headSha: sha, runs: [run(109, { path: ".github/workflows/escalation.yml" })], jobsByRunId: jobs(109) }).ok, false, "workflow homónimo ajeno no cuenta");
  // H2: a non-reusable sibling run BEFORE the good one must not deny the release.
  assertEqual(
    verifyReusableCi({
      sha,
      headSha: sha,
      runs: [run(110, { conclusion: "failure" }), run(111)],
      jobsByRunId: { ...jobs(111), 110: [{ name: "build-test", conclusion: "success" }] },
    }).ok,
    true,
    "hermano fallido antes del bueno no deniega"
  );
  // Same-SHA run pushed from a non-main branch: neither approves nor denies.
  assertEqual(
    verifyReusableCi({ sha, headSha: sha, runs: [run(112, { head_branch: "main-backup" }), run(113)], jobsByRunId: { ...jobs(113), 112: [{ name: "env-select", conclusion: "success" }] } }).ok,
    true,
    "corrida de otra rama ni aprueba ni deniega"
  );
  // H3: duplicate required-job names must not average out to success.
  assertEqual(
    verifyReusableCi({
      sha,
      headSha: sha,
      runs: [run(114)],
      jobsByRunId: { 114: [{ name: "build-test", conclusion: "success" }, { name: "build-test", conclusion: "failure" }, { name: "rules-and-e2e", conclusion: "success" }] },
    }).ok,
    false,
    "jobs duplicados no promedian"
  );

  // ── #885: reuse by complete Git tree identity ──
  const dispatchSha = "b".repeat(40);
  const tree = "d".repeat(40);
  const otherTree = "e".repeat(40);
  const treeReuse = (overrides = {}) =>
    verifySev1TreeReuse({
      dispatchSha,
      accreditedSha: sha,
      mainHeadSha: dispatchSha,
      dispatchTree: tree,
      accreditedTree: tree,
      accreditedIsAncestor: true,
      runs: [run(401)],
      jobsByRunId: jobs(401),
      ...overrides,
    });
  // Precedent 1.38.1: identical complete tree, correct provenance, green push
  // run on the accredited candidate → reuse approved.
  assertEqual(treeReuse().ok, true, "árbol idéntico + ancestro + evidencia verde → reuso aprobado");
  // Dispatching on the accredited commit itself (A === S) is valid provenance.
  assertEqual(treeReuse({ dispatchSha: sha, mainHeadSha: sha }).ok, true, "despacho sobre el propio acreditado → aprobado");
  // Different complete tree → refuse (a partial diff or a guards check proves nothing).
  assertEqual(treeReuse({ accreditedTree: otherTree }).ok, false, "árbol distinto → rechazado");
  // Unresolvable trees (unreachable candidate / broken checkout) → refuse.
  assertEqual(treeReuse({ accreditedTree: null }).ok, false, "árbol acreditado no resoluble");
  assertEqual(treeReuse({ dispatchTree: null }).ok, false, "árbol despachado no resoluble");
  // Cherry-pick / unrelated history: identical tree but A not an ancestor of S.
  assertEqual(treeReuse({ accreditedIsAncestor: false }).ok, false, "acreditado no ancestro → rechazado");
  // Undecidable ancestry (git failure) → refuse; unknown is never green.
  assertEqual(treeReuse({ accreditedIsAncestor: null }).ok, false, "ascendencia indeterminable → rechazado");
  // S is no longer the tip of origin/main → refuse (freshness/protections).
  assertEqual(treeReuse({ mainHeadSha: "f".repeat(40) }).ok, false, "despacho no es la punta de main → rechazado");
  assertEqual(treeReuse({ mainHeadSha: null }).ok, false, "punta de main no resoluble → rechazado");
  // Accredited candidate's evidence is PR-only → refuse, exactly as today.
  assertEqual(treeReuse({ runs: [run(402, { event: "pull_request", head_branch: "feature" })], jobsByRunId: jobs(402) }).ok, false, "evidencia sólo de PR del acreditado → rechazado");
  // Accredited candidate's push was documentary-only (green run, no suites) → refuse.
  assertEqual(
    treeReuse({ runs: [run(403)], jobsByRunId: { 403: [{ name: "env-select", conclusion: "success" }] } }).ok,
    false,
    "push solo-documentación del acreditado → rechazado"
  );
  // A failed suite on the accredited candidate → refuse.
  assertEqual(
    treeReuse({
      runs: [run(404)],
      jobsByRunId: { 404: [{ name: "build-test", conclusion: "success" }, { name: "rules-and-e2e", conclusion: "failure" }] },
    }).ok,
    false,
    "suite fallida del acreditado → rechazado"
  );
  // No evidence at all for the accredited candidate → refuse (unknown ≠ zero).
  assertEqual(treeReuse({ runs: [], jobsByRunId: {} }).ok, false, "sin evidencia del acreditado → rechazado");
  // H1 in tree mode: a foreign workflow named "CI" does not accredit A.
  assertEqual(treeReuse({ runs: [run(405, { path: ".github/workflows/escalation.yml" })], jobsByRunId: jobs(405) }).ok, false, "workflow homónimo ajeno del acreditado → rechazado");
  // H2 in tree mode: a failed sibling run before the green one does not deny.
  assertEqual(
    treeReuse({
      runs: [run(406, { conclusion: "failure" }), run(407)],
      jobsByRunId: { ...jobs(407), 406: [{ name: "build-test", conclusion: "success" }] },
    }).ok,
    true,
    "hermano fallido del acreditado antes del bueno no deniega"
  );
  // Malformed accredited SHA → structural refusal before any evidence query.
  assertEqual(treeReuse({ accreditedSha: "xyz" }).ok, false, "SHA acreditado malformado → rechazado");
  assertEqual(treeReuse({ dispatchSha: "abc123", mainHeadSha: "abc123" }).ok, false, "SHA despachado malformado → rechazado");
}

async function main() {
  const repo = argumentValue("--repo");
  const sha = argumentValue("--sha");
  const accreditedSha = argumentValue("--tree-of");
  const treeMode = accreditedSha !== null;
  if (!repo || !sha) {
    failWith("Uso: node scripts/check-sev1-ci-reuse.cjs --repo owner/repo --sha <40-hex> [--tree-of <accreditedSha>] (o --self-test)");
  }
  // Validate BEFORE any network call: malformed input must never reach a query
  // string (review F4 — the workflow always passes GITHUB_SHA, but the guard
  // owns its own inputs). This includes the accredited SHA: a client-side
  // claim is never trusted, only a 40-hex id that git resolves server-side.
  if (!isFullSha(sha)) failWith(`--sha no es un id de commit completo (40 hex): "${sha}"`);
  if (treeMode && !isFullSha(accreditedSha)) failWith(`--tree-of no es un id de commit completo (40 hex): "${accreditedSha}"`);
  // Freshness: the dispatched commit must be origin/main's tip. The workflow
  // checks out the dispatch ref with fetch-depth 0.
  let headSha = "";
  try {
    headSha = execFileSync("git", ["rev-parse", "origin/main"], { encoding: "utf8" }).trim();
  } catch {
    failWith("no se pudo resolver origin/main (checkout con fetch-depth 0 requerido)");
  }

  const fetchRunsFor = (targetSha) => {
    const gh = (args) =>
      JSON.parse(execFileSync("gh", ["api", ...args], { encoding: "utf8", env: { ...process.env } }));
    // Pagination note (review F3): per_page=100 WITHOUT following Link links.
    // Truncation can only LOSE evidence (unjustified deny), never approve
    // without proof — fail-closed by construction. A single commit exceeding
    // 100 runs/jobs would be extraordinary.
    const runsPage = gh([`repos/${repo}/actions/runs?head_sha=${targetSha}&per_page=100`]);
    const runs = runsPage.workflow_runs ?? [];
    const jobsByRunId = {};
    for (const run of runs) {
      if (run.name !== WORKFLOW_NAME) continue;
      const jobsPage = gh([`repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`]);
      jobsByRunId[run.id] = jobsPage.jobs ?? [];
    }
    return { runs, jobsByRunId };
  };

  let verdict;
  if (treeMode) {
    // #885 — tree-identity reuse. Every git fact below is resolved HERE, in
    // the runner, from the fetched history; nothing client-supplied is
    // trusted beyond the two 40-hex ids.
    const dispatchTree = resolveTree(sha);
    if (!dispatchTree) failWith(`no se pudo resolver el árbol completo del commit despachado (${sha.slice(0, 8)})`);
    const accreditedTree = resolveTree(accreditedSha);
    if (!accreditedTree) failWith(`no se pudo resolver el árbol completo del SHA acreditado (${accreditedSha.slice(0, 8)}): ¿existe y es alcanzable desde el despacho?`);
    const ancestor = isAncestor(accreditedSha, sha);
    if (ancestor === null) failWith("no se pudo determinar la ascendencia entre el SHA acreditado y el commit despachado (fallo al ejecutar git merge-base)");
    const { runs, jobsByRunId } = fetchRunsFor(accreditedSha);
    verdict = verifySev1TreeReuse({ dispatchSha: sha, accreditedSha, mainHeadSha: headSha, dispatchTree, accreditedTree, accreditedIsAncestor: ancestor, runs, jobsByRunId });
  } else {
    const { runs, jobsByRunId } = fetchRunsFor(sha);
    verdict = verifyReusableCi({ sha, headSha, runs, jobsByRunId });
  }

  for (const line of verdict.evidence) console.log(`✓ ${line}`);
  for (const reason of verdict.reasons) console.error(`✗ ${reason}`);
  if (!verdict.ok) {
    console.error(
      treeMode
        ? "REUSO POR ÁRBOL DENEGADO: el árbol, la procedencia o la evidencia acreditada no están probadas; corre las suites o despacha desde la punta de main tras integrar el hotfix."
        : "REUSO DENEGADO: el CI del mismo SHA no está probado; corre las suites o despacha desde la punta de main."
    );
    process.exit(1);
  }
  console.log(
    treeMode
      ? "REUSO POR ÁRBOL APROBADO: el árbol completo del despacho es idéntico al del candidato acreditado y su evidencia CI (build-test y rules-and-e2e, push de main) sigue verde. El release continúa con sus demás compuertas (release guard de versión+notas incluido)."
      : "REUSO APROBADO: build-test y rules-and-e2e verdes por el push de este mismo commit. El release continúa con sus demás compuertas (release guard de versión+notas incluido)."
  );
}

if (process.argv.includes("--self-test")) {
  selfTest();
  console.log(`self-test OK (${SELF_TEST_CHECKS} verificaciones)`);
  process.exit(0);
}

if (require.main === module) {
  main().catch((error) => {
    failWith(`Fallo la verificación de reuso de CI: ${error && error.message ? error.message : error}`);
  });
}

module.exports = { verifyReusableCi, verifySev1TreeReuse };
