// #885 increment 2 — durable Sev-1 incident registry contract tests.
// Pure validation, directory loading, and orphan detection are exercised
// against synthetic fixtures only: no network, no GitHub API, no Firebase,
// no remote execution of any kind. The real record under docs/incidents/ is
// validated as data, never mutated by these tests.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  DEFAULT_ORPHAN_POLICY,
  detectOrphans,
  loadRegistryFromDir,
  validateIncidentRecord,
} from "./incident-registry.mjs";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const T0 = "2026-12-16T19:54:50Z";
const T1 = "2026-12-16T20:10:43Z";
const T2 = "2026-12-16T23:15:21Z";
const T3 = "2026-12-17T05:00:00Z";
const T4 = "2026-12-17T06:00:00Z";
const NOW = "2026-12-17T12:00:00Z";

/** A fully valid synthetic record; tests mutate one field at a time. */
function validRecord(overrides = {}) {
  return {
    schemaVersion: 1,
    id: "sev1-2026-12-16-883",
    issueNumber: 883,
    title: "Incidente sintético de prueba",
    classification: "F3",
    status: "approved",
    authorization: {
      declarationRef: "https://github.com/imalvaroglez/store-os/issues/883#issuecomment-1",
      declarationAt: T1,
      releaseRef: "https://github.com/imalvaroglez/store-os/issues/883#issuecomment-2",
      releaseAt: T0,
    },
    owner: {
      active: "session-a",
      assignedAt: T1,
      history: [{ owner: "session-a", from: T1, until: null }],
    },
    scope: {
      components: ["functions", "frontend"],
      description: "Descripción sintética del alcance.",
    },
    candidate: { sha: SHA_A, tree: SHA_B, version: "1.39.1", pr: 900 },
    seals: [
      {
        kind: "code-verdict",
        ref: "https://github.com/imalvaroglez/store-os/issues/900#issuecomment-3",
        sha: SHA_A,
        recordedAt: T2,
      },
    ],
    phases: {
      declaration: { at: T1, ref: "https://example.com/declaration" },
      containment: { at: null, ref: null },
      approval: { at: T2, ref: "https://example.com/approval" },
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
      { revision: 1, at: T1, author: "test", change: "registro inicial sintético", ref: null },
    ],
    ...overrides,
  };
}

