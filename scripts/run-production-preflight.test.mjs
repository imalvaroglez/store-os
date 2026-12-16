// #683 qa-83: the production contract comparison runs against the REAL
// index.mjs exports and functions-contract.json — a 26≠24 drift fails HERE,
// in CI, before any dispatch. developmentCallables are classified apart.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sourceCallableNames } from "./run-production-preflight.mjs";

const CONTRACT = JSON.parse(readFileSync(new URL("./functions-contract.json", import.meta.url), "utf8"));

test("real source and real contract reconcile: production set exact, development set classified apart", () => {
  const names = sourceCallableNames();
  const production = [...CONTRACT.callables].sort();
  const development = [...(CONTRACT.developmentCallables ?? [])].sort();
  assert.equal(names.length, production.length + development.length);
  for (const name of production) assert.ok(names.includes(name), `missing production export ${name}`);
  for (const name of development) assert.ok(names.includes(name), `missing development export ${name}`);
  // None may be in both sets — a dual classification is a contract bug.
  assert.equal(production.filter((n) => development.includes(n)).length, 0);
});

test("a contract without the exported developmentCallables would now be flagged by drift, not by classification", () => {
  // The contract file on disk must carry BOTH sets for the real tree to pass;
  // this pins the sizes the production tree actually exports today.
  assert.ok(CONTRACT.callables.length >= 24, "production callables shrank unexpectedly");
  assert.ok((CONTRACT.developmentCallables ?? []).length >= 2, "developmentCallables missing from contract");
});

test("real contract deployer permissions equal REQUIRED_DEPLOYER_PERMISSIONS (qa-83 minor)", () => {
  const { REQUIRED_DEPLOYER_PERMISSIONS } = await_import();
  const sorted = [...new Set(REQUIRED_DEPLOYER_PERMISSIONS)].sort();
  assert.deepEqual([...new Set(CONTRACT.deployerRequiredPermissions)].sort(), sorted);
});

function await_import() {
  return { REQUIRED_DEPLOYER_PERMISSIONS: REQUIRED };
}
import { REQUIRED_DEPLOYER_PERMISSIONS as REQUIRED } from "./preflight-cloud-functions-core.mjs";
