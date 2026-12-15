#!/usr/bin/env node
// #851 — Exact-SHA complete-CI evidence verifier. A verdict may only claim
// "CI verde" for a commit when the workflow "CI" has, for that EXACT sha, a
// completed + successful run whose jobs include build-test AND rules-and-e2e
// (both "success", each appearing exactly once). A PR-guards run (closing-refs
// alone) must never qualify — that confusion is the demonstrated defect this
// gate exists to prevent mechanically (issue #851, #841 near-miss).
//
// FAILS CLOSED: missing/ambiguous/failed evidence → exit 1. Unknown is never
// green. Unlike check-sev1-ci-reuse.cjs (release-reuse provenance: push of
// main, tip-of-main freshness), this verifier accepts ANY event provenance
// (pull_request, push, workflow_dispatch) because its question is "did the
// suites actually run green on this tree?", not "who ran them?".
//
// Usage:
//   node scripts/check-exact-sha-ci.cjs --repo owner/repo --sha <40-hex>
//   GH_TOKEN with actions:read is required.
// Offline pure-logic check: node scripts/check-exact-sha-ci.cjs --self-test
"use strict";

const { execFileSync } = require("node:child_process");

const REQUIRED_JOBS = ["build-test", "rules-and-e2e"];
const WORKFLOW_NAME = "CI";
// Identity is pinned by PATH, not display name — a foreign workflow named
// "CI" must never supply evidence.
const WORKFLOW_PATH = ".github/workflows/ci.yml";

function argumentValue(flag) {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : null;
}

function failWith(message) {
  console.error(message);
  process.exit(1);
}

/**
 * Pure decision over already-fetched evidence, pinned by --self-test without
 * touching the network. Mirrors the Sev-1 guard's contract minus the
 * provenance (event) and freshness (tip of main) restrictions.
 * @param {{sha: string, runs: Array<any>, jobsByRunId: Record<string, Array<any>>}} input
 * @returns {{ok: boolean, reasons: string[], evidence: string[]}}
 */
