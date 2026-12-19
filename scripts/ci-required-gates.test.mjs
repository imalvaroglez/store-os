import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { evaluateCiRequiredGates } from "./ci-required-gates.mjs";

const base = {
  event: "merge_group",
  sha: "a".repeat(40),
  runId: "12345",
  envSelect: "success",
  appChanged: "true",
  buildTest: "success",
  rulesAndE2e: "success",
  releaseCiVerify: "skipped",
};

test("a composed merge candidate passes only when every required suite passes", () => {
  assert.equal(evaluateCiRequiredGates(base).status, "success");
});

test("the 1.31.0 composition regression fails closed when build-test fails but rules-and-e2e passes", () => {
  const result = evaluateCiRequiredGates({ ...base, buildTest: "failure" });
  assert.equal(result.status, "failure");
  assert.match(result.errors.join("\n"), /build-test=failure/);
});

test("a missing or skipped mandatory suite cannot be interpreted as approval", () => {
  for (const resultValue of [undefined, null, "skipped", "cancelled"]) {
    const result = evaluateCiRequiredGates({ ...base, buildTest: resultValue });
    assert.equal(result.status, "failure", String(resultValue));
  }
});

test("an explicit no-product-change run is reported as not required, not approved", () => {
  const result = evaluateCiRequiredGates({
    ...base,
    event: "pull_request",
    appChanged: "false",
    buildTest: "skipped",
    rulesAndE2e: "skipped",
  });
  assert.equal(result.status, "success");
  assert.equal(result.gateState, "not-required");
});

test("only a verified Sev-1 reuse may replace skipped suites", () => {
  const sev1 = {
    ...base,
    event: "workflow_dispatch",
    releaseProduction: "true",
    sev1Reuse: "true",
    buildTest: "skipped",
    rulesAndE2e: "skipped",
    releaseCiVerify: "success",
  };
  assert.equal(evaluateCiRequiredGates(sev1).status, "success");
  assert.equal(evaluateCiRequiredGates({ ...sev1, releaseCiVerify: "skipped" }).status, "failure");
});

test("only a verified daily release CI reuse may replace skipped suites", () => {
  const release = {
    ...base,
    event: "workflow_dispatch",
    releaseProduction: "true",
    releaseReuse: "true",
    buildTest: "skipped",
    rulesAndE2e: "skipped",
    releaseCiVerify: "success",
  };
  assert.equal(evaluateCiRequiredGates(release).status, "success");
  assert.equal(evaluateCiRequiredGates({ ...release, releaseCiVerify: "skipped" }).status, "failure");
  assert.equal(evaluateCiRequiredGates({ ...release, releaseCiVerify: "failure" }).status, "failure");
});

test("#885 only a verified Sev-1 tree reuse may replace skipped suites", () => {
  const treeReuse = {
    ...base,
    event: "workflow_dispatch",
    releaseProduction: "true",
    sev1ReuseTree: "a".repeat(40),
    buildTest: "skipped",
    rulesAndE2e: "skipped",
    releaseCiVerify: "success",
  };
  assert.equal(evaluateCiRequiredGates(treeReuse).status, "success");
  assert.equal(evaluateCiRequiredGates({ ...treeReuse, releaseCiVerify: "skipped" }).status, "failure");
  assert.equal(evaluateCiRequiredGates({ ...treeReuse, releaseCiVerify: "failure" }).status, "failure");
  assert.equal(evaluateCiRequiredGates({ ...treeReuse, buildTest: "success" }).status, "failure");
  assert.match(evaluateCiRequiredGates(treeReuse).summary, new RegExp(treeReuse.sev1ReuseTree));
});

test("#885 an empty sev1_reuse_tree is not a reuse path: suites must actually run", () => {
  const emptyTree = {
    ...base,
    event: "workflow_dispatch",
    releaseProduction: "true",
    sev1ReuseTree: "",
    buildTest: "skipped",
    rulesAndE2e: "skipped",
    releaseCiVerify: "success",
  };
  assert.equal(evaluateCiRequiredGates(emptyTree).status, "failure");
  const withSuites = { ...emptyTree, buildTest: "success", rulesAndE2e: "success" };
  assert.equal(evaluateCiRequiredGates(withSuites).status, "success");
});

test("#885 tree reuse without a production release dispatch keeps the full suites required", () => {
  const noProduction = {
    ...base,
    event: "workflow_dispatch",
    releaseProduction: "false",
    sev1ReuseTree: "a".repeat(40),
    buildTest: "skipped",
    rulesAndE2e: "skipped",
    releaseCiVerify: "skipped",
  };
  assert.equal(evaluateCiRequiredGates(noProduction).status, "failure");
});

test("summary carries the candidate SHA, run id, event, and both required results", () => {
  const result = evaluateCiRequiredGates(base);
  assert.match(result.summary, new RegExp(base.sha));
  assert.match(result.summary, /12345/);
  assert.match(result.summary, /merge_group/);
  assert.match(result.summary, /build-test=success/);
  assert.match(result.summary, /rules-and-e2e=success/);
});

test("CI runs the fail-closed status on merge-group candidates and makes it a deploy dependency", async () => {
  const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.match(workflow, /^  merge_group:/m);
  assert.match(workflow, /MERGE_GROUP_BASE_SHA:.*github\.event\.merge_group\.base_sha/);
  assert.match(workflow, /BASE_SHA="\$MERGE_GROUP_BASE_SHA"/);
  assert.match(workflow, /ci-required:\n    if: always\(\)/);
  assert.match(workflow, /needs: \[env-select, build-test, rules-and-e2e, release-ci-verify\]/);
  assert.match(workflow, /CI_RELEASE_CI_VERIFY: \$\{\{ needs\.release-ci-verify\.result \}\}/);
  assert.match(workflow, /CI_RELEASE_REUSE: \$\{\{ inputs\.release_reuse_ci \}\}/);
  assert.match(workflow, /needs\.ci-required\.result == 'success'/);
});

test("#885 ci.yml declares sev1_reuse_tree and hands the accredited SHA to the verifier", async () => {
  const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.match(workflow, /      sev1_reuse_tree:\n        description: /);
  assert.match(workflow, /CI_SEV1_REUSE_TREE: \$\{\{ inputs\.sev1_reuse_tree \}\}/);
  assert.match(workflow, /--tree-of "\$SEV1_REUSE_TREE"/);
});

test("rules runner validates the manifest before executing and has no silent missing-file skip", async () => {
  const runner = await readFile(new URL("./test-rules.sh", import.meta.url), "utf8");
  assert.match(runner, /set -Eeu -o pipefail/);
  assert.match(runner, /rules-test-manifest\.mjs.*--list/);
  assert.match(runner, /RULES SUITES COMPLETE/);
  assert.match(runner, /grep -q '\^functions\[\[:space:\]\]'/);
  assert.match(runner, /one emulator process per file/);
  assert.doesNotMatch(runner, /\[ -f \S+ \] \|\| continue/);
});
