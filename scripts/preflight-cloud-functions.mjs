import { classifyPreflight } from "./preflight-cloud-functions-core.mjs";

const validServiceAccount = (value) => typeof value === "string"
  && /^[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9.-]+\.iam|cloudbuild|developer)\.gserviceaccount\.com$/.test(value);
const ALLOWED_PROJECTS = new Set(["store-os-dev", "store-os-f7cf8"]);

export function getDeploymentServiceAccounts({ project, projectNumber, callables, inventory, buildServiceAccount }) {
  if (!ALLOWED_PROJECTS.has(project) || !/^\d{6,20}$/.test(projectNumber || "") || !Array.isArray(callables) || !Array.isArray(inventory)
    || !validServiceAccount(buildServiceAccount)) throw new Error("deployment-service-account-inventory-incomplete");
  const accounts = new Set([buildServiceAccount]);
  const defaultRuntimeAccount = `${projectNumber}-compute@developer.gserviceaccount.com`;
  for (const name of callables) {
    const matches = inventory.filter((fn) => fn?.name?.split("/").at(-1) === name);
    if (matches.length > 1) throw new Error(`deployment-runtime-service-account-ambiguous:${name}`);
    if (matches.length === 0) {
      accounts.add(defaultRuntimeAccount);
      continue;
    }
    const serviceAccount = matches[0]?.serviceConfig?.serviceAccountEmail;
    if (!validServiceAccount(serviceAccount)) throw new Error(`runtime-service-account-unavailable:${name}`);
    accounts.add(serviceAccount);
  }
  return [...accounts].sort();
}

export function collectPreflightEvidence({ project, sha, contract, source, sourceCallables, inventorySnapshot, deploymentPermissions, read }) {
  if (project !== "store-os-dev" && project !== "store-os-f7cf8") throw new Error("target-project-not-allowed");
  if (!/^[0-9a-f]{40}$/i.test(sha)) throw new Error("candidate-sha-invalid");
  if (typeof read !== "function") throw new Error("metadata-reader-required");
  const exported = (sourceCallables || [...source.matchAll(/^export const ([A-Za-z][A-Za-z0-9_]*)\s*=\s*onCall\(/gm)].map((match) => match[1])).sort();
  // #683 qa-83: developmentCallables are exported on purpose (dev-only); the
  // PRODUCTION contract comparison covers the production set.
  const development = new Set(contract.developmentCallables ?? []);
  const callables = exported.filter((name) => !development.has(name));
  if (callables.length === 0 || JSON.stringify(callables) !== JSON.stringify([...contract.callables].sort())) {
    throw new Error("candidate-callable-contract-mismatch");
  }
  const enabled = read(["services", "list", "--enabled", "--project", project, "--format=value(config.name)"])
    .split(/\r?\n/).map((name) => name.trim()).filter(Boolean);
  const inventory = inventorySnapshot ?? read(["functions", "list", "--regions=-", "--project", project, "--format=json"]);
  if (!Array.isArray(inventory)) throw new Error("function-inventory-invalid");
  const byName = new Map();
  for (const fn of inventory) {
    const match = typeof fn?.name === "string"
      ? fn.name.match(new RegExp(`^projects/${project}/locations/([^/]+)/functions/([^/]+)$`)) : null;
    if (!match) throw new Error("function-inventory-entry-invalid");
    const [, region, name] = match;
    const list = byName.get(name) || [];
    list.push({ ...fn, region });
    byName.set(name, list);
  }
  const iam = {};
  const callableInfo = {};
  const runtime = [];
  const failures = [];
  const newCallables = [];
  const activeCallables = [];
  for (const name of callables) {
    const entries = byName.get(name) || [];
    if (entries.length === 0) {
      newCallables.push(name);
      callableInfo[name] = { resourceProject: project, serviceName: name, probe: "required-after-deploy" };
      continue;
    }
    if (entries.length !== 1) throw new Error(`active-callable-inventory-invalid:${name}`);
    activeCallables.push(name);
    const fn = entries[0];
    const service = fn.serviceConfig?.service?.split("/").pop();
    if (!service) throw new Error(`runtime-service-unavailable:${name}`);
    const policy = read(["run", "services", "get-iam-policy", service, "--project", project, "--region", fn.region, "--format=json"]);
    const invoker = (policy?.bindings || []).some((binding) => binding.role === contract.callableInvoker.role
      && (binding.members || []).includes(contract.callableInvoker.member) && !binding.condition);
    iam[name] = { status: "verified", project, callable: name, invoker: invoker ? "verified" : "divergent" };
    if (!invoker) failures.push(`${name}:invoker-policy-incompatible`);
    const values = {
      region: fn.region,
      generation: fn.environment,
      runtime: fn.buildConfig?.runtime,
      maxInstances: fn.serviceConfig?.maxInstanceCount,
    };
    if (Object.values(values).some((value) => value === null || value === undefined)) throw new Error(`runtime-metadata-incomplete:${name}`);
    runtime.push(values);
    for (const [field, expected] of Object.entries({
      region: contract.effectiveOptions.region,
      generation: contract.generation,
      runtime: contract.runtime,
      maxInstances: contract.effectiveOptions.maxInstances,
    })) if (values[field] !== expected) failures.push(`${name}:${field}-incompatible`);
    const url = fn.serviceConfig?.uri || fn.httpsTrigger?.url;
    if (typeof url !== "string" || !url.startsWith("https://")) throw new Error(`callable-url-unavailable:${name}`);
    callableInfo[name] = { resourceProject: project, serviceName: name, url, probe: "pending-after-deploy" };
  }
  const retained = [...byName.keys()].filter((name) => contract.retainedFunctions.some((entry) => entry.name === name)).sort();
  const exceptions = contract.environmentExceptions.filter((entry) => entry.project === project).map((entry) => entry.name);
  const outsideContract = [...byName.keys()].filter((name) => !callables.includes(name)
    && !retained.includes(name) && !exceptions.includes(name)).sort();
  const retiring = [...byName.keys()].filter((name) => contract.callables.includes(name) && !callables.includes(name)).sort();
  const evidence = {
    sha, project,
    inventory: { status: "verified", project, names: activeCallables.sort() },
    apis: { status: "verified", project, enabled },
    runtime: { status: "verified", project, count: runtime.length,
      region: runtime.every((item) => item.region === contract.effectiveOptions.region) ? contract.effectiveOptions.region : "divergent",
      generation: runtime.every((item) => item.generation === contract.generation) ? contract.generation : "divergent",
      runtime: runtime.every((item) => item.runtime === contract.runtime) ? contract.runtime : "divergent" },
    retained, outsideContract, retiring, iam, callables: callableInfo, newCallables, activeCallables,
    deploymentPermissions,
    postDeployProbe: { status: "pending-after-deploy" },
  };
  const result = classifyPreflight(evidence, {
    project, sha, callables, inventoryCallables: activeCallables, requiredApis: contract.preflightRequiredApis,
    requiredDeployPermissions: contract.deployerRequiredPermissions,
    region: contract.effectiveOptions.region, generation: contract.generation, runtime: contract.runtime,
    retained: retained,
    environmentExceptions: exceptions, retiring,
  });
  result.failures.push(...failures);
  result.ok = result.failures.length === 0;
  return { evidence, result, runtimeCount: runtime.length };
}
