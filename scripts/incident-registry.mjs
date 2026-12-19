#!/usr/bin/env node
// #885 increment 2 — durable Sev-1 incident registry (repo-native).
//
// Each Sev-1 incident owns ONE versioned JSON record under docs/incidents/
// (schema below). The record is the durable, auditable artifact that
// docs/runbook-sev1-hotfix.md references: PO authorization links, scope,
// active owner, candidate SHA/tree, seals (verdicts, CI runs, guards),
// phase timestamps (declaration → containment → approval → dispatch →
// production → commercial outcome), orphan-run rescue state, and the
// commercial outcome (code published, data repair, exceptions,
// verification, prevention regression).
//
// Invariants enforced here (docs/FINANCIAL-INTEGRITY.md):
//   - Unknown is never zero: an absent fact is `null`, never "" , 0, or a
//     fabricated value; an evidenced phase with an unknown exact instant is
//     allowed ({at: null, ref: link}) and is surfaced by orphan detection.
//   - Corrections are append-only: `revisions` grows; history is never
//     rewritten (confirmed-records correction policy, docs/ARCHITECTURE.md).
//   - A publication never closes a data incident: `closed` requires the
//     commercial outcome verified, the data outcome resolved, and a
//     prevention regression recorded.
//
// This module is PURE except for the CLI entrypoint and the directory
// loader: it never performs remote execution, never mutates records, and
// never touches Firebase. Subcommands:
//   node scripts/incident-registry.mjs validate --dir docs/incidents [--file X]
//   node scripts/incident-registry.mjs rescue-plan --dir docs/incidents [--now ISO]
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const SCHEMA_VERSION = 1;
export const CLASSIFICATIONS = Object.freeze(["F0", "F1", "F2", "F3"]);
export const STATUSES = Object.freeze([
  "declared",
  "contained",
  "approved",
  "dispatched",
  "published",
  "resolved",
  "closed",
  "cancelled",
]);
export const ACTIVE_STATUSES = Object.freeze([
  "declared",
  "contained",
  "approved",
  "dispatched",
  "published",
]);
export const COMPONENTS = Object.freeze([
  "functions",
  "firestoreRules",
  "storageRules",
  "frontend",
  "data",
]);
export const PHASE_ORDER = Object.freeze([
  "declaration",
  "containment",
  "approval",
  "dispatch",
  "production",
  "commercialOutcome",
]);
export const SEAL_KINDS = Object.freeze([
  "po-declaration",
  "po-release-authorization",
  "code-verdict",
  "ux-verdict",
  "fin-verdict",
  "ci-run",
  "guards-run",
  "tree-identity",
  "publication",
  "data-repair",
  "prevention",
]);
export const CODE_PUBLISHED_STATES = Object.freeze(["unknown", "pending", "verified", "failed"]);
export const DATA_REPAIR_STATES = Object.freeze(["not-required", "pending", "verified", "exceptions"]);
export const ORPHAN_RESCUE_STATES = Object.freeze(["none", "open", "rescue-planned", "rescued"]);
export const STATUS_PHASE = Object.freeze({
  declared: "declaration",
  contained: "containment",
  approved: "approval",
  dispatched: "dispatch",
  published: "production",
  resolved: "commercialOutcome",
  closed: "commercialOutcome",
});

const ID_RE = /^sev1-\d{4}-\d{2}-\d{2}-\d+$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export const DEFAULT_ORPHAN_POLICY = Object.freeze({
  // PO operational targets (#885 criterion 5): alert when there is no owner
  // or no action; the registry thresholds below are the durable expression.
  ownerlessMinutes: 5,
  stuckApprovalMinutes: 60,
  dispatchOrphanMinutes: 90,
  publicationVerificationMinutes: 120,
  dataOutcomePendingMinutes: 1440,
  staleIncidentDays: 7,
});

const SEVERITY_RANK = Object.freeze({ critical: 0, high: 1, medium: 2 });

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isIso(value) {
  return typeof value === "string" && ISO_RE.test(value) && !Number.isNaN(Date.parse(value));
}

