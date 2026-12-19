// #885 increment 2 — event-driven Sev-1 dispatch decision contract tests.
// The decision is a PURE function over trusted facts; the CLI only reads env
// vars and registry files. No network, no gh, no dispatch ever happens here.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { decideSev1Dispatch } from "./sev1-dispatch-decision.mjs";
import { SCHEMA_VERSION } from "./incident-registry.mjs";

const SHA = "c".repeat(40);
const REPO = "imalvaroglez/store-os";

/** Trusted-facts factory mirroring what the workflow gathers. */
function facts(overrides = {}) {
  return {
    eventName: "workflow_run",
    workflowEvent: "push",
    workflowBranch: "main",
    workflowRepo: REPO,
    workflowConclusion: "success",
    workflowSha: SHA,
    repository: REPO,
    mainSha: SHA,
    ciDispatchInFlight: 0,
    windowInProgress: 0,
    autoEnabled: true,
    dryRun: false,
    incidentInput: null,
    ciDispatchHistory: [],
    registry: { records: [], invalid: [] },
    ...overrides,
  };
}

function accreditedIncident(overrides = {}) {
  return {
    file: "sev1-2026-12-17-900.json",
    record: {
      schemaVersion: SCHEMA_VERSION,
      id: "sev1-2026-12-17-900",
      issueNumber: 900,
      title: "Incidente sintético",
      classification: "F3",
      status: "approved",
      authorization: {
        declarationRef: "https://example.com/declaration",
        declarationAt: "2026-12-17T01:00:00Z",
        releaseRef: "https://example.com/release",
        releaseAt: "2026-12-17T00:30:00Z",
      },
      owner: { active: "dev-session", assignedAt: "2026-12-17T01:00:00Z", history: [] },
      scope: { components: ["frontend"], description: "Alcance sintético." },
      candidate: { sha: SHA, tree: "d".repeat(40), version: "1.39.1", pr: 901 },
      seals: [
        { kind: "code-verdict", ref: "https://example.com/verdict", sha: SHA, recordedAt: "2026-12-17T02:00:00Z" },
      ],
      phases: {
        declaration: { at: "2026-12-17T01:00:00Z", ref: "https://example.com/declaration" },
        containment: { at: null, ref: null },
        approval: { at: "2026-12-17T02:00:00Z", ref: "https://example.com/verdict" },
        dispatch: { at: null, ref: null },
        production: { at: null, ref: null },
        commercialOutcome: { at: null, ref: null },
      },
      orphanRescue: { state: "none", lastPlanKey: null, notes: [] },
      commercialOutcome: {
        codePublished: "unknown",
        dataRepair: "not-required",
        exceptions: [],
        verificationRef: null,
        prevention: { regressionRef: null, ref: null },
      },
      revisions: [
        { revision: 1, at: "2026-12-17T01:00:00Z", author: "test", change: "inicial", ref: null },
      ],
    },
    ...overrides,
  };
}

test("an accredited incident plus a fresh main-push CI signal dispatches", () => {
  const decision = decideSev1Dispatch(facts({ registry: { records: [accreditedIncident()], invalid: [] } }));
  assert.equal(decision.dispatch, true);
  assert.equal(decision.dryRun, false);
  assert.equal(decision.reason, "dispatch-approved");
  assert.equal(decision.incidentId, "sev1-2026-12-17-900");
  assert.equal(decision.candidateSha, SHA);
});

test("content from a foreign repository or non-main ref is refused, never executed", () => {
  for (const override of [
    { workflowRepo: "evil/store-os" },
    { workflowBranch: "feature-x" },
    { workflowEvent: "pull_request" },
    { workflowConclusion: "failure" },
  ]) {
    const decision = decideSev1Dispatch(facts(override));
    assert.equal(decision.dispatch, false, JSON.stringify(override));
    assert.equal(decision.reason, "untrusted-or-unsuccessful-source");
  }
});

test("a stale signal (main moved) never dispatches a different commit", () => {
  const decision = decideSev1Dispatch(facts({ mainSha: "e".repeat(40) }));
  assert.equal(decision.dispatch, false);
  assert.equal(decision.reason, "stale-or-foreign-signal");
});

test("a malformed signal SHA is refused", () => {
  const decision = decideSev1Dispatch(facts({ workflowSha: "abc123" }));
  assert.equal(decision.dispatch, false);
  assert.equal(decision.reason, "stale-or-foreign-signal");
});

