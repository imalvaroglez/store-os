import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { collectPreflightEvidence } from "./preflight-cloud-functions.mjs";
import { classifyPostDeployProbe, classifyPreflight } from "./preflight-cloud-functions-core.mjs";

const expected = {
  project: "store-os-f7cf8", sha: "a".repeat(40), callables: ["savePointIdentity"],
  requiredApis: ["cloudfunctions.googleapis.com", "run.googleapis.com", "cloudbuild.googleapis.com", "artifactregistry.googleapis.com", "serviceusage.googleapis.com"],
  region: "us-east1", generation: "GEN_2", runtime: "nodejs22", retained: ["importPurchasePdf"],
  environmentExceptions: [], retiring: [],
};
const valid = () => ({
  project: expected.project,
  sha: expected.sha,
  inventory: { status: "verified", project: expected.project, names: ["savePointIdentity"] },
  apis: { status: "verified", project: expected.project, enabled: [...expected.requiredApis] },
  runtime: { status: "verified", project: expected.project, count: 1, region: "us-east1", generation: "GEN_2", runtime: "nodejs22" },
  retained: ["importPurchasePdf"], outsideContract: [], retiring: [],
  postDeployProbe: { status: "pending-after-deploy" },
  iam: {
    savePointIdentity: { status: "verified", project: expected.project, callable: "savePointIdentity", invoker: "verified" },
  },
  callables: {
    savePointIdentity: {
      resourceProject: expected.project,
      serviceName: "savePointIdentity",
      url: "https://savepointidentity-abc-ue.a.run.app/savePointIdentity",
      httpStatus: 401,
      contentType: "application/json",
      body: { error: { status: "UNAUTHENTICATED", message: "Authentication required" } },
    },
  },
});

test("accepts a recognized Firebase callable response with matching inventory, IAM, project, and SHA", () => {
  assert.deepEqual(classifyPreflight(valid(), expected), { ok: true, failures: [] });
});

test("postdeploy callable probe rejects 403 and accepts only recognized Firebase errors", () => {
  assert.deepEqual(classifyPostDeployProbe({ httpStatus: 403, contentType: "text/html", body: "denied" }), { ok: false, reason: "http-403-infrastructure" });
  assert.deepEqual(classifyPostDeployProbe({ httpStatus: 401, contentType: "application/json; charset=utf-8", body: { error: { status: "UNAUTHENTICATED" } } }), { ok: true, reason: "firebase-callable-response" });
  assert.equal(classifyPostDeployProbe({ httpStatus: 200, contentType: "application/json", body: {} }).ok, false);
});

test("rejects a missing URL, inaccessible API, and insufficient IAM evidence", () => {
  for (const mutate of [
    (e) => { e.callables.savePointIdentity.url = ""; },
    (e) => { e.inventory.status = "inaccessible"; },
    (e) => { e.iam.savePointIdentity.invoker = "inaccessible"; },
  ]) {
    const evidence = valid();
    mutate(evidence);
    assert.equal(classifyPreflight(evidence, expected).ok, false);
  }
});

test("rejects wrong project, SHA, missing inventory entries, and unrecognized callable bodies", () => {
  for (const mutate of [
    (e) => { e.project = "store-os-dev"; },
    (e) => { e.sha = "b".repeat(40); },
    (e) => { e.inventory.names = []; },
  ]) {
    const evidence = valid();
    mutate(evidence);
    assert.equal(classifyPreflight(evidence, expected).ok, false);
  }
});

test("fails closed for absent, malformed, or stale context", () => {
  assert.equal(classifyPreflight(null, expected).ok, false);
  assert.equal(classifyPreflight(valid(), { ...expected, sha: "bad" }).ok, false);
  const noContext = valid(); delete noContext.project;
  assert.equal(classifyPreflight(noContext, expected).ok, false);
});

test("rejects missing APIs, incompatible runtime, and missing retained-function evidence", () => {
  for (const mutate of [
    (e) => { e.apis.enabled = []; },
    (e) => { e.runtime.runtime = "nodejs20"; },
    (e) => { e.runtime.count = 0; },
    (e) => { e.retained = ["unknownRetained"]; },
    (e) => { e.outsideContract = ["unexpectedFunction"]; },
    (e) => { e.postDeployProbe.status = "verified-before-deploy"; },
  ]) {
    const evidence = valid();
    mutate(evidence);
    assert.equal(classifyPreflight(evidence, expected).ok, false);
  }
});

