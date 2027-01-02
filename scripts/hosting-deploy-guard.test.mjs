// #746 preparation — pure tests for the FUTURE hosting deploy gate. Pins the
// fail-closed decision matrix so the eventual ci.yml edit can only mirror
// reviewed behavior. No workflow is modified by this preparation.
// Run: node --test scripts/hosting-deploy-guard.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEV_PROJECT, PROD_PROJECT, evaluateHostingDeploy, resolveProbeTarget } from "./hosting-deploy-guard.mjs";

test("push to main publishes ONLY a dev preview, like today's Vercel job", () => {
  const res = evaluateHostingDeploy({ eventName: "push", refName: "main", project: DEV_PROJECT, environment: "Preview" });
  assert.deepEqual(res, { allowed: true, target: "preview", project: DEV_PROJECT, reason: "push a main → solo Preview dev (como el deploy Vercel actual)" });
});

test("push can NEVER publish production (fail-closed)", () => {
  const res = evaluateHostingDeploy({ eventName: "push", refName: "main", project: PROD_PROJECT, environment: "Production" });
  assert.equal(res.allowed, false);
  assert.match(res.reason, /Preview exige proyecto store-os-dev/);
});

test("schedules can NEVER publish anything (AC #746)", () => {
  for (const project of [DEV_PROJECT, PROD_PROJECT]) {
    const res = evaluateHostingDeploy({ eventName: "schedule", refName: "main", project, environment: "Production" });
    assert.equal(res.allowed, false);
    assert.match(res.reason, /schedules jamás publican/);
  }
});

test("the manual authorized path (dispatch + release_production + Production + f7cf8) is the only production gate", () => {
  const res = evaluateHostingDeploy({ eventName: "workflow_dispatch", refName: "main", releaseProduction: true, project: PROD_PROJECT, environment: "Production" });
  assert.deepEqual(res, { allowed: true, target: "production", project: PROD_PROJECT, reason: "vía manual autorizada existente (release_production=true en main)" });
});

test("production dispatch fails closed on wrong project or missing Production environment", () => {
  const wrongProject = evaluateHostingDeploy({ eventName: "workflow_dispatch", refName: "main", releaseProduction: true, project: DEV_PROJECT, environment: "Production" });
  assert.equal(wrongProject.allowed, false);
  assert.match(wrongProject.reason, /exige proyecto store-os-f7cf8/);

  const wrongEnv = evaluateHostingDeploy({ eventName: "workflow_dispatch", refName: "main", releaseProduction: true, project: PROD_PROJECT, environment: "Preview" });
  assert.equal(wrongEnv.allowed, false);
  assert.match(wrongEnv.reason, /environment 'Production'/);
});

test("dispatch without release_production and PR events are preview-only on store-os-dev", () => {
  for (const eventName of ["workflow_dispatch", "pull_request", "merge_group"]) {
    const res = evaluateHostingDeploy({ eventName, refName: "main", project: DEV_PROJECT, environment: "Preview" });
    assert.equal(res.allowed, true);
    assert.equal(res.target, "preview");
    assert.equal(res.project, DEV_PROJECT);
  }
  const prodAttempt = evaluateHostingDeploy({ eventName: "pull_request", refName: "pr-branch", project: PROD_PROJECT, environment: "Production" });
  assert.equal(prodAttempt.allowed, false);
});

test("non-main refs and unknown events are denied", () => {
  assert.equal(evaluateHostingDeploy({ eventName: "push", refName: "feature-x", project: DEV_PROJECT }).allowed, false);
  const unknown = evaluateHostingDeploy({ eventName: "repository_dispatch", refName: "main", project: DEV_PROJECT });
  assert.equal(unknown.allowed, false);
  assert.match(unknown.reason, /fail-closed/);
});

test("tooling-only main pushes (deploy-changed=false) publish nothing", () => {
  const res = evaluateHostingDeploy({ eventName: "push", refName: "main", deployChanged: false, project: DEV_PROJECT, environment: "Preview" });
  assert.equal(res.allowed, false);
  assert.match(res.reason, /deploy-changed=false/);
});

test("probe target must match the origin being mutated (guard ↔ deploy coherence)", () => {
  const preCut = resolveProbeTarget({ target: "preview" });
  assert.equal(preCut.ok, true);
  assert.equal(preCut.url, "https://store-os-alpha.vercel.app");

  const prodNoOrigin = resolveProbeTarget({ target: "production" });
  assert.equal(prodNoOrigin.ok, false);
  assert.match(prodNoOrigin.reason, /no se sondea contra una página desconocida/);

  const prodBadOrigin = resolveProbeTarget({ target: "production", hostingOrigin: "not a url" });
  assert.equal(prodBadOrigin.ok, false);

  const prodOk = resolveProbeTarget({ target: "production", hostingOrigin: "https://store-os-f7cf8.web.app" });
  assert.equal(prodOk.ok, true);
  assert.equal(prodOk.url, "https://store-os-f7cf8.web.app");

  const unknown = resolveProbeTarget({ target: "staging" });
  assert.equal(unknown.ok, false);
});
