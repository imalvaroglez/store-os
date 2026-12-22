#!/usr/bin/env node

const SHA_RE = /^[0-9a-f]{40}$/;
// Start event-triggered releases once the planned pre-window CI preparation
// cutoff has passed. The scheduled 07:30 run remains a fallback.
const DAILY_CUTOFF_MINUTES = 6 * 60;

export function evaluateReleaseWindowTrigger(input) {
  const eventName = input?.eventName;
  const mainSha = input?.mainSha ?? "";
  if (!SHA_RE.test(mainSha)) {
    return { eligible: false, frozenSha: "", reuseCi: false, reason: "invalid-main-sha" };
  }
  // PO 2026-12-22 (#923): la ventana diaria es respaldo, no límite — varias
  // publicaciones elegibles el mismo día son válidas. La deduplicación por
  // versión/SHA vive en el release guard (check-release.cjs).
  if (eventName === "schedule" || eventName === "workflow_dispatch") {
    return { eligible: true, frozenSha: mainSha, reuseCi: false, reason: "eligible" };
  }
  if (eventName !== "workflow_run") {
    return { eligible: false, frozenSha: mainSha, reuseCi: false, reason: "unsupported-trigger" };
  }

  const workflowSha = input?.workflowSha ?? "";
  const localMinutes = Number(input?.localMinutes);
  if (input?.workflowEvent !== "push" || input?.workflowBranch !== "main" || input?.workflowConclusion !== "success") {
    return { eligible: false, frozenSha: mainSha, reuseCi: false, reason: "source-ci-not-main-push-success" };
  }
  if (!SHA_RE.test(workflowSha) || workflowSha !== mainSha) {
    return { eligible: false, frozenSha: mainSha, reuseCi: false, reason: "source-sha-is-stale-or-invalid" };
  }
  if (!Number.isInteger(localMinutes) || localMinutes < DAILY_CUTOFF_MINUTES || localMinutes >= 24 * 60) {
    return { eligible: false, frozenSha: workflowSha, reuseCi: false, reason: "before-release-cutoff-or-invalid-time" };
  }
  return { eligible: true, frozenSha: workflowSha, reuseCi: true, reason: "eligible" };
}

if (process.argv.includes("--evaluate")) {
  const result = evaluateReleaseWindowTrigger({
    eventName: process.env.EVENT_NAME,
    workflowEvent: process.env.WORKFLOW_EVENT,
    workflowBranch: process.env.WORKFLOW_BRANCH,
    workflowConclusion: process.env.WORKFLOW_CONCLUSION,
    workflowSha: process.env.WORKFLOW_SHA,
    mainSha: process.env.MAIN_SHA,
    localMinutes: process.env.LOCAL_MINUTES,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!result.eligible && result.reason === "invalid-main-sha") process.exitCode = 1;
}