function isRef(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isSha(value) {
  return typeof value === "string" && SHA_RE.test(value);
}

function isInt(value, min = Number.MIN_SAFE_INTEGER) {
  return typeof value === "number" && Number.isInteger(value) && value >= min;
}

function refOrNull(value) {
  return value === null || value === undefined ? null : isRef(value) ? value : undefined;
}

// The sequential phase chain. `containment` runs in PARALLEL to diagnosis
// (docs/runbook-sev1-hotfix.md section 2) and is deliberately excluded from
// the ordering rule.
const CHAIN_PHASES = Object.freeze(["declaration", "approval", "dispatch", "production", "commercialOutcome"]);

function validatePhase(record, reasons) {
  const phases = record.phases;
  if (!isPlainObject(phases)) {
    reasons.push("phases must be an object with the six canonical phase entries");
    return;
  }
  for (const name of PHASE_ORDER) {
    const phase = phases[name];
    if (!isPlainObject(phase)) {
      reasons.push(`phases.${name} must be an object {at, ref}`);
      continue;
    }
    const at = phase.at;
    const ref = refOrNull(phase.ref);
    if (at !== null && at !== undefined && !isIso(at)) {
      reasons.push(`phases.${name}.at must be null or an ISO-8601 instant`);
    }
    if (ref === undefined) {
      reasons.push(`phases.${name}.ref must be null or a non-empty reference ("" is never valid)`);
    }
    if (isIso(at) && ref === null) {
      reasons.push(`phases.${name} with a known instant must carry its evidence ref`);
    }
    // Ordering rule: a timestamped chain phase presupposes every earlier
    // chain phase HAPPENED (evidenced by an instant or by a ref with an
    // unknown instant — unknown is never zero).
    if (CHAIN_PHASES.includes(name) && isIso(at)) {
      const index = CHAIN_PHASES.indexOf(name);
      const earlierMissing = CHAIN_PHASES.slice(0, index).some((earlier) => {
        const p = phases[earlier];
        return !(p && (isIso(p.at) || refOrNull(p.ref)));
      });
      if (earlierMissing) {
        reasons.push(`phases.${name}.at is recorded without the earlier chain phase evidence it presupposes`);
      }
    }
  }
  if (!(isIso(phases.declaration?.at))) {
    reasons.push("phases.declaration.at must be the recorded declaration instant");
  }
}

function validateStatusConsistency(record, reasons) {
  const status = record.status;
  const phaseName = STATUS_PHASE[status];
  if (!phaseName) return;
  // `contained` and `cancelled` are owner-declared operational states whose
  // evidence may still be in progress; accreditation (approval) and every
  // later phase must be evidenced in the registry.
  if (status === "declared") {
    if (!record.phases?.declaration || !isIso(record.phases.declaration.at)) {
      reasons.push(`status=${status} requires phases.declaration.at`);
    }
    return;
  }
  if (status === "contained" || status === "cancelled") return;
  const phase = record.phases?.[phaseName];
  const evidenced = Boolean(phase && (isIso(phase.at) || refOrNull(phase.ref)));
  if (!evidenced) {
    reasons.push(`status=${status} requires phases.${phaseName} evidence (at instant or ref with unknown instant)`);
  }
  if (status === "published" || status === "resolved" || status === "closed") {
    const outcome = record.commercialOutcome;
    if (!isPlainObject(outcome) || !["verified", "failed"].includes(outcome.codePublished)) {
      reasons.push(
        `status=${status} requires an assessed commercialOutcome (codePublished verified or failed, never unknown/pending once production happened)`
      );
    }
  }
}

function validateCommercialOutcome(record, reasons) {
  const outcome = record.commercialOutcome;
  const productionEvidenced = Boolean(
    record.phases && (isIso(record.phases.production?.at) || refOrNull(record.phases.production?.ref))
  );
  const statusDemands = ["published", "resolved", "closed"].includes(record.status);
  if (!productionEvidenced && !statusDemands) {
    if (outcome !== undefined && outcome !== null && !isPlainObject(outcome)) {
      reasons.push("commercialOutcome must be an object when present");
    }
    return;
  }
  if (!isPlainObject(outcome)) {
    reasons.push(
      "commercialOutcome is required and explicit once production happened (codePublished must be assessed)"
    );
    return;
  }
  if (!CODE_PUBLISHED_STATES.includes(outcome.codePublished)) {
    reasons.push("commercialOutcome.codePublished must be one of unknown|pending|verified|failed");
  }
  if (!DATA_REPAIR_STATES.includes(outcome.dataRepair)) {
    reasons.push("commercialOutcome.dataRepair must be one of not-required|pending|verified|exceptions");
  }
  if (!Array.isArray(outcome.exceptions)) {
    reasons.push("commercialOutcome.exceptions must be an array");
  }
  if (refOrNull(outcome.verificationRef) === undefined) {
    reasons.push('commercialOutcome.verificationRef must be null or a reference ("" is never valid)');
  }
  if (outcome.codePublished === "verified" && !isRef(outcome.verificationRef)) {
    reasons.push("commercialOutcome.codePublished=verified requires verificationRef evidence");
  }
  if (outcome.dataRepair === "exceptions" && (!Array.isArray(outcome.exceptions) || outcome.exceptions.length === 0)) {
    reasons.push("commercialOutcome.dataRepair=exceptions requires the accredited exceptions list");
  }
  const prevention = outcome.prevention;
  if (!isPlainObject(prevention)) {
    reasons.push("commercialOutcome.prevention must be an object {regressionRef, ref}");
  } else if (refOrNull(prevention.regressionRef) === undefined || refOrNull(prevention.ref) === undefined) {
    reasons.push('commercialOutcome.prevention refs must be null or non-empty ("" is never valid)');
  }
}

function validateClosed(record, reasons) {
  if (record.status !== "closed") return;
  const outcome = record.commercialOutcome;
  if (!isPlainObject(outcome)) return; // already reported
  if (outcome.codePublished !== "verified") {
    reasons.push("status=closed requires codePublished=verified");
  }
  if (!["verified", "not-required"].includes(outcome.dataRepair)) {
    reasons.push("status=closed requires the data outcome resolved (verified or not-required)");
  }
  if (!isRef(outcome.prevention?.regressionRef)) {
    reasons.push("status=closed requires the prevention regression reference (a publication never closes without prevention)");
  }
  if (!isIso(record.phases?.commercialOutcome?.at)) {
    reasons.push("status=closed requires phases.commercialOutcome.at");
  }
}

/**
 * Validate one registry record. Pure: returns {valid, reasons[]} and never
 * mutates the record. Unknown facts are null; empty strings are invalid.
 */
export function validateIncidentRecord(record) {
  const reasons = [];
  if (!isPlainObject(record)) {
    return { valid: false, reasons: ["record must be a JSON object"] };
  }
  if (record.schemaVersion !== SCHEMA_VERSION) {
    reasons.push(`schemaVersion must be ${SCHEMA_VERSION}`);
  }
  if (!(typeof record.id === "string" && ID_RE.test(record.id))) {
    reasons.push('id must match sev1-YYYY-MM-DD-<n>');
  }
  if (!isInt(record.issueNumber, 1)) {
    reasons.push("issueNumber must be a positive integer");
  }
  if (!isRef(record.title)) {
    reasons.push("title must be a non-empty string");
  }
  if (!CLASSIFICATIONS.includes(record.classification)) {
    reasons.push("classification must be one of F0|F1|F2|F3");
  }
  if (!STATUSES.includes(record.status)) {
    reasons.push("status must be one of the canonical incident statuses");
  }

  const auth = record.authorization;
  if (!isPlainObject(auth)) {
    reasons.push("authorization must be an object {declarationRef, declarationAt, releaseRef, releaseAt}");
  } else {
    if (!isRef(auth.declarationRef)) reasons.push("authorization.declarationRef must be a non-empty link");
    if (!isIso(auth.declarationAt)) reasons.push("authorization.declarationAt must be an ISO-8601 instant");
    if (["approved", "dispatched", "published", "resolved", "closed"].includes(record.status)) {
      if (!isRef(auth.releaseRef)) reasons.push(`authorization.releaseRef is mandatory once status=${record.status}`);
      if (!isIso(auth.releaseAt)) reasons.push(`authorization.releaseAt is mandatory once status=${record.status}`);
    } else {
      if (refOrNull(auth.releaseRef) === undefined || refOrNull(auth.releaseAt) === undefined) {
        reasons.push('authorization.releaseRef/releaseAt must be null or non-empty ("" is never valid)');
      }
    }
  }

  const owner = record.owner;
  if (!isPlainObject(owner)) {
    reasons.push("owner must be an object {active, assignedAt, history}");
  } else {
    if (!(owner.active === null || owner.active === undefined || isRef(owner.active))) {
      reasons.push('owner.active must be null (unknown) or a non-empty identifier');
    }
    if (isRef(owner.active) && !isIso(owner.assignedAt)) {
      reasons.push("owner.assignedAt is required when owner.active is set");
    }
    if (!Array.isArray(owner.history)) {
      reasons.push("owner.history must be an array");
    } else if (owner.history.some((h) => !isPlainObject(h) || !isRef(h.owner) || !isIso(h.from) || !(h.until === null || h.until === undefined || isIso(h.until)))) {
      reasons.push("owner.history entries must be {owner, from, until|null}");
    }
  }

  const scope = record.scope;
  if (!isPlainObject(scope)) {
    reasons.push("scope must be an object {components, description}");
  } else {
    if (!Array.isArray(scope.components) || scope.components.length === 0 || scope.components.some((c) => !COMPONENTS.includes(c))) {
      reasons.push(`scope.components must be a non-empty subset of ${COMPONENTS.join("|")}`);
    }
    if (!isRef(scope.description)) reasons.push("scope.description must be a non-empty string");
  }

  const candidate = record.candidate;
  if (!isPlainObject(candidate)) {
    reasons.push("candidate must be an object {sha, tree, version, pr}");
  } else {
    if (!(candidate.sha === null || candidate.sha === undefined || isSha(candidate.sha))) {
      reasons.push("candidate.sha must be null or a full 40-hex SHA");
    }
    if (!(candidate.tree === null || candidate.tree === undefined || isSha(candidate.tree))) {
      reasons.push("candidate.tree must be null or a full 40-hex tree id");
    }
    if (!(candidate.version === null || candidate.version === undefined || isRef(candidate.version))) {
      reasons.push('candidate.version must be null or non-empty ("" is never valid)');
    }
    if (!(candidate.pr === null || candidate.pr === undefined || isInt(candidate.pr, 1))) {
      reasons.push("candidate.pr must be null or a positive integer");
    }
  }

  if (!Array.isArray(record.seals)) {
    reasons.push("seals must be an array");
  } else if (
    record.seals.some(
      (s) =>
        !isPlainObject(s) ||
        !SEAL_KINDS.includes(s.kind) ||
        !isRef(s.ref) ||
        !isIso(s.recordedAt) ||
        !(s.sha === null || s.sha === undefined || isSha(s.sha))
    )
  ) {
    reasons.push("each seal must be {kind, ref, recordedAt, sha|null} from the auditable vocabulary");
  }

  validatePhase(record, reasons);
  if (STATUSES.includes(record.status)) validateStatusConsistency(record, reasons);
  validateCommercialOutcome(record, reasons);
  validateClosed(record, reasons);

  const rescue = record.orphanRescue;
  if (!isPlainObject(rescue)) {
    reasons.push("orphanRescue must be an object {state, lastPlanKey, notes}");
  } else {
    if (!ORPHAN_RESCUE_STATES.includes(rescue.state)) {
      reasons.push("orphanRescue.state must be one of none|open|rescue-planned|rescued");
    }
    if (refOrNull(rescue.lastPlanKey) === undefined) {
      reasons.push('orphanRescue.lastPlanKey must be null or non-empty ("" is never valid)');
    }
    if (!Array.isArray(rescue.notes) || rescue.notes.some((n) => !isRef(n))) {
      reasons.push("orphanRescue.notes must be an array of non-empty strings");
    }
  }

  if (!Array.isArray(record.revisions) || record.revisions.length === 0) {
    reasons.push("revisions must be a non-empty array (append-only history)");
  } else {
    record.revisions.forEach((rev, index) => {
      if (
        !isPlainObject(rev) ||
        rev.revision !== index + 1 ||
        !isIso(rev.at) ||
        !isRef(rev.author) ||
        !isRef(rev.change) ||
        !(rev.ref === null || rev.ref === undefined || isRef(rev.ref))
      ) {
        reasons.push(`revisions[${index}] must be {revision: ${index + 1}, at, author, change, ref|null} — history is append-only and consecutive`);
      }
    });
  }

  return { valid: reasons.length === 0, reasons };
}

/**
 * Load every JSON record under a registry directory. Documentation files
 * are ignored; unparsable or schema-invalid files are REPORTED, never
 * silently dropped. A missing directory is a visible failure.
 */
export function loadRegistryFromDir(dir) {
  const records = [];
  const invalid = [];
  let names = [];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
  } catch (error) {
    return { records, invalid: [{ file: String(dir), reasons: [`registry directory unreadable or missing: ${error?.code ?? error?.message ?? "unknown"}`] }] };
  }
  for (const name of names) {
    const file = join(dir, name);
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      invalid.push({ file: name, reasons: ["unparsable JSON"] });
      continue;
    }
    const result = validateIncidentRecord(parsed);
    if (result.valid) records.push({ file: name, record: parsed });
    else invalid.push({ file: name, reasons: result.reasons });
  }
  return { records, invalid };
}