function verifyExactShaCi({ sha, runs, jobsByRunId }) {
  const structuralReasons = [];
  const notes = [];
  const evidence = [];
  if (!/^[0-9a-f]{40}$/.test(sha ?? "")) {
    structuralReasons.push(`--sha no es un id de commit completo (40 hex): "${sha}"`);
  }
  const qualifying = (runs ?? []).filter(
    (run) =>
      run.head_sha === sha &&
      run.name === WORKFLOW_NAME &&
      run.path === WORKFLOW_PATH &&
      run.status === "completed" &&
      run.conclusion === "success"
  );
  if (qualifying.length === 0) {
    structuralReasons.push(
      `sin corrida COMPLETADA y EXITOSA de "${WORKFLOW_NAME}" (${WORKFLOW_PATH}) para este commit — los runs de "PR guards" NO acreditan CI`
    );
  }
  let qualifyingRun = null;
  for (const run of qualifying) {
    const jobs = jobsByRunId[run.id] ?? [];
    const blocking = [];
    for (const required of REQUIRED_JOBS) {
      // Duplicate job names must never average out to success.
      const matches = jobs.filter((job) => job.name === required);
      if (matches.length === 0) blocking.push(`sin job ${required}`);
      else if (matches.length > 1) blocking.push(`${required} duplicado (${matches.length} jobs con ese nombre)`);
      else if (matches[0].conclusion !== "success") blocking.push(`${required}=${matches[0].conclusion}`);
    }
    if (blocking.length === 0) {
      qualifyingRun = run;
      evidence.push(`run ${run.id} (exitoso): ${REQUIRED_JOBS.join(" y ")} en success — ${run.html_url ?? run.url ?? ""}`);
      break;
    }
    notes.push(`run ${run.id} no acredita: ${blocking.join(" · ")}`);
  }
  if (!qualifyingRun && qualifying.length > 0) {
    structuralReasons.push(`ninguna corrida exitosa del commit tiene ambas suites únicas y en success`);
  }
  return { ok: structuralReasons.length === 0 && qualifyingRun !== null, reasons: [...structuralReasons, ...notes], evidence };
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
    event: "pull_request",
    head_branch: "feature",
    status: "completed",
    conclusion: "success",
    head_sha: sha,
    ...overrides,
  });
  const guardsRun = (id) => ({
    id,
    name: "PR guards",
    path: ".github/workflows/pr-guards.yml",
    event: "pull_request",
    head_branch: "feature",
    status: "completed",
    conclusion: "success",
    head_sha: sha,
  });
  const jobs = (id, overrides = {}) => ({ [id]: REQUIRED_JOBS.map((name) => ({ name, conclusion: "success" })), ...overrides });

  // Contract from issue #851:
  // SHA with ONLY guards runs → rejected (the demonstrated defect).
  assertEqual(
    verifyExactShaCi({ sha, runs: [guardsRun(201)], jobsByRunId: { 201: [{ name: "closing-refs", conclusion: "success" }] } }).ok,
    false,
    "solo guards → rechazado"
  );
  // SHA with green CI + guards → accepted.
  assertEqual(
    verifyExactShaCi({ sha, runs: [run(202), guardsRun(203)], jobsByRunId: { ...jobs(202), 203: [{ name: "closing-refs", conclusion: "success" }] } }).ok,
    true,
    "CI verde + guards → aceptado"
  );
  // SHA with failed CI (deterministic failure) + green guards → rejected.
  assertEqual(
    verifyExactShaCi({
      sha,
      runs: [run(204, { conclusion: "failure" }), guardsRun(205)],
      jobsByRunId: {
        204: [{ name: "build-test", conclusion: "success" }, { name: "rules-and-e2e", conclusion: "failure" }],
        205: [{ name: "closing-refs", conclusion: "success" }],
      },
    }).ok,
    false,
    "CI roto + guards verde → rechazado"
  );
  // SHA with NO runs at all → rejected (unknown ≠ zero).
  assertEqual(verifyExactShaCi({ sha, runs: [], jobsByRunId: {} }).ok, false, "sin corridas → rechazado");
  // Guards runs must not rescue a failed CI run.
  assertEqual(
    verifyExactShaCi({
      sha,
      runs: [run(206, { conclusion: "failure" }), guardsRun(207)],
      jobsByRunId: {
        206: [{ name: "build-test", conclusion: "success" }, { name: "rules-and-e2e", conclusion: "failure" }],
        207: [{ name: "closing-refs", conclusion: "success" }, { name: "build-test", conclusion: "success" }, { name: "rules-and-e2e", conclusion: "success" }],
      },
    }).ok,
    false,
    "jobs de guards no rescatan CI roto"
  );
  // Any event provenance counts (pull_request run is valid evidence here,
  // unlike the Sev-1 reuse guard).
  assertEqual(verifyExactShaCi({ sha, runs: [run(208)], jobsByRunId: jobs(208) }).ok, true, "corrida de PR acredita");
  assertEqual(
    verifyExactShaCi({ sha, runs: [run(209, { event: "workflow_dispatch", head_branch: "main" })], jobsByRunId: jobs(209) }).ok,
    true,
    "corrida de dispatch acredita"
  );
  // In-progress CI run is not evidence.
  assertEqual(
    verifyExactShaCi({ sha, runs: [run(210, { status: "in_progress", conclusion: null })], jobsByRunId: {} }).ok,
    false,
    "corrida en curso no acredita"
  );
  // A foreign workflow NAMED "CI" (different path) must not qualify.
  assertEqual(
    verifyExactShaCi({ sha, runs: [run(211, { path: ".github/workflows/escalation.yml" })], jobsByRunId: jobs(211) }).ok,
    false,
    "workflow homónimo ajeno no acredita"
  );
  // Run of a different sha must not be mixed in.
  assertEqual(
    verifyExactShaCi({ sha, runs: [run(212, { head_sha: "c".repeat(40) })], jobsByRunId: jobs(212) }).ok,
    false,
    "corrida de otro commit no acredita"
  );
  // Green CI run where the suites were SKIPPED (documentary dispatch) must
  // not qualify — jobs must be success, not skipped.
  assertEqual(
    verifyExactShaCi({ sha, runs: [run(213)], jobsByRunId: { 213: [{ name: "build-test", conclusion: "skipped" }, { name: "rules-and-e2e", conclusion: "skipped" }] } }).ok,
    false,
    "suites omitidas no acreditan"
  );
  // Duplicate required jobs must not average out to success.
  assertEqual(
    verifyExactShaCi({
      sha,
      runs: [run(214)],
      jobsByRunId: { 214: [{ name: "build-test", conclusion: "success" }, { name: "build-test", conclusion: "failure" }, { name: "rules-and-e2e", conclusion: "success" }] },
    }).ok,
    false,
    "jobs duplicados no promedian"
  );
  // A failed sibling run BEFORE the green one must not deny the verdict.
  assertEqual(
    verifyExactShaCi({
      sha,
      runs: [run(215, { conclusion: "failure" }), run(216)],
      jobsByRunId: { ...jobs(216), 215: [{ name: "build-test", conclusion: "success" }] },
    }).ok,
    true,
    "hermano fallido antes del verde no deniega"
  );
  // Malformed sha → rejected.
  assertEqual(verifyExactShaCi({ sha: "abc123", runs: [run(217, { head_sha: "abc123" })], jobsByRunId: jobs(217) }).ok, false, "sha malformado");
}