test("postdeploy workflow probe rejects infrastructure 403 before deploying rules", async () => {
  const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.match(workflow, /deploy-rules:[\s\S]*?needs: \[env-select, build-test, rules-and-e2e, release-ci-verify, deploy-functions\]/);
  assert.match(workflow, /400\|401\)/);
  assert.match(workflow, /403\)[\s\S]*?HTTP 403 de infraestructura/);
  assert.doesNotMatch(workflow, /400\|401\|403/);
  assert.doesNotMatch(workflow, /production-preflight:/);
  assert.match(workflow, /CALLABLES=.*functions-contract\.json/);
  assert.match(workflow, /for fn in \$CALLABLES/);
  const deployFunctions = workflow.split("  deploy-functions:\n")[1].split("\n  # ")[0];
  const preflightPosition = deployFunctions.indexOf("Production callable preflight (read-only, fail-closed)");
  const publishPosition = deployFunctions.indexOf("firebase deploy --only functions:");
  assert.ok(preflightPosition >= 0 && publishPosition > preflightPosition, "production preflight must precede the first function mutation in the same job");
  assert.match(deployFunctions, /PREFLIGHT_SHA: \$\{\{ github\.sha \}\}/);
  assert.match(deployFunctions, /uses: google-github-actions\/auth@v2[\s\S]*?credentials_json: \$\{\{ secrets\.FIREBASE_PROD_SERVICE_ACCOUNT_JSON \}\}/);
  const preflightStep = deployFunctions.split("- name: Production callable preflight (read-only, fail-closed)")[1].split("\n      - name:")[0];
  assert.match(preflightStep, /run: node scripts\/run-production-preflight\.mjs/);
  assert.doesNotMatch(preflightStep, /continue-on-error: true/);
  assert.match(workflow, /deploy-rules:[\s\S]*?needs: \[env-select, build-test, rules-and-e2e, release-ci-verify, deploy-functions\]/);
  assert.match(workflow, /deploy:[\s\S]*?needs: \[env-select, build-test, rules-and-e2e, deploy-rules, release-ci-verify, ci-required\]/);
});

test("metadata collector accepts complete synthetic read-only evidence", () => {
  const source = expected.callables.map((name) => `export const ${name} = onCall(() => {});`).join("\n");
  const read = (args) => {
    if (args[0] === "services") return expected.requiredApis.join("\n");
    if (args[0] === "functions") return expected.callables.map((name) => ({
      name: `projects/${expected.project}/locations/us-east1/functions/${name}`,
      environment: "GEN_2",
      buildConfig: { runtime: "nodejs22" },
      serviceConfig: { service: `projects/p/locations/us-east1/services/${name}`, uri: `https://us-east1-${expected.project}.cloudfunctions.net/${name}`, maxInstanceCount: 3 },
    })).concat([{ name: `projects/${expected.project}/locations/us-east1/functions/importPurchasePdf`, environment: "GEN_2", buildConfig: { runtime: "nodejs22" } }]);
    if (args[0] === "run") return { bindings: [{ role: "roles/run.invoker", members: ["allUsers"] }] };
    throw new Error("unexpected command");
  };
  const contract = {
    ...expected, generation: "GEN_2", runtime: "nodejs22",
    preflightRequiredApis: expected.requiredApis,
    effectiveOptions: { ...expected.effectiveOptions, region: "us-east1", maxInstances: 3 },
    callableInvoker: { role: "roles/run.invoker", member: "allUsers" },
    retainedFunctions: [{ name: "importPurchasePdf" }],
    environmentExceptions: [],
  };
  const { result } = collectPreflightEvidence({ project: expected.project, sha: expected.sha, contract, source, read });
  assert.deepEqual(result, { ok: true, failures: [] });
});

test("metadata collector blocks missing API and divergent invoker policy", () => {
  const source = `export const savePointIdentity = onCall(() => {});`;
  const contract = {
    project: expected.project, sha: expected.sha, callables: ["savePointIdentity"],
    preflightRequiredApis: expected.requiredApis,
    requiredApis: expected.requiredApis, generation: "GEN_2", runtime: "nodejs22",
    effectiveOptions: { region: "us-east1", maxInstances: 3 },
    callableInvoker: { role: "roles/run.invoker", member: "allUsers" },
    retainedFunctions: [], environmentExceptions: [],
  };
  const read = (args) => {
    if (args[0] === "services") return "run.googleapis.com";
    if (args[0] === "functions") return [{
      name: `projects/${expected.project}/locations/us-east1/functions/savePointIdentity`, environment: "GEN_2",
      buildConfig: { runtime: "nodejs22" }, serviceConfig: { service: "projects/p/locations/us-east1/services/savePointIdentity", uri: "https://us-east1-store-os-f7cf8.cloudfunctions.net/savePointIdentity", maxInstanceCount: 3 },
    }];
    return { bindings: [] };
  };
  const { result } = collectPreflightEvidence({ project: expected.project, sha: expected.sha, contract, source, read });
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((failure) => failure.includes("api-not-enabled")));
  assert.ok(result.failures.some((failure) => failure.includes("invoker-policy-incompatible")));
});