function lastRevisionAt(record) {
  const revisions = Array.isArray(record.revisions) ? record.revisions : [];
  const last = revisions[revisions.length - 1];
  return last && isIso(last.at) ? last.at : null;
}

function ageMinutes(fromIso, nowMs) {
  if (!isIso(fromIso)) return null;
  const ms = nowMs - Date.parse(fromIso);
  return Number.isFinite(ms) ? Math.max(0, Math.round(ms / 60000)) : null;
}

function pushItem(items, entry) {
  items.push({
    incidentId: entry.record.id ?? null,
    issueNumber: entry.record.issueNumber ?? null,
    kind: entry.kind,
    severity: entry.severity,
    since: entry.since ?? null,
    ageMinutes: entry.ageMinutes ?? null,
    requiresPoAuthorization: entry.requiresPoAuthorization === true,
    suggestedActions: entry.suggestedActions,
    detail: entry.detail ?? null,
    idempotencyKey: `${entry.kind}:${entry.record.id ?? "unknown"}`,
  });
}

/**
 * Detect expired/abandoned incident states and produce a rescue plan.
 *
 * PURE and IDEMPOTENT: identical inputs produce an identical plan; the
 * plan NEVER executes anything remote and never mutates records. The
 * incident owner (or the runbook operator) acts on the plan.
 */