function writtenDir(records, extraFiles = []) {
  const dir = mkdtempSync(join(tmpdir(), "incident-registry-"));
  for (const [name, record] of records) {
    writeFileSync(join(dir, name), JSON.stringify(record, null, 2) + "\n");
  }
  for (const [name, content] of extraFiles) {
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

// ─────────────────────────── validateIncidentRecord ───────────────────────────

test("a complete synthetic record validates", () => {
  const result = validateIncidentRecord(validRecord());
  assert.equal(result.valid, true, result.reasons.join("; "));
});

test("the record must be an object with the declared schema version", () => {
  for (const bad of [null, undefined, [], "x", 5]) {
    const result = validateIncidentRecord(bad);
    assert.equal(result.valid, false, String(bad));
  }
  assert.equal(validateIncidentRecord({ ...validRecord(), schemaVersion: 2 }).valid, false);
  assert.equal(validateIncidentRecord({ ...validRecord(), schemaVersion: "1" }).valid, false);
});

test("identity fields are shape-checked", () => {
  assert.equal(validateIncidentRecord({ ...validRecord(), id: "incident-883" }).valid, false);
  assert.equal(validateIncidentRecord({ ...validRecord(), id: "sev1-2026-12-16-abc" }).valid, false);
  assert.equal(validateIncidentRecord({ ...validRecord(), issueNumber: 0 }).valid, false);
  assert.equal(validateIncidentRecord({ ...validRecord(), issueNumber: "883" }).valid, false);
  assert.equal(validateIncidentRecord({ ...validRecord(), title: "" }).valid, false);
  assert.equal(validateIncidentRecord({ ...validRecord(), classification: "F9" }).valid, false);
  assert.equal(validateIncidentRecord({ ...validRecord(), status: "merged" }).valid, false);
});

test("empty strings never pass as references: unknown is null, never zero", () => {
  const record = validRecord();
  record.authorization.releaseRef = "";
  assert.equal(validateIncidentRecord(record).valid, false);
  const seal = validRecord();
  seal.seals[0].ref = "";
  assert.equal(validateIncidentRecord(seal).valid, false);
});

test("malformed SHAs are rejected wherever they appear", () => {
  for (const sha of ["", "80cd125", SHA_A.slice(0, 39), SHA_A + "a", SHA_A.slice(0, 20) + "z".repeat(20), SHA_A.toUpperCase()]) {
    const candidate = validRecord({ candidate: { sha, tree: SHA_B, version: "1.0.0", pr: null } });
    assert.equal(validateIncidentRecord(candidate).valid, false, sha);
  }
  const seal = validRecord();
  seal.seals[0].sha = "nothex";
  assert.equal(validateIncidentRecord(seal).valid, false);
});

test("authorization evidence is mandatory once the incident is approved or later", () => {
  for (const status of ["approved", "dispatched", "published", "resolved", "closed"]) {
    const missing = validRecord({ status });
    missing.authorization.releaseRef = null;
    assert.equal(validateIncidentRecord(missing).valid, false, status);
    const undated = validRecord({ status });
    undated.authorization.releaseAt = null;
    assert.equal(validateIncidentRecord(undated).valid, false, status);
  }
  for (const status of ["declared", "contained", "cancelled"]) {
    const record = validRecord({ status });
    record.authorization.releaseRef = null;
    record.authorization.releaseAt = null;
    assert.equal(validateIncidentRecord(record).valid, true, status);
  }
});

test("the declared status requires its phase evidence", () => {
  const published = validRecord({
    status: "published",
    phases: {
      declaration: { at: T1, ref: "https://example.com/declaration" },
      containment: { at: null, ref: null },
      approval: { at: T2, ref: "https://example.com/approval" },
      dispatch: { at: T3, ref: "https://example.com/dispatch" },
      production: { at: null, ref: "https://example.com/production" },
      commercialOutcome: { at: null, ref: null },
    },
    commercialOutcome: {
      codePublished: "verified",
      dataRepair: "verified",
      exceptions: [],
      verificationRef: "https://example.com/verification",
      prevention: { regressionRef: "https://example.com/regression", ref: null },
    },
  });
  assert.equal(validateIncidentRecord(published).valid, true);
  const noProduction = JSON.parse(JSON.stringify(published));
  noProduction.phases.production = { at: null, ref: null };
  assert.equal(validateIncidentRecord(noProduction).valid, false);
});

test("an incident record cannot exist without a declaration instant", () => {
  const record = validRecord();
  record.phases.declaration.at = null;
  assert.equal(validateIncidentRecord(record).valid, false);
});

test("phase instants must respect the declared order", () => {
  const record = validRecord();
  record.phases.approval = { at: null, ref: null };
  record.phases.dispatch = { at: T3, ref: "https://example.com/dispatch" };
  assert.equal(validateIncidentRecord(record).valid, false);
  record.phases.approval = { at: T2, ref: "https://example.com/approval" };
  assert.equal(validateIncidentRecord(record).valid, true);
  record.phases.production = { at: T4, ref: "https://example.com/production" };
  assert.equal(validateIncidentRecord(record).valid, true);
  // A timestamped phase carries its evidence ref; an evidenced phase without a
  // known instant is allowed (unknown stays unknown) for non-declaration phases.
  const undated = validRecord();
  undated.phases.dispatch = { at: null, ref: "https://example.com/dispatch" };
  assert.equal(validateIncidentRecord(undated).valid, true);
  const undatedNoRef = validRecord();
  undatedNoRef.phases.approval = { at: null, ref: null };
  undatedNoRef.status = "contained";
  assert.equal(validateIncidentRecord(undatedNoRef).valid, true);
});

test("a timestamped phase without an evidence ref is rejected", () => {
  const record = validRecord();
  record.phases.approval = { at: T2, ref: null };
  assert.equal(validateIncidentRecord(record).valid, false);
});

test("commercial outcome is explicit once production happened", () => {
  const record = validRecord({ status: "published" });
  record.phases.dispatch = { at: T3, ref: "https://example.com/dispatch" };
  record.phases.production = { at: T4, ref: "https://example.com/production" };
  const result = validateIncidentRecord(record);
  assert.equal(result.valid, false);
  assert.ok(result.reasons.some((r) => /commercialOutcome|codePublished/i.test(r)));

  record.commercialOutcome = {
    codePublished: "verified",
    dataRepair: "pending",
    exceptions: [],
    verificationRef: "https://example.com/verification",
    prevention: { regressionRef: null, ref: null },
  };
  assert.equal(validateIncidentRecord(record).valid, true);

  const unverifiable = JSON.parse(JSON.stringify(record));
  unverifiable.commercialOutcome.verificationRef = null;
  assert.equal(validateIncidentRecord(unverifiable).valid, false);

  const exceptionless = JSON.parse(JSON.stringify(record));
  exceptionless.commercialOutcome.dataRepair = "exceptions";
  const failed = validateIncidentRecord(exceptionless);
  assert.equal(failed.valid, false);
  assert.ok(failed.reasons.some((r) => /exception/i.test(r)));
  exceptionless.commercialOutcome.exceptions = [
    { summary: "3 piezas en excepción acreditada", ref: "https://example.com/exception" },
  ];
  assert.equal(validateIncidentRecord(exceptionless).valid, true);
});

test("closing an incident demands verified publication, resolved data outcome, and a prevention regression", () => {
  const closed = validRecord({ status: "closed" });
  closed.phases.dispatch = { at: T3, ref: "https://example.com/dispatch" };
  closed.phases.production = { at: T4, ref: "https://example.com/production" };
  closed.phases.commercialOutcome = { at: "2026-12-18T00:00:00Z", ref: "https://example.com/outcome" };
  closed.commercialOutcome = {
    codePublished: "verified",
    dataRepair: "pending",
    exceptions: [],
    verificationRef: "https://example.com/verification",
    prevention: { regressionRef: null, ref: null },
  };
  assert.equal(validateIncidentRecord(closed).valid, false);
  closed.commercialOutcome.dataRepair = "verified";
  closed.commercialOutcome.prevention.regressionRef = "https://example.com/regression";
  assert.equal(validateIncidentRecord(closed).valid, true);
});

test("revisions are consecutive, append-only, and attributed", () => {
  const missing = validRecord();
  missing.revisions = [];
  assert.equal(validateIncidentRecord(missing).valid, false);
  const gap = validRecord();
  gap.revisions.push({ revision: 3, at: T2, author: "x", change: "c", ref: null });
  assert.equal(validateIncidentRecord(gap).valid, false);
  const unattributed = validRecord();
  unattributed.revisions[0].author = "";
  assert.equal(validateIncidentRecord(unattributed).valid, false);
  const two = validRecord();
  two.revisions.push({ revision: 2, at: T2, author: "x", change: "corrección trazable", ref: null });
  assert.equal(validateIncidentRecord(two).valid, true);
});

test("owner history and orphan-rescue state are shape-checked", () => {
  const owner = validRecord();
  owner.owner.history.push({ owner: "", from: T1, until: null });
  assert.equal(validateIncidentRecord(owner).valid, false);
  const active = validRecord();
  active.owner.active = "session-b";
  active.owner.assignedAt = null;
  assert.equal(validateIncidentRecord(active).valid, false);
  const rescue = validRecord();
  rescue.orphanRescue.state = "auto-executed";
  assert.equal(validateIncidentRecord(rescue).valid, false);
});

test("scope components come from the canonical release-component list", () => {
  const record = validRecord();
  record.scope.components = ["backend"];
  assert.equal(validateIncidentRecord(record).valid, false);
  record.scope.components = [];
  assert.equal(validateIncidentRecord(record).valid, false);
});

test("seal kinds are constrained to the auditable evidence vocabulary", () => {
  const record = validRecord();
  record.seals[0].kind = "vibes";
  assert.equal(validateIncidentRecord(record).valid, false);
});

// ──────────────────────────── loadRegistryFromDir ────────────────────────────

test("the registry loader reads every JSON record and skips documentation files", () => {
  const dir = writtenDir(
    [["sev1-2026-12-16-883.json", validRecord()]],
    [["README.md", "# Incidentes\n"], ["notas.txt", "x"]]
  );
  try {
    const loaded = loadRegistryFromDir(dir);
    assert.equal(loaded.records.length, 1);
    assert.equal(loaded.invalid.length, 0);
    assert.equal(loaded.records[0].record.id, "sev1-2026-12-16-883");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unparsable or schema-invalid file is reported, never silently dropped", () => {
  const dir = writtenDir(
    [["sev1-2026-12-16-883.json", validRecord()]],
    [["sev1-2026-12-20-999.json", "{ not json"]]
  );
  try {
    const loaded = loadRegistryFromDir(dir);
    assert.equal(loaded.records.length, 1);
    assert.equal(loaded.invalid.length, 1);
    assert.match(loaded.invalid[0].reasons.join(" "), /unparsable|json/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing registry directory is a visible failure, not an empty registry", () => {
  const loaded = loadRegistryFromDir(join(tmpdir(), "incident-registry-does-not-exist"));
  assert.equal(loaded.records.length, 0);
  assert.equal(loaded.invalid.length, 1);
  assert.match(loaded.invalid[0].reasons.join(" "), /unreadable|missing|enoent/i);
});

// ─────────────────────────────── detectOrphans ───────────────────────────────

const P = DEFAULT_ORPHAN_POLICY;

function recordWithPhase(name, entry, overrides = {}) {
  const record = validRecord(overrides);
  record.phases[name] = entry;
  return record;
}

test("no incidents, no plan items", () => {
  const plan = detectOrphans({ records: [], invalidRecords: [], now: NOW });
  assert.deepEqual(plan.items, []);
});

test("an active incident without an owner is flagged quickly", () => {
  const record = validRecord();
  record.owner.active = null;
  record.owner.assignedAt = null;
  const plan = detectOrphans({ records: [{ file: "x.json", record }], invalidRecords: [], now: NOW });
  const item = plan.items.find((i) => i.kind === "ownerless");
  assert.ok(item, JSON.stringify(plan.items));
  assert.equal(item.incidentId, "sev1-2026-12-16-883");
});

test("accredited approval without dispatch becomes a rescue item after the threshold", () => {
  const record = recordWithPhase("approval", { at: T2, ref: "https://example.com/approval" });
  const early = detectOrphans({
    records: [{ file: "x.json", record }],
    invalidRecords: [],
    now: "2026-12-16T23:45:00Z",
  });
  assert.equal(early.items.filter((i) => i.kind === "approval-stuck").length, 0);
  const late = detectOrphans({
    records: [{ file: "x.json", record }],
    invalidRecords: [],
    now: "2026-12-17T02:00:00Z",
  });
  const item = late.items.find((i) => i.kind === "approval-stuck");
  assert.ok(item);
  assert.ok(item.ageMinutes >= P.stuckApprovalMinutes);
  assert.equal(item.requiresPoAuthorization, false);
});

test("a recorded dispatch without a verified production is an orphan run", () => {
  const record = recordWithPhase("dispatch", { at: T3, ref: "https://example.com/dispatch" }, {
    status: "dispatched",
  });
  const late = detectOrphans({
    records: [{ file: "x.json", record }],
    invalidRecords: [],
    now: "2026-12-17T08:00:00Z",
  });
  const item = late.items.find((i) => i.kind === "dispatch-orphan");
  assert.ok(item);
  assert.equal(item.requiresPoAuthorization, false);
});

test("a publication without a verified commercial outcome is surfaced, not assumed", () => {
  const record = recordWithPhase("production", { at: T4, ref: "https://example.com/production" }, {
    status: "published",
    commercialOutcome: {
      codePublished: "unknown",
      dataRepair: "pending",
      exceptions: [],
      verificationRef: null,
      prevention: { regressionRef: null, ref: null },
    },
  });
  const late = detectOrphans({
    records: [{ file: "x.json", record }],
    invalidRecords: [],
    now: "2026-12-17T12:00:00Z",
  });
  assert.ok(late.items.find((i) => i.kind === "publication-unverified"));
});

test("a pending data repair keeps the incident visibly open after publication", () => {
  const record = recordWithPhase("production", { at: T4, ref: "https://example.com/production" }, {
    status: "published",
    commercialOutcome: {
      codePublished: "verified",
      dataRepair: "pending",
      exceptions: [],
      verificationRef: "https://example.com/v",
      prevention: { regressionRef: null, ref: null },
    },
  });
  const plan = detectOrphans({
    records: [{ file: "x.json", record }],
    invalidRecords: [],
    now: "2026-12-18T12:00:00Z",
  });
  const item = plan.items.find((i) => i.kind === "data-outcome-pending");
  assert.ok(item);
  assert.equal(item.requiresPoAuthorization, true);
});

test("accredited open exceptions stay visible until disposition", () => {
  const record = recordWithPhase("production", { at: T4, ref: "https://example.com/production" }, {
    status: "published",
    commercialOutcome: {
      codePublished: "verified",
      dataRepair: "exceptions",
      exceptions: [{ summary: "3 piezas", ref: "https://example.com/e" }],
      verificationRef: "https://example.com/v",
      prevention: { regressionRef: null, ref: null },
    },
  });
  const plan = detectOrphans({
    records: [{ file: "x.json", record }],
    invalidRecords: [],
    now: NOW,
  });
  assert.ok(plan.items.find((i) => i.kind === "open-exceptions"));
});

test("an evidenced phase without a known instant demands the exact timestamp", () => {
  const record = recordWithPhase("production", { at: null, ref: "https://example.com/production" }, {
    status: "published",
    commercialOutcome: {
      codePublished: "verified",
      dataRepair: "verified",
      exceptions: [],
      verificationRef: "https://example.com/v",
      prevention: { regressionRef: "https://example.com/r", ref: null },
    },
  });
  const plan = detectOrphans({ records: [{ file: "x.json", record }], invalidRecords: [], now: NOW });
  const item = plan.items.find((i) => i.kind === "missing-phase-instant");
  assert.ok(item);
  assert.equal(item.ageMinutes, null);
});

test("closed incidents are not flagged as orphans", () => {
  const record = validRecord({ status: "closed" });
  record.phases.dispatch = { at: T3, ref: "https://example.com/dispatch" };
  record.phases.production = { at: T4, ref: "https://example.com/production" };
  record.phases.commercialOutcome = { at: "2026-12-18T00:00:00Z", ref: "https://example.com/o" };
  record.commercialOutcome = {
    codePublished: "verified",
    dataRepair: "verified",
    exceptions: [],
    verificationRef: "https://example.com/v",
    prevention: { regressionRef: "https://example.com/r", ref: null },
  };
  const plan = detectOrphans({ records: [{ file: "x.json", record }], invalidRecords: [], now: NOW });
  assert.deepEqual(plan.items, []);
});

test("invalid registry files surface as critical plan items", () => {
  const plan = detectOrphans({
    records: [],
    invalidRecords: [{ file: "broken.json", reasons: ["unparsable JSON"] }],
    now: NOW,
  });
  const item = plan.items.find((i) => i.kind === "invalid-record");
  assert.ok(item);
  assert.equal(item.severity, "critical");
});

test("the plan is deterministic and idempotent for identical inputs", () => {
  const records = [
    { file: "a.json", record: validRecord({ id: "sev1-2026-12-16-1" }) },
    { file: "b.json", record: validRecord({ id: "sev1-2026-12-16-2", owner: { active: null, assignedAt: null, history: [] } }) },
  ];
  const one = detectOrphans({ records, invalidRecords: [], now: NOW });
  const two = detectOrphans({ records, invalidRecords: [], now: NOW });
  assert.deepEqual(one, two);
});

test("the plan is sorted by severity then id, and every item carries an idempotency key", () => {
  const ownerless = validRecord({ id: "sev1-2026-12-16-2", owner: { active: null, assignedAt: null, history: [] } });
  const stuck = recordWithPhase(
    "approval",
    { at: T2, ref: "https://example.com/approval" },
    { id: "sev1-2026-12-16-1" }
  );
  const plan = detectOrphans({ records: [{ file: "a.json", record: stuck }, { file: "b.json", record: ownerless }], invalidRecords: [], now: "2026-12-17T03:00:00Z" });
  const kinds = plan.items.map((i) => i.kind);
  assert.ok(kinds.indexOf("approval-stuck") < kinds.indexOf("ownerless"));
  for (const item of plan.items) {
    assert.match(item.idempotencyKey, /^(approval-stuck|ownerless):sev1-/);
  }
});

test("a stale active incident with no revision activity is flagged for review", () => {
  const record = validRecord();
  const plan = detectOrphans({
    records: [{ file: "x.json", record }],
    invalidRecords: [],
    now: "2026-12-30T00:00:00Z",
  });
  assert.ok(plan.items.find((i) => i.kind === "stale-incident"));
});

// ─────────────────────────────── CLI surface ────────────────────────────────

const SCRIPT = new URL("./incident-registry.mjs", import.meta.url).pathname;

function runCli(args, env = {}) {
  return spawnSync("node", [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
}

test("the CLI validates a good registry directory and exits 0", () => {
  const dir = writtenDir([["sev1-2026-12-16-883.json", validRecord()]]);
  try {
    const res = runCli(["validate", "--dir", dir]);
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.match(res.stdout, /sev1-2026-12-16-883\.json: ok/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the CLI fails closed on an invalid registry directory", () => {
  const bad = validRecord();
  bad.phases.declaration.at = null;
  const dir = writtenDir([["sev1-2026-12-16-883.json", bad]]);
  try {
    const res = runCli(["validate", "--dir", dir]);
    assert.equal(res.status, 1);
    assert.match(res.stdout + res.stderr, /invalid|reason/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the rescue plan CLI prints deterministic JSON without executing anything", () => {
  const record = validRecord();
  record.owner.active = null;
  const dir = writtenDir([["sev1-2026-12-16-883.json", record]]);
  try {
    const args = ["rescue-plan", "--dir", dir, "--now", NOW];
    const first = runCli(args);
    const second = runCli(args);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stdout, second.stdout);
    const plan = JSON.parse(first.stdout);
    assert.ok(Array.isArray(plan.items));
    assert.ok(plan.items.some((i) => i.kind === "ownerless"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the CLI validates a single file with --file", () => {
  const dir = writtenDir([["sev1-2026-12-16-883.json", validRecord()]]);
  try {
    const res = runCli(["validate", "--file", join(dir, "sev1-2026-12-16-883.json")]);
    assert.equal(res.status, 0, res.stderr + res.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
