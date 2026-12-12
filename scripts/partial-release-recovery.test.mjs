import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { classifyRecovery } from "./partial-release-recovery.mjs";

const scenarios = JSON.parse(await readFile(new URL("./fixtures/partial-release-recovery.json", import.meta.url), "utf8"));

for (const scenario of scenarios) {
  test(`${scenario.id}: ${scenario.title}`, () => {
    const result = classifyRecovery(scenario.evidence);
    assert.equal(result.path, scenario.expectedPath);
    assert.equal(result.mutationAllowed, false);
    assert.ok(result.reasons.length > 0);
  });
}

test("does not select a rollback from reversibility alone when compatibility evidence is unknown", () => {
  const scenario = structuredClone(scenarios.find(({ id }) => id === "rollback-eligible"));
  scenario.evidence.compatibility.status = "unknown";
  assert.equal(classifyRecovery(scenario.evidence).path, "hold-compatibility-unknown");
});

test("holds when component evidence is missing", () => {
  const scenario = structuredClone(scenarios.find(({ id }) => id === "after-functions"));
  delete scenario.evidence.components.functions;
  assert.equal(classifyRecovery(scenario.evidence).path, "hold-inventory-incomplete");
});

test("a prior partial attempt cannot authorize a retry without fresh inventory and effect reconciliation", () => {
  const scenario = structuredClone(scenarios.find(({ id }) => id === "after-functions"));
  scenario.evidence.priorAttempt = { evidenceRef: "synthetic-prior-run" };
  assert.equal(classifyRecovery(scenario.evidence).path, "hold-retry-evidence-incomplete");

  scenario.evidence.retryEvidence = {
    freshInventory: true,
    inventoryRef: "synthetic-fresh-inventory",
    priorAttemptRef: "synthetic-prior-run",
    priorActionsRecorded: true,
    effectsObserved: true,
    compatibilityStatus: "compatible",
    idempotencyStatus: "safe",
  };
  assert.equal(classifyRecovery(scenario.evidence).path, "forward-fix-pending-po-approval");

  scenario.evidence.retryEvidence.idempotencyStatus = "unsafe";
  const unsafe = classifyRecovery(scenario.evidence);
  assert.equal(unsafe.path, "hold-unsafe-retry");
  assert.equal(unsafe.mutationAllowed, false);
});

test("Sev-1 verification failure routes through partial recovery before any rollback", async () => {
  const runbook = await readFile(new URL("../docs/runbook-sev1-hotfix.md", import.meta.url), "utf8");
  const verificationStep = runbook.split("\n").find((line) => line.startsWith("5. Comprueba la versión"));

  assert.ok(verificationStep, "the post-release verification step must remain explicit");
  assert.match(verificationStep, /partial-release-recovery\.md/);
  assert.match(verificationStep, /HOLD/);
  assert.match(verificationStep, /autorización.*PO/i);
  assert.match(verificationStep, /CI/);
  assert.doesNotMatch(verificationStep, /vuelve al despliegue previo/i);
});