async function main() {
  const repo = argumentValue("--repo");
  const sha = argumentValue("--sha");
  if (!repo || !sha) failWith("Uso: node scripts/check-exact-sha-ci.cjs --repo owner/repo --sha <40-hex> (o --self-test)");
  // Validate BEFORE any network call: malformed input must never reach a query string.
  if (!/^[0-9a-f]{40}$/.test(sha)) failWith(`--sha no es un id de commit completo (40 hex): "${sha}"`);
  const gh = (args) => JSON.parse(execFileSync("gh", ["api", ...args], { encoding: "utf8", env: { ...process.env } }));
  // Pagination note: per_page=100 WITHOUT following Link links. Truncation can
  // only LOSE evidence (unjustified deny), never approve without proof —
  // fail-closed by construction.
  const runsPage = gh([`repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`]);
  const runs = runsPage.workflow_runs ?? [];
  const jobsByRunId = {};
  for (const run of runs) {
    if (run.name !== WORKFLOW_NAME) continue;
    const jobsPage = gh([`repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`]);
    jobsByRunId[run.id] = jobsPage.jobs ?? [];
  }
  const verdict = verifyExactShaCi({ sha, runs, jobsByRunId });
  console.log(`SHA ${sha.slice(0, 8)}: ${runs.length} runs enumerados vía REST (workflow CI: ${Object.keys(jobsByRunId).length}).`);
  for (const line of verdict.evidence) console.log(`✓ ${line}`);
  for (const reason of verdict.reasons) console.error(`✗ ${reason}`);
  if (!verdict.ok) {
    console.error("CI INCOMPLETO: no hay evidencia de CI completo verde en el SHA exacto. Los dictámenes sólo pueden citar este verificador, no el rollup de checks.");
    process.exit(1);
  }
  console.log("CI COMPLETO VERIFICADO: build-test y rules-and-e2e verdes en el SHA exacto.");
}

if (process.argv.includes("--self-test")) {
  selfTest();
  console.log(`self-test OK (${SELF_TEST_CHECKS} verificaciones)`);
  process.exit(0);
}

if (require.main === module) {
  main().catch((error) => {
    failWith(`Fallo la verificación de CI por SHA: ${error && error.message ? error.message : error}`);
  });
}

module.exports = { verifyExactShaCi };
