const COMMIT_SHA = /^[0-9a-f]{40}$/i;
export const REQUIRED_DEPLOYER_PERMISSIONS = [
  "cloudbuild.builds.get",
  "cloudbuild.builds.list",
  "cloudbuild.operations.get",
  "cloudbuild.operations.list",
  "cloudbuild.locations.get",
  "cloudbuild.locations.list",
  "cloudfunctions.functions.create",
  "cloudfunctions.functions.get",
  "cloudfunctions.functions.list",
  "cloudfunctions.functions.update",
  "cloudfunctions.operations.get",
  "cloudfunctions.operations.list",
  "run.services.create",
  "run.services.update",
  "run.services.get",
  "run.services.setIamPolicy",
  "eventarc.triggers.create",
  "serviceusage.services.use",
];

export function assertNoCustomRuntimeServiceAccount(source) {
  if (/\bserviceAccount\s*:/.test(source || "")) throw new Error("candidate-runtime-service-account-declaration-unsupported");
}

/** Validate testIamPermissions results without exposing the deploy principal. */
export function classifyDeploymentPermissions(evidence, expectedProject, requiredPermissions = REQUIRED_DEPLOYER_PERMISSIONS) {
  if (!evidence || evidence.project !== expectedProject || evidence.principal !== "firebase-deploy-token"
    || evidence.status !== "verified" || !Array.isArray(evidence.projectPermissions)
    || !Array.isArray(evidence.serviceAccountActAs) || !Array.isArray(requiredPermissions) || requiredPermissions.length === 0) {
    return { ok: false, failures: ["deployment-permissions-incomplete-or-inaccessible"] };
  }
  const failures = [];
  for (const permission of requiredPermissions) {
    if (!evidence.projectPermissions.includes(permission)) failures.push(`deployer-permission-missing:${permission}`);
  }
  const accounts = evidence.serviceAccountActAs;
  if (accounts.length === 0) failures.push("deployer-service-account-actas-evidence-missing");
  for (const entry of accounts) {
    if (typeof entry?.serviceAccount !== "string" || !entry.serviceAccount
      || entry.status !== "verified" || entry.actAs !== true) {
      failures.push("deployer-service-account-actas-missing-or-unverified");
    }
  }
  return { ok: failures.length === 0, failures };
}

/** Classify a supplied read-only preflight envelope. This function performs no I/O. */
export function classifyPreflight(evidence, expected) {
  const failures = [];
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) {
    return { ok: false, failures: ["missing-or-invalid-evidence"] };
  }
  if (!expected || !COMMIT_SHA.test(expected.sha ?? "")) failures.push("expected-sha-invalid");
  if (typeof expected?.project !== "string" || !expected.project.trim()) failures.push("expected-project-missing");
  if (!Array.isArray(expected?.callables) || expected.callables.length === 0) failures.push("expected-callable-inventory-missing");
  if (!COMMIT_SHA.test(evidence.sha ?? "") || evidence.sha !== expected?.sha) failures.push("candidate-sha-mismatch");
  if (typeof evidence.project !== "string" || evidence.project !== expected?.project) failures.push("project-mismatch");

  const inventory = evidence.inventory;
  if (inventory?.status !== "verified" || inventory.project !== expected?.project || !Array.isArray(inventory.names)) {
    failures.push("inventory-incomplete-or-inaccessible");
  } else {
    const observed = [...new Set(inventory.names)].sort();
    const required = [...new Set(expected.inventoryCallables || expected.callables || [])].sort();
    if (observed.length !== required.length || observed.some((name, index) => name !== required[index])) {
      failures.push("callable-inventory-mismatch");
    }
  }

  if (evidence.apis?.status !== "verified" || evidence.apis.project !== expected?.project
    || !Array.isArray(evidence.apis.enabled) || !Array.isArray(expected?.requiredApis)) {
    failures.push("api-inventory-incomplete-or-inaccessible");
  } else {
    const enabled = new Set(evidence.apis.enabled);
    for (const api of expected.requiredApis) if (!enabled.has(api)) failures.push(`api-not-enabled:${api}`);
  }

  if (!evidence.runtime || evidence.runtime.status !== "verified" || evidence.runtime.count === 0
    || evidence.runtime.project !== expected?.project
    || evidence.runtime.region !== expected?.region
    || evidence.runtime.generation !== expected?.generation
    || evidence.runtime.runtime !== expected?.runtime) {
    failures.push("runtime-region-or-generation-incompatible");
  }

  if (!Array.isArray(evidence.retained) || !Array.isArray(expected?.retained)) {
    failures.push("retained-resource-inventory-incomplete");
  } else if (evidence.retained.some((name) => !(expected.retained || []).includes(name))) {
    failures.push("retained-resource-inventory-unknown");
  }

  for (const name of expected?.callables || []) {
    const callable = evidence.callables?.[name];
    if (callable?.probe === "required-after-deploy" && callable.resourceProject === expected?.project && callable.serviceName === name) continue;
    if (!callable || callable.resourceProject !== expected?.project || callable.serviceName !== name
      || typeof callable.url !== "string" || !callable.url.startsWith("https://")) {
      failures.push(`${name}:url-absent-or-wrong-project`);
      continue;
    }
    const iam = evidence.iam?.[name];
    if (iam?.status !== "verified" || iam.project !== expected?.project || iam.callable !== name || iam.invoker !== "verified") {
      failures.push(`${name}:iam-api-or-invoker-permission-unverified`);
    }
  }
  for (const name of evidence.outsideContract || []) {
    if (!(expected?.retained || []).includes(name) && !(expected?.environmentExceptions || []).includes(name)) {
      failures.push(`unexpected-existing-resource:${name}`);
    }
  }
  const expectedRetiring = new Set(expected?.retiring || []);
  if (!Array.isArray(evidence.retiring)) failures.push("retired-resource-inventory-incomplete");
  const observedRetiring = new Set(evidence.retiring || []);
  if ([...expectedRetiring].some((name) => !observedRetiring.has(name))) failures.push("retired-resource-disposition-unverified");
  if (evidence.postDeployProbe?.status !== "pending-after-deploy") failures.push("post-deploy-callable-probe-contract-missing");
  const deploymentPermissions = classifyDeploymentPermissions(evidence.deploymentPermissions, expected?.project, expected?.requiredDeployPermissions);
  failures.push(...deploymentPermissions.failures);
  return { ok: failures.length === 0, failures };
}

export function classifyPostDeployProbe({ httpStatus, contentType, body }) {
  if (httpStatus === 403) return { ok: false, reason: "http-403-infrastructure" };
  const normalizedType = String(contentType || "").split(";")[0].trim().toLowerCase();
  const status = body?.error?.status;
  const validStatus = status === "UNAUTHENTICATED" || status === "INVALID_ARGUMENT";
  const ok = [400, 401].includes(httpStatus) && normalizedType === "application/json" && validStatus;
  return { ok, reason: ok ? "firebase-callable-response" : "callable-response-unrecognized" };
}