test("metadata collector distinguishes new candidate callables from deployed callables", () => {
  const source = ["savePointIdentity", "newCallable"].map((name) => `export const ${name} = onCall(() => {});`).join("\n");
  const contract = {
    project: expected.project, sha: expected.sha, callables: ["savePointIdentity", "newCallable"],
    inventoryCallables: ["savePointIdentity"], requiredApis: expected.requiredApis,
    preflightRequiredApis: expected.requiredApis,
    generation: "GEN_2", runtime: "nodejs22", effectiveOptions: { region: "us-east1", maxInstances: 3 },
    callableInvoker: { role: "roles/run.invoker", member: "allUsers" },
    retainedFunctions: [], environmentExceptions: [],
  };
  const read = (args) => {
    if (args[0] === "services") return expected.requiredApis.join("\n");
    if (args[0] === "functions") return [{
      name: `projects/${expected.project}/locations/us-east1/functions/savePointIdentity`, environment: "GEN_2",
      buildConfig: { runtime: "nodejs22" }, serviceConfig: { service: "projects/p/locations/us-east1/services/savePointIdentity", uri: "https://savepointidentity-abc.a.run.app", maxInstanceCount: 3 },
    }];
    return { bindings: [{ role: "roles/run.invoker", members: ["allUsers"] }] };
  };
  const { evidence, result } = collectPreflightEvidence({ project: expected.project, sha: expected.sha, contract, source, read });
  assert.equal(result.ok, true);
  assert.deepEqual(evidence.newCallables, ["newCallable"]);
  assert.deepEqual(evidence.activeCallables, ["savePointIdentity"]);
  assert.equal(evidence.callables.newCallable.probe, "required-after-deploy");
});

test("removed callable resources require an explicit retained disposition", () => {
  const source = `export const savePointIdentity = onCall(() => {});`;
  const baseContract = {
    project: expected.project, sha: expected.sha, callables: ["savePointIdentity"],
    inventoryCallables: ["savePointIdentity"], requiredApis: expected.requiredApis,
    preflightRequiredApis: expected.requiredApis,
    generation: "GEN_2", runtime: "nodejs22", effectiveOptions: { region: "us-east1", maxInstances: 3 },
    callableInvoker: { role: "roles/run.invoker", member: "allUsers" },
    environmentExceptions: [],
  };
  const inventory = ["savePointIdentity", "retiredCallable"].map((name) => ({
    name: `projects/${expected.project}/locations/us-east1/functions/${name}`,
    environment: "GEN_2", buildConfig: { runtime: "nodejs22" },
    serviceConfig: {
      service: `projects/p/locations/us-east1/services/${name}`,
      uri: `https://us-east1-${expected.project}.cloudfunctions.net/${name}`, maxInstanceCount: 3,
    },
  }));
  const read = (args) => {
    if (args[0] === "services") return expected.requiredApis.join("\n");
    if (args[0] === "functions") return inventory;
    if (args[0] === "run") return { bindings: [{ role: "roles/run.invoker", members: ["allUsers"] }] };
    throw new Error("unexpected command");
  };

  const undisposed = collectPreflightEvidence({
    project: expected.project, sha: expected.sha,
    contract: { ...baseContract, retainedFunctions: [] }, source, read,
  });
  assert.equal(undisposed.result.ok, false);
  assert.ok(undisposed.result.failures.includes("unexpected-existing-resource:retiredCallable"));

  const retained = collectPreflightEvidence({
    project: expected.project, sha: expected.sha,
    contract: { ...baseContract, retainedFunctions: [{ name: "retiredCallable", reason: "Preserve existing resource." }] },
    source, read,
  });
  assert.equal(retained.result.ok, true);
  assert.deepEqual(retained.evidence.retained, ["retiredCallable"]);
});

test("a failing preflight exits before the mutator in a local gate simulation", async () => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const temp = await mkdtemp(join(tmpdir(), "store-os-preflight-gate-"));
  const marker = join(temp, "mutator-started");
  try {
    const gate = spawnSync(process.execPath, ["scripts/run-production-preflight.mjs"], {
      cwd: process.cwd(), encoding: "utf8", env: {
        ...process.env,
        PREFLIGHT_PROJECT: expected.project,
        PREFLIGHT_SHA: "b".repeat(40),
        GITHUB_STEP_SUMMARY: join(temp, "summary.md"),
      },
    });
    assert.notEqual(gate.status, 0, "invalid candidate SHA must fail preflight");
    if (gate.status === 0) await writeFile(marker, "mutation started");
    await assert.rejects(readFile(marker));
    const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
    const deployFunctions = workflow.split("  deploy-functions:\n")[1].split("\n  # ")[0];
    const preflightPosition = deployFunctions.indexOf("Production callable preflight (read-only, fail-closed)");
    const firstMutationPosition = deployFunctions.indexOf("firebase deploy --only functions:");
    assert.ok(preflightPosition >= 0 && firstMutationPosition > preflightPosition);
    const preflightStep = deployFunctions.split("- name: Production callable preflight (read-only, fail-closed)")[1].split("\n      - name:")[0];
    assert.doesNotMatch(preflightStep, /continue-on-error: true/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