test("an in-flight production dispatch blocks a second one (no double dispatch)", () => {
  const decision = decideSev1Dispatch(
    facts({ ciDispatchInFlight: 1, registry: { records: [accreditedIncident()], invalid: [] } })
  );
  assert.equal(decision.dispatch, false);
  assert.equal(decision.reason, "production-dispatch-in-flight");
});

test("an ordinary train run in progress makes the harness yield, not cancel", () => {
  const decision = decideSev1Dispatch(
    facts({ windowInProgress: 1, registry: { records: [accreditedIncident()], invalid: [] } })
  );
  assert.equal(decision.dispatch, false);
  assert.equal(decision.reason, "ordinary-train-in-progress");
});

test("invalid in-flight facts fail closed instead of being read as zero", () => {
  for (const bad of [-1, 1.5, "x"]) {
    const decision = decideSev1Dispatch(facts({ ciDispatchInFlight: bad }));
    assert.equal(decision.dispatch, false, String(bad));
    assert.equal(decision.reason, "in-flight-facts-invalid");
  }
});

test("the automatic path is opt-in: without the repository variable it stays a documented no-op", () => {
  const decision = decideSev1Dispatch(
    facts({ autoEnabled: false, registry: { records: [accreditedIncident()], invalid: [] } })
  );
  assert.equal(decision.dispatch, false);
  assert.equal(decision.reason, "event-dispatch-disabled");
});

test("a corrupted registry blocks the dispatch entirely", () => {
  const decision = decideSev1Dispatch(
    facts({ registry: { records: [accreditedIncident()], invalid: [{ file: "broken.json", reasons: ["unparsable JSON"] }] } })
  );
  assert.equal(decision.dispatch, false);
  assert.equal(decision.reason, "registry-invalid");
});

test("without an accredited incident the signal is a no-op", () => {
  const decision = decideSev1Dispatch(facts());
  assert.equal(decision.dispatch, false);
  assert.equal(decision.reason, "no-accredited-incident");
});

test("a CI success whose SHA does not match the accredited candidate does not dispatch", () => {
  const decision = decideSev1Dispatch(
    facts({
      workflowSha: "e".repeat(40),
      mainSha: "e".repeat(40),
      registry: { records: [accreditedIncident()], invalid: [] },
    })
  );
  assert.equal(decision.dispatch, false);
  assert.equal(decision.reason, "candidate-sha-mismatch");
});

test("an incident whose gates are not accredited (no approval instant) is not dispatched", () => {
  const pending = accreditedIncident();
  pending.record.status = "contained";
  pending.record.phases.approval = { at: null, ref: null };
  pending.record.authorization.releaseRef = null;
  pending.record.authorization.releaseAt = null;
  const decision = decideSev1Dispatch(facts({ registry: { records: [pending], invalid: [] } }));
  assert.equal(decision.dispatch, false);
  assert.equal(decision.reason, "no-accredited-incident");
});

test("an already-dispatched candidate is never dispatched twice, with or without registry write-back", () => {
  const dispatched = accreditedIncident();
  dispatched.record.status = "dispatched";
  dispatched.record.phases.dispatch = { at: "2026-12-17T03:00:00Z", ref: "https://example.com/run" };
  const byRegistry = decideSev1Dispatch(facts({ registry: { records: [dispatched], invalid: [] } }));
  assert.equal(byRegistry.dispatch, false);
  assert.equal(byRegistry.reason, "already-dispatched");
  const byHistory = decideSev1Dispatch(
    facts({ registry: { records: [accreditedIncident()], invalid: [] }, ciDispatchHistory: [SHA] })
  );
  assert.equal(byHistory.dispatch, false);
  assert.equal(byHistory.reason, "already-dispatched");
});

test("two accredited incidents for the same signal are ambiguous and refuse", () => {
  const decision = decideSev1Dispatch(
    facts({
      registry: { records: [accreditedIncident(), accreditedIncident({ file: "sev1-2026-12-17-901.json" })], invalid: [] },
    })
  );
  assert.equal(decision.dispatch, false);
  assert.equal(decision.reason, "ambiguous-active-incidents");
});

