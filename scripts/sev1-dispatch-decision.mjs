#!/usr/bin/env node
// #885 increment 2 — event-driven Sev-1 dispatch decision (pure contract).
//
// Decides whether the accredited-gates signal (a successful CI push of the
// current main tip, per the PO-ratified alternative (a) of #885) authorizes
// dispatching the accredited Sev-1 candidate RIGHT NOW, without waiting for
// cron, the ordinary train, a daily tag, or an agent session.
//
// Fail-closed everywhere. The decision NEVER executes anything remote: it
// returns a verdict; the workflow (sev1-dispatch.yml) acts on it through the
// existing, tested release-window-dispatch.mjs contract, and every guard of
// the ordinary release path stays in force.
//
// Guarantees (tested in scripts/sev1-dispatch-decision.test.mjs):
//   - Untrusted refusal: workflow_run content from a foreign repository, a
//     non-main branch, a pull_request event, or a failed conclusion never
//     dispatches; the signal SHA must equal the local main tip (freshness).
//   - Exclusive production: refuses while any workflow_dispatch ci.yml
//     production run is in flight, and yields (no-op, never cancels) while
//     the ordinary release-window train is running. The workflow also joins
//     the release-window concurrency group, so the two paths serialize.
//   - Idempotent: a candidate whose dispatch is already recorded in the
//     registry, or whose SHA already appears in recent workflow_dispatch
//     ci.yml history, is a documented no-op — no double dispatch even if the
//     registry write-back has not landed yet.
//   - Opt-in: the automatic path runs only with SEV1D_AUTO_ENABLED=true
//     (repository variable SEV1_EVENT_DISPATCH_ENABLED); manual dry runs
//     always evaluate and document the plan without dispatching.
//   - Unknown is never zero: invalid or missing facts fail closed instead
//     of being interpreted as zero.
import { ACTIVE_STATUSES, loadRegistryFromDir } from "./incident-registry.mjs";

const SHA_RE = /^[0-9a-f]{40}$/;
const REUSE_MODES = "exact-SHA only on this base; tree-identity reuse arrives with increment 1 (#890)";

function refusal(reason, detail) {
  return { dispatch: false, dryRun: false, reason, detail: detail ?? null, incidentId: null, candidateSha: null, refused: true };
}

function noOp(reason, detail, extra = {}) {
  return { dispatch: false, dryRun: false, reason, detail: detail ?? null, incidentId: extra.incidentId ?? null, candidateSha: extra.candidateSha ?? null, refused: false };
}

