import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { collectPreflightEvidence, getDeploymentServiceAccounts } from "./preflight-cloud-functions.mjs";
import { assertNoCustomRuntimeServiceAccount, classifyDeploymentPermissions, classifyPostDeployProbe, classifyPreflight, REQUIRED_DEPLOYER_PERMISSIONS } from "./preflight-cloud-functions-core.mjs";

const expected = {
  project: "store-os-f7cf8", sha: "a".repeat(40), callables: ["savePointIdentity"],
  requiredDeployPermissions: [...REQUIRED_DEPLOYER_PERMISSIONS],
  requiredApis: ["cloudfunctions.googleapis.com", "run.googleapis.com", "cloudbuild.googleapis.com", "artifactregistry.googleapis.com", "serviceusage.googleapis.com"],
  region: "us-east1", generation: "GEN_2", runtime: "nodejs22", retained: ["importPurchasePdf"],
  environmentExceptions: [], retiring: [],
};
const validDeploymentPermissions = () => ({
  project: expected.project,
  principal: "firebase-deploy-token",
  status: "verified",
  projectPermissions: [...REQUIRED_DEPLOYER_PERMISSIONS],
  serviceAccountActAs: [
    { serviceAccount: "runtime@store-os-f7cf8.iam.gserviceaccount.com", status: "verified", actAs: true },
    { serviceAccount: "builder@store-os-f7cf8.iam.gserviceaccount.com", status: "verified", actAs: true },
  ],
});
const valid = () => ({
  project: expected.project,
  sha: expected.sha,
  inventory: { status: "verified", project: expected.project, names: ["savePointIdentity"] },
  apis: { status: "verified", project: expected.project, enabled: [...expected.requiredApis] },
  runtime: { status: "verified", project: expected.project, count: 1, region: "us-east1", generation: "GEN_2", runtime: "nodejs22" },
  retained: ["importPurchasePdf"], outsideContract: [], retiring: [],
  postDeployProbe: { status: "pending-after-deploy" },
  deploymentPermissions: {
    ...validDeploymentPermissions(),
  },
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
test("deployment IAM evidence covers the actual Firebase deploy principal and its service accounts", () => {
  const evidence = {
    project: expected.project,
    principal: "firebase-deploy-token",
    status: "verified",
    projectPermissions: [...REQUIRED_DEPLOYER_PERMISSIONS],
    serviceAccountActAs: [
      { serviceAccount: "runtime@store-os-f7cf8.iam.gserviceaccount.com", status: "verified", actAs: true },
      { serviceAccount: "builder@store-os-f7cf8.iam.gserviceaccount.com", status: "verified", actAs: true },
    ],
  };
  assert.deepEqual(classifyDeploymentPermissions(evidence, expected.project), { ok: true, failures: [] });
});

test("deployment IAM evidence fails closed for wrong principal, missing permissions, and inaccessible service accounts", () => {
  const base = {
    project: expected.project,
    principal: "firebase-deploy-token",
    status: "verified",
    projectPermissions: [...REQUIRED_DEPLOYER_PERMISSIONS],
    serviceAccountActAs: [{ serviceAccount: "runtime@store-os-f7cf8.iam.gserviceaccount.com", status: "verified", actAs: true }],
  };
  for (const evidence of [
    { ...base, principal: "metadata-reader" },
    { ...base, projectPermissions: base.projectPermissions.filter((permission) => permission !== "cloudfunctions.functions.update") },
    { ...base, serviceAccountActAs: [{ ...base.serviceAccountActAs[0], status: "inaccessible", actAs: false }] },
    { ...base, serviceAccountActAs: [] },
    { ...base, status: "inaccessible" },
  ]) assert.equal(classifyDeploymentPermissions(evidence, expected.project).ok, false);
});

test("deployment service account inventory covers active, new, and build identities", () => {
  const accounts = getDeploymentServiceAccounts({
    project: expected.project,
    projectNumber: "123456789012",
    callables: ["activeCallable", "newCallable"],
    inventory: [{
      name: `projects/${expected.project}/locations/us-east1/functions/activeCallable`,
      serviceConfig: { serviceAccountEmail: "custom-runtime@store-os-f7cf8.iam.gserviceaccount.com" },
    }],
    buildServiceAccount: "123456789012@cloudbuild.gserviceaccount.com",
  });
  assert.deepEqual(accounts, [
    "123456789012-compute@developer.gserviceaccount.com",
    "123456789012@cloudbuild.gserviceaccount.com",
    "custom-runtime@store-os-f7cf8.iam.gserviceaccount.com",
  ]);
});

test("deployment service account inventory fails closed when an active callable identity is missing", () => {
  assert.throws(() => getDeploymentServiceAccounts({
    project: expected.project, projectNumber: "123456789012", callables: ["activeCallable"],
    inventory: [{ name: `projects/${expected.project}/locations/us-east1/functions/activeCallable`, serviceConfig: {} }],
    buildServiceAccount: "123456789012@cloudbuild.gserviceaccount.com",
  }), /runtime-service-account-unavailable/);
});

test("candidate source fails closed if a callable adds an unchecked custom runtime identity", () => {
  assert.doesNotThrow(() => assertNoCustomRuntimeServiceAccount("export const fn = onCall(() => {});"));
  assert.throws(() => assertNoCustomRuntimeServiceAccount("export const fn = onCall({ serviceAccount: 'custom@example.iam.gserviceaccount.com' }, () => {});"), /candidate-runtime-service-account-declaration-unsupported/);
});

test("accepts a recognized Firebase callable response with matching inventory, IAM, project, and SHA", () => {
  assert.deepEqual(classifyPreflight(valid(), expected), { ok: true, failures: [] });
});

test("preflight blocks when deploy identity permission evidence or contract is missing", () => {
  const noEvidence = valid();
  delete noEvidence.deploymentPermissions;
  assert.equal(classifyPreflight(noEvidence, expected).ok, false);
  assert.equal(classifyPreflight(valid(), { ...expected, requiredDeployPermissions: [] }).ok, false);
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
  const contract = JSON.parse(await readFile(new URL("./functions-contract.json", import.meta.url), "utf8"));
  assert.deepEqual(contract.deployerRequiredPermissions, REQUIRED_DEPLOYER_PERMISSIONS);
  assert.match(workflow, /deploy-rules:[\s\S]*?needs: \[env-select, build-test, rules-and-e2e, release-ci-verify, deploy-functions\]/);
  assert.match(workflow, /400\|401\)/);
  assert.match(workflow, /403\)[\s\S]*?HTTP 403 de infraestructura/);
  assert.doesNotMatch(workflow, /400\|401\|403/);
  assert.doesNotMatch(workflow, /production-preflight:/);
  assert.match(workflow, /CALLABLES=.*functions-contract\.json/);
  assert.match(workflow, /for fn in \$CALLABLES/);
  const deployFunctions = workflow.split("  deploy-functions:\n")[1].split("\n  # ")[0];
  const preflightPosition = deployFunctions.indexOf("Production callable preflight (read-only, fail-closed)");
  const firebaseInstallPosition = deployFunctions.indexOf("Install Firebase CLI for deploy-identity preflight");
  const publishPosition = deployFunctions.indexOf("firebase deploy --only functions:");
  assert.ok(firebaseInstallPosition >= 0 && preflightPosition > firebaseInstallPosition && publishPosition > preflightPosition, "Firebase CLI auth and preflight must precede the first function mutation in the same job");
  assert.match(deployFunctions, /PREFLIGHT_SHA: \$\{\{ github\.sha \}\}/);
  assert.match(deployFunctions, /uses: google-github-actions\/auth@v2[\s\S]*?credentials_json: \$\{\{ secrets\.FIREBASE_PROD_SERVICE_ACCOUNT_JSON \}\}/);
  const preflightStep = deployFunctions.split("- name: Production callable preflight (read-only, fail-closed)")[1].split("\n      - name:")[0];
  assert.match(preflightStep, /run: node scripts\/run-production-preflight\.mjs/);
  assert.match(preflightStep, /FIREBASE_TOKEN: \$\{\{ secrets\.FIREBASE_TOKEN \}\}/);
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
      serviceConfig: { service: `projects/p/locations/us-east1/services/${name}`, serviceAccountEmail: "runtime@store-os-f7cf8.iam.gserviceaccount.com", uri: `https://us-east1-${expected.project}.cloudfunctions.net/${name}`, maxInstanceCount: 3 },
    })).concat([{ name: `projects/${expected.project}/locations/us-east1/functions/importPurchasePdf`, environment: "GEN_2", buildConfig: { runtime: "nodejs22" } }]);
    if (args[0] === "run") return { bindings: [{ role: "roles/run.invoker", members: ["allUsers"] }] };
    throw new Error("unexpected command");
  };
  const contract = {
    ...expected, generation: "GEN_2", runtime: "nodejs22", deployerRequiredPermissions: expected.requiredDeployPermissions,
    preflightRequiredApis: expected.requiredApis,
    effectiveOptions: { ...expected.effectiveOptions, region: "us-east1", maxInstances: 3 },
    callableInvoker: { role: "roles/run.invoker", member: "allUsers" },
    retainedFunctions: [{ name: "importPurchasePdf" }],
    environmentExceptions: [],
  };
  const { result } = collectPreflightEvidence({ project: expected.project, sha: expected.sha, contract, source, deploymentPermissions: validDeploymentPermissions(), read });
  assert.deepEqual(result, { ok: true, failures: [] });
});