test("a manual dispatch requesting a different incident id is refused", () => {
  const decision = decideSev1Dispatch(
    facts({
      eventName: "workflow_dispatch",
      incidentInput: "sev1-2026-12-17-999",
      registry: { records: [accreditedIncident()], invalid: [] },
    })
  );
  assert.equal(decision.dispatch, false);
  assert.equal(decision.reason, "incident-id-mismatch");
});

test("a manual dry run documents the plan and dispatches nothing", () => {
  const decision = decideSev1Dispatch(
    facts({
      eventName: "workflow_dispatch",
      dryRun: true,
      registry: { records: [accreditedIncident()], invalid: [] },
    })
  );
  assert.equal(decision.dispatch, false);
  assert.equal(decision.dryRun, true);
  assert.equal(decision.reason, "dry-run-plan");
  assert.equal(decision.candidateSha, SHA);
});

test("a manual dispatch works without the automatic-path variable", () => {
  const decision = decideSev1Dispatch(
    facts({
      eventName: "workflow_dispatch",
      autoEnabled: false,
      registry: { records: [accreditedIncident()], invalid: [] },
    })
  );
  assert.equal(decision.dispatch, true);
});

// ─────────────────────────────── CLI surface ────────────────────────────────

const SCRIPT = new URL("./sev1-dispatch-decision.mjs", import.meta.url).pathname;

function registryDir(entries) {
  const dir = mkdtempSync(join(tmpdir(), "sev1-dispatch-"));
  for (const [name, record] of entries) {
    writeFileSync(join(dir, name), JSON.stringify(record, null, 2) + "\n");
  }
  return dir;
}

function runCli(envOverrides, registry) {
  const env = {
    SEV1D_EVENT_NAME: "workflow_run",
    SEV1D_WORKFLOW_EVENT: "push",
    SEV1D_WORKFLOW_BRANCH: "main",
    SEV1D_WORKFLOW_REPO: REPO,
    SEV1D_WORKFLOW_CONCLUSION: "success",
    SEV1D_WORKFLOW_SHA: SHA,
    SEV1D_REPOSITORY: REPO,
    SEV1D_MAIN_SHA: SHA,
    SEV1D_CI_IN_FLIGHT: "0",
    SEV1D_WINDOW_IN_PROGRESS: "0",
    SEV1D_CI_DISPATCH_HISTORY: "[]",
    SEV1D_AUTO_ENABLED: "true",
    SEV1D_DRY_RUN: "",
    SEV1D_INCIDENT_INPUT: "",
    SEV1D_REGISTRY_DIR: registry,
    ...envOverrides,
  };
  return spawnSync("node", [SCRIPT, "--evaluate"], { encoding: "utf8", env: { ...process.env, ...env } });
}

test("the CLI evaluates env facts + the registry and prints one JSON decision", () => {
  const dir = registryDir([["sev1-2026-12-17-900.json", accreditedIncident().record]]);
  try {
    const res = runCli({}, dir);
    assert.equal(res.status, 0, res.stderr);
    const decision = JSON.parse(res.stdout);
    assert.equal(decision.dispatch, true);
    assert.equal(decision.reason, "dispatch-approved");
    assert.equal(decision.incidentId, "sev1-2026-12-17-900");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the CLI fails closed with a nonzero exit on integrity refusals", () => {
  const dir = registryDir([["sev1-2026-12-17-900.json", accreditedIncident().record]]);
  try {
    const res = runCli({ SEV1D_WORKFLOW_REPO: "evil/store-os" }, dir);
    assert.equal(res.status, 1);
    const decision = JSON.parse(res.stdout);
    assert.equal(decision.reason, "untrusted-or-unsuccessful-source");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the CLI treats a disabled automatic path as a green no-op", () => {
  const res = runCli({ SEV1D_AUTO_ENABLED: "" }, registryDir([]));
  assert.equal(res.status, 0, res.stderr);
  const decision = JSON.parse(res.stdout);
  assert.equal(decision.dispatch, false);
  assert.equal(decision.reason, "event-dispatch-disabled");
});

test("the CLI rejects non-integer in-flight counts", () => {
  const res = runCli({ SEV1D_CI_IN_FLIGHT: "many" }, registryDir([]));
  assert.equal(res.status, 1);
  const decision = JSON.parse(res.stdout);
  assert.equal(decision.reason, "in-flight-facts-invalid");
});