function isNonNegativeInt(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/**
 * Pure decision over trusted facts gathered by the workflow:
 *   eventName            "workflow_run" | "workflow_dispatch"
 *   workflowEvent/Branch/Repo/Conclusion/Sha   workflow_run payload (auto path)
 *   repository           the trusted repository identity (github.repository)
 *   mainSha              the LOCAL, trusted main tip
 *   ciDispatchInFlight   count of in-flight workflow_dispatch ci.yml runs
 *   windowInProgress     count of in-flight release-window runs
 *   ciDispatchHistory    recent workflow_dispatch ci.yml head SHAs (array)
 *   autoEnabled          repository variable SEV1_EVENT_DISPATCH_ENABLED
 *   dryRun               manual dry_run input (auto path is always false)
 *   incidentInput        manual incident_id input (null for the auto path)
 *   registry             {records: [{file, record}], invalid: [{file, reasons}]}
 */
export function decideSev1Dispatch(input) {
  const manual = input?.eventName === "workflow_dispatch";
  const signalSha = manual ? input?.mainSha : input?.workflowSha;

  if (!manual) {
    if (
      input?.workflowRepo !== input?.repository ||
      input?.workflowEvent !== "push" ||
      input?.workflowBranch !== "main" ||
      input?.workflowConclusion !== "success"
    ) {
      return refusal(
        "untrusted-or-unsuccessful-source",
        "workflow_run content outside this repository, a non-main ref, a pull_request event, or a failed CI conclusion is never executed"
      );
    }
  }

  if (!isNonNegativeInt(input?.ciDispatchInFlight) || !isNonNegativeInt(input?.windowInProgress) || !Array.isArray(input?.ciDispatchHistory)) {
    return refusal("in-flight-facts-invalid", "missing or malformed production-lock facts are never read as zero");
  }

  if (!(typeof signalSha === "string" && SHA_RE.test(signalSha)) || input?.mainSha !== signalSha) {
    return refusal(
      "stale-or-foreign-signal",
      "the signal must be the full 40-hex SHA of the current main tip; stale or malformed signals never dispatch"
    );
  }

  if (input.windowInProgress > 0) {
    return noOp(
      "ordinary-train-in-progress",
      "the ordinary release train holds the production path; the harness yields (never cancels) and the rescue plan covers the wait"
    );
  }
  if (input.ciDispatchInFlight > 0) {
    return refusal(
      "production-dispatch-in-flight",
      "a workflow_dispatch ci.yml production run is already in flight; dispatching another would race the exclusive production lock"
    );
  }

  if (!manual && input.autoEnabled !== true) {
    return noOp(
      "event-dispatch-disabled",
      "automatic dispatch is opt-in: set the repository variable SEV1_EVENT_DISPATCH_ENABLED=true after the synthetic rehearsal is accredited"
    );
  }

  if ((input.registry?.invalid ?? []).length > 0) {
    const names = input.registry.invalid.map((bad) => bad.file).join(", ");
    return refusal("registry-invalid", `fail-closed: invalid registry files block the dispatch (${names})`);
  }

  if (input.ciDispatchHistory.includes(signalSha)) {
    return noOp(
      "already-dispatched",
      "a workflow_dispatch ci.yml run for this SHA already exists; double dispatch is prevented without relying on registry write-back"
    );
  }

  const records = input.registry?.records ?? [];
  const isDispatchCandidate = (record) =>
    ACTIVE_STATUSES.includes(record.status) &&
    !record.phases?.dispatch?.at &&
    record.phases?.approval?.at &&
    typeof record.phases.approval.at === "string" &&
    !Number.isNaN(Date.parse(record.phases.approval.at));

  const eligible = records.filter((entry) => isDispatchCandidate(entry.record));
  if (eligible.length === 0) {
    const dispatchedHere = records.some(
      (entry) => entry.record.phases?.dispatch?.at && entry.record.candidate?.sha === signalSha
    );
    return dispatchedHere
      ? noOp("already-dispatched", "the registry already records the dispatch of this candidate")
      : noOp("no-accredited-incident", "no active incident with accredited approval gates matches this signal");
  }
  if (eligible.length > 1) {
    return refusal(
      "ambiguous-active-incidents",
      `more than one accredited incident matches the signal (${eligible.map((e) => e.record.id).join(", ")}); resolve the registry first`
    );
  }

  const { record } = eligible[0];
  if (input.incidentInput && input.incidentInput !== record.id) {
    return refusal("incident-id-mismatch", `the requested incident ${input.incidentInput} is not the accredited candidate ${record.id}`);
  }

  if (record.candidate?.sha !== signalSha) {
    const detail = `accredited candidate ${record.candidate?.sha ?? "unknown"} does not match the signal ${signalSha}; ${REUSE_MODES}`;
    if (manual) return refusal("candidate-sha-mismatch", detail);
    return noOp("candidate-sha-mismatch", detail, { incidentId: record.id });
  }

  if (!record.authorization?.releaseRef) {
    return refusal("authorization-missing", `incident ${record.id} lacks the PO release authorization reference`);
  }

  if (input.dryRun === true) {
    return {
      dispatch: false,
      dryRun: true,
      reason: "dry-run-plan",
      detail: "dry run: guards evaluated, nothing dispatched",
      incidentId: record.id,
      candidateSha: signalSha,
      refused: false,
    };
  }

  return {
    dispatch: true,
    dryRun: false,
    reason: "dispatch-approved",
    detail: `accredited incident ${record.id} (candidate ${signalSha}) may dispatch through the guarded ci.yml path`,
    incidentId: record.id,
    candidateSha: signalSha,
    refused: false,
  };
}

// ────────────────────────────────── CLI ──────────────────────────────────

function envInt(name) {
  const raw = process.env[name] ?? "";
  if (raw === "") return 0;
  const parsed = Number(raw);
  return Number.isInteger(parsed) ? parsed : NaN;
}

function envBool(name) {
  const raw = process.env[name] ?? "";
  if (raw === "true") return true;
  if (raw === "false" || raw === "") return false;
  return null;
}

function main() {
  if (!process.argv.includes("--evaluate")) {
    process.stderr.write("usage: sev1-dispatch-decision.mjs --evaluate  (facts via SEV1D_* env)\n");
    process.exit(2);
  }
  let history = [];
  try {
    history = JSON.parse(process.env.SEV1D_CI_DISPATCH_HISTORY ?? "[]");
  } catch {
    history = null;
  }
  const dryRun = envBool("SEV1D_DRY_RUN");
  if (dryRun === null) {
    process.stderr.write("fail-closed: SEV1D_DRY_RUN must be true, false, or empty\n");
    process.exit(1);
  }
  const registryDir = process.env.SEV1D_REGISTRY_DIR ?? "docs/incidents";
  const registry = loadRegistryFromDir(registryDir);
  const decision = decideSev1Dispatch({
    eventName: process.env.SEV1D_EVENT_NAME ?? "",
    workflowEvent: process.env.SEV1D_WORKFLOW_EVENT ?? "",
    workflowBranch: process.env.SEV1D_WORKFLOW_BRANCH ?? "",
    workflowRepo: process.env.SEV1D_WORKFLOW_REPO ?? "",
    workflowConclusion: process.env.SEV1D_WORKFLOW_CONCLUSION ?? "",
    workflowSha: process.env.SEV1D_WORKFLOW_SHA ?? "",
    repository: process.env.SEV1D_REPOSITORY ?? "",
    mainSha: process.env.SEV1D_MAIN_SHA ?? "",
    ciDispatchInFlight: envInt("SEV1D_CI_IN_FLIGHT"),
    windowInProgress: envInt("SEV1D_WINDOW_IN_PROGRESS"),
    ciDispatchHistory: history,
    autoEnabled: process.env.SEV1D_AUTO_ENABLED === "true",
    dryRun,
    incidentInput: process.env.SEV1D_INCIDENT_INPUT || null,
    registry,
  });
  if (dryRun === null) {
    process.stderr.write("fail-closed: SEV1D_DRY_RUN must be true, false, or empty\n");
    process.exit(1);
  }
  process.stdout.write(`${JSON.stringify(decision)}\n`);
  process.exit(decision.refused ? 1 : 0);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