export function detectOrphans({ records, invalidRecords = [], now, policy = DEFAULT_ORPHAN_POLICY }) {
  const nowIso = typeof now === "string" ? now : new Date(now).toISOString();
  const nowMs = Date.parse(nowIso);
  const items = [];

  for (const bad of invalidRecords) {
    items.push({
      incidentId: null,
      issueNumber: null,
      kind: "invalid-record",
      severity: "critical",
      since: null,
      ageMinutes: null,
      requiresPoAuthorization: false,
      suggestedActions: [
        "fix or quarantine the registry file; a fail-closed registry blocks the Sev-1 dispatch harness",
      ],
      detail: `${bad.file}: ${(bad.reasons ?? []).join("; ")}`,
      idempotencyKey: `invalid-record:${bad.file}`,
    });
  }

  for (const { record } of records) {
    const active = ACTIVE_STATUSES.includes(record.status);
    const phases = record.phases ?? {};
    const observedAt = lastRevisionAt(record);

    if (active && !(record.owner && isRef(record.owner.active))) {
      const since = isIso(phases.declaration?.at) ? phases.declaration.at : observedAt;
      const age = ageMinutes(since, nowMs);
      if (age === null || age > policy.ownerlessMinutes) {
        pushItem(items, {
          record,
          kind: "ownerless",
          severity: "high",
          since,
          ageMinutes: age,
          requiresPoAuthorization: false,
          suggestedActions: [
            "assign an active incident owner and record it in owner.active with a new revision",
          ],
          detail: "an active Sev-1 incident without an active owner is an orphan by definition (#885 criterion 1)",
        });
      }
    }

    if (
      active &&
      ["declared", "contained", "approved"].includes(record.status) &&
      isIso(phases.approval?.at) &&
      !isIso(phases.dispatch?.at)
    ) {
      const age = ageMinutes(phases.approval.at, nowMs);
      if (age !== null && age >= policy.stuckApprovalMinutes) {
        pushItem(items, {
          record,
          kind: "approval-stuck",
          severity: "high",
          since: phases.approval.at,
          ageMinutes: age,
          requiresPoAuthorization: false,
          suggestedActions: [
            "dispatch the accredited candidate through the Sev-1 urgent path (docs/runbook-sev1-hotfix.md) or via sev1-dispatch",
            "record the blocking cause and next action in the registry with a new revision",
          ],
          detail: "gates accredited (approval instant recorded) but no dispatch recorded",
        });
      }
    }

    if (active && isIso(phases.dispatch?.at) && !isIso(phases.production?.at) && record.status === "dispatched") {
      const age = ageMinutes(phases.dispatch.at, nowMs);
      if (age !== null && age >= policy.dispatchOrphanMinutes) {
        pushItem(items, {
          record,
          kind: "dispatch-orphan",
          severity: "critical",
          since: phases.dispatch.at,
          ageMinutes: age,
          requiresPoAuthorization: false,
          suggestedActions: [
            "verify the dispatched ci.yml run for the candidate SHA (the dispatch ref in phases.dispatch points to it)",
            "if the runner died, re-dispatch the accredited candidate (idempotent: the release guard and the in-flight checks prevent double production)",
            "apply HOLD and docs/partial-release-recovery.md if components diverged",
          ],
          detail: "a recorded dispatch without a verified production is an orphan run (#885 criterion 1)",
        });
      }
    }

    const outcome = record.commercialOutcome;
    if (active && isIso(phases.production?.at) && isPlainObject(outcome) && ["unknown", "pending"].includes(outcome.codePublished)) {
      const age = ageMinutes(phases.production.at, nowMs);
      if (age !== null && age >= policy.publicationVerificationMinutes) {
        pushItem(items, {
          record,
          kind: "publication-unverified",
          severity: "critical",
          since: phases.production.at,
          ageMinutes: age,
          requiresPoAuthorization: false,
          suggestedActions: [
            "verify the served version in production and record commercialOutcome.codePublished with verificationRef evidence",
          ],
          detail: "the publication outcome was never assessed; unknown is a state that must be resolved, not assumed",
        });
      }
    }

    if (
      active &&
      isPlainObject(outcome) &&
      outcome.dataRepair === "pending" &&
      (isIso(phases.production?.at) || isRef(phases.production?.ref))
    ) {
      const since = isIso(phases.production?.at) ? phases.production.at : observedAt;
      const age = ageMinutes(since, nowMs);
      if (age === null || age >= policy.dataOutcomePendingMinutes) {
        pushItem(items, {
          record,
          kind: "data-outcome-pending",
          severity: "high",
          since,
          ageMinutes: age,
          requiresPoAuthorization: true,
          suggestedActions: [
            "a publication does not close a data incident: prepare the data-repair scope with exact IDs and a non-mutating preview",
            "request the separate explicit PO authorization before any productive data repair",
          ],
          detail: "code published but the historical/data repair outcome is still pending (#885 17-dic regression)",
        });
      }
    }

    if (
      active &&
      isPlainObject(outcome) &&
      outcome.dataRepair === "exceptions" &&
      Array.isArray(outcome.exceptions) &&
      outcome.exceptions.length > 0 &&
      !["resolved", "closed"].includes(record.status)
    ) {
      pushItem(items, {
        record,
        kind: "open-exceptions",
        severity: "high",
        since: isIso(phases.production?.at) ? phases.production.at : observedAt,
        ageMinutes: ageMinutes(isIso(phases.production?.at) ? phases.production.at : observedAt, nowMs),
        requiresPoAuthorization: true,
        suggestedActions: [
          "present the accredited exceptions to the PO for disposition; they remain visible until resolved",
        ],
        detail: `${outcome.exceptions.length} accredited exception(s) remain open`,
      });
    }

    if (active) {
      const missingInstants = PHASE_ORDER.filter(
        (name) => name !== "declaration" && !isIso(phases[name]?.at) && isRef(phases[name]?.ref)
      );
      if (missingInstants.length > 0) {
        pushItem(items, {
          record,
          kind: "missing-phase-instant",
          severity: "medium",
          since: observedAt,
          ageMinutes: null,
          requiresPoAuthorization: false,
          suggestedActions: [
            `record the exact effective instants for ${missingInstants.join(", ")} from their evidence; unknown stays null until evidenced`,
          ],
          detail: `phases evidenced without a known instant: ${missingInstants.join(", ")}`,
        });
      }
    }

    if (active) {
      const ageDays = ageMinutes(observedAt, nowMs);
      if (ageDays !== null && ageDays >= policy.staleIncidentDays * 24 * 60) {
        pushItem(items, {
          record,
          kind: "stale-incident",
          severity: "medium",
          since: observedAt,
          ageMinutes: ageDays,
          requiresPoAuthorization: false,
          suggestedActions: [
            "review the incident state and refresh the record with a new revision (or move it to closed/cancelled with the required evidence)",
          ],
          detail: "no registry activity for the stale threshold; active incidents are never left unattended",
        });
      }
    }
  }

  items.sort((a, b) => {
    const rank = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
    if (rank !== 0) return rank;
    const idA = a.incidentId ?? "\uffff";
    const idB = b.incidentId ?? "\uffff";
    if (idA !== idB) return idA < idB ? -1 : 1;
    return a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0;
  });

  return { now: nowIso, items };
}