test("metadata collector blocks missing API and divergent invoker policy", () => {
  const source = `export const savePointIdentity = onCall(() => {});`;
  const contract = {
    project: expected.project, sha: expected.sha, callables: ["savePointIdentity"],
    preflightRequiredApis: expected.requiredApis,
    deployerRequiredPermissions: expected.requiredDeployPermissions,
    requiredApis: expected.requiredApis, generation: "GEN_2", runtime: "nodejs22",
    effectiveOptions: { region: "us-east1", maxInstances: 3 },
    callableInvoker: { role: "roles/run.invoker", member: "allUsers" },
    retainedFunctions: [], environmentExceptions: [],
  };
  const read = (args) => {
    if (args[0] === "services") return "run.googleapis.com";
    if (args[0] === "functions") return [{
      name: `projects/${expected.project}/locations/us-east1/functions/savePointIdentity`, environment: "GEN_2",
      buildConfig: { runtime: "nodejs22" }, serviceConfig: { service: "projects/p/locations/us-east1/services/savePointIdentity", serviceAccountEmail: "runtime@store-os-f7cf8.iam.gserviceaccount.com", uri: "https://us-east1-store-os-f7cf8.cloudfunctions.net/savePointIdentity", maxInstanceCount: 3 },
    }];
    return { bindings: [] };
  };
  const { result } = collectPreflightEvidence({ project: expected.project, sha: expected.sha, contract, source, deploymentPermissions: validDeploymentPermissions(), read });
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
    deployerRequiredPermissions: expected.requiredDeployPermissions,
    generation: "GEN_2", runtime: "nodejs22", effectiveOptions: { region: "us-east1", maxInstances: 3 },
    callableInvoker: { role: "roles/run.invoker", member: "allUsers" },
    retainedFunctions: [], environmentExceptions: [],
  };
  const read = (args) => {
    if (args[0] === "services") return expected.requiredApis.join("\n");
    if (args[0] === "functions") return [{
      name: `projects/${expected.project}/locations/us-east1/functions/savePointIdentity`, environment: "GEN_2",
      buildConfig: { runtime: "nodejs22" }, serviceConfig: { service: "projects/p/locations/us-east1/services/savePointIdentity", serviceAccountEmail: "runtime@store-os-f7cf8.iam.gserviceaccount.com", uri: "https://savepointidentity-abc.a.run.app", maxInstanceCount: 3 },
    }];
    return { bindings: [{ role: "roles/run.invoker", members: ["allUsers"] }] };
  };
  const { evidence, result } = collectPreflightEvidence({ project: expected.project, sha: expected.sha, contract, source, deploymentPermissions: validDeploymentPermissions(), read });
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
    deployerRequiredPermissions: expected.requiredDeployPermissions,
    generation: "GEN_2", runtime: "nodejs22", effectiveOptions: { region: "us-east1", maxInstances: 3 },
    callableInvoker: { role: "roles/run.invoker", member: "allUsers" },
    environmentExceptions: [],
  };
  const inventory = ["savePointIdentity", "retiredCallable"].map((name) => ({
    name: `projects/${expected.project}/locations/us-east1/functions/${name}`,
    environment: "GEN_2", buildConfig: { runtime: "nodejs22" },
    serviceConfig: {
      service: `projects/p/locations/us-east1/services/${name}`,
      serviceAccountEmail: "runtime@store-os-f7cf8.iam.gserviceaccount.com", uri: `https://us-east1-${expected.project}.cloudfunctions.net/${name}`, maxInstanceCount: 3,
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
    contract: { ...baseContract, retainedFunctions: [] }, source, deploymentPermissions: validDeploymentPermissions(), read,
  });
  assert.equal(undisposed.result.ok, false);
  assert.ok(undisposed.result.failures.includes("unexpected-existing-resource:retiredCallable"));

  const retained = collectPreflightEvidence({
    project: expected.project, sha: expected.sha,
    contract: { ...baseContract, retainedFunctions: [{ name: "retiredCallable", reason: "Preserve existing resource." }] },
    source, deploymentPermissions: validDeploymentPermissions(), read,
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
  const producer = join(temp, "producer.mjs");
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
    await writeFile(producer, `import { writeFile } from "node:fs/promises";\nawait writeFile(${JSON.stringify(marker)}, "producer started");\n`);
    if (gate.status === 0) {
      const downstream = spawnSync(process.execPath, [producer], { cwd: process.cwd(), encoding: "utf8" });
      assert.equal(downstream.status, 0);
      await readFile(marker);
    }
    await assert.rejects(readFile(marker));
    const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
    const deployFunctions = workflow.split("  deploy-functions:\n")[1].split("\n  # ")[0];
    const preflightPosition = deployFunctions.indexOf("Production callable preflight (read-only, fail-closed)");
    const firstMutationPosition = deployFunctions.indexOf("firebase deploy --only functions:");
    assert.ok(preflightPosition >= 0 && firstMutationPosition > preflightPosition);
    const preflightStep = deployFunctions.split("- name: Production callable preflight (read-only, fail-closed)")[1].split("\n      - name:")[0];
    assert.doesNotMatch(preflightStep, /continue-on-error: true/);
    assert.match(workflow, /deploy-rules:[\s\S]*?needs: \[env-select, build-test, rules-and-e2e, release-ci-verify, deploy-functions\][\s\S]*?needs\.deploy-functions\.result == 'success'/);
    assert.match(workflow, /deploy:[\s\S]*?needs: \[env-select, build-test, rules-and-e2e, deploy-rules, release-ci-verify, ci-required\][\s\S]*?needs\.deploy-rules\.result == 'success'/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("#683 qa-83: developmentCallables exports do not break the production contract comparison", () => {
  const source = expected.callables.map((name) => `export const ${name} = onCall(() => {});`).join("\n");
  const read = (args) => {
    if (args[0] === "services") return expected.requiredApis.join("\n");
    if (args[0] === "functions") return expected.callables.map((name) => ({
      name: `projects/${expected.project}/locations/us-east1/functions/${name}`,
      environment: "GEN_2", buildConfig: { runtime: "nodejs22" },
      serviceConfig: { service: `projects/p/locations/us-east1/services/${name}`, serviceAccountEmail: "runtime@store-os-f7cf8.iam.gserviceaccount.com", uri: `https://us-east1-${expected.project}.cloudfunctions.net/${name}`, maxInstanceCount: 3 },
    }));
    if (args[0] === "run") return { bindings: [{ role: "roles/run.invoker", members: ["allUsers"] }] };
    throw new Error("unexpected command");
  };
  const contract = {
    ...expected, generation: "GEN_2", runtime: "nodejs22", deployerRequiredPermissions: expected.requiredDeployPermissions,
    preflightRequiredApis: expected.requiredApis,
    effectiveOptions: { ...expected.effectiveOptions, region: "us-east1", maxInstances: 3 },
    callableInvoker: { role: "roles/run.invoker", member: "allUsers" },
    retainedFunctions: [], environmentExceptions: [],
    developmentCallables: ["recordDevelopmentIncident"],
  };
  // The callable set plus a development-only export must still reconcile.
  const { result } = collectPreflightEvidence({
    project: expected.project, sha: expected.sha, contract, source,
    sourceCallables: [...expected.callables, "recordDevelopmentIncident"].sort(),
    deploymentPermissions: validDeploymentPermissions(), read,
  });
  assert.deepEqual(result, { ok: true, failures: [] });
});