// ────────────────────────────────── CLI ──────────────────────────────────

function readArg(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function main() {
  const command = process.argv[2];
  if (command === "validate") {
    const file = readArg("--file");
    const dir = readArg("--dir");
    if (!file && !dir) {
      process.stderr.write("usage: incident-registry.mjs validate --dir <dir> [--file <path>]\n");
      process.exit(2);
    }
    if (file) {
      let parsed;
      try {
        parsed = JSON.parse(readFileSync(file, "utf8"));
      } catch (error) {
        process.stdout.write(`${file}: invalid — unparsable JSON (${error.message})\n`);
        process.exit(1);
      }
      const result = validateIncidentRecord(parsed);
      if (result.valid) {
        process.stdout.write(`${file}: ok\n`);
        process.exit(0);
      }
      process.stdout.write(`${file}: invalid — ${result.reasons.join("; ")}\n`);
      process.exit(1);
    }
    const loaded = loadRegistryFromDir(dir);
    for (const { file: name } of loaded.records) {
      process.stdout.write(`${name}: ok\n`);
    }
    for (const bad of loaded.invalid) {
      process.stdout.write(`${bad.file}: invalid — ${bad.reasons.join("; ")}\n`);
    }
    process.exit(loaded.invalid.length > 0 ? 1 : 0);
  }
  if (command === "rescue-plan") {
    const dir = readArg("--dir");
    const now = readArg("--now") ?? new Date().toISOString();
    if (!dir) {
      process.stderr.write("usage: incident-registry.mjs rescue-plan --dir <dir> [--now ISO]\n");
      process.exit(2);
    }
    const loaded = loadRegistryFromDir(dir);
    const plan = detectOrphans({ records: loaded.records, invalidRecords: loaded.invalid, now });
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    process.exit(0);
  }
  process.stderr.write(
    "usage: incident-registry.mjs validate --dir <dir> [--file <path>] | rescue-plan --dir <dir> [--now ISO]\n"
  );
  process.exit(2);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
