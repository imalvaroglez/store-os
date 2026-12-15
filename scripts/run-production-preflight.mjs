#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { collectPreflightEvidence, getDeploymentServiceAccounts } from "./preflight-cloud-functions.mjs";
import { collectDeploymentPermissionEvidence, collectProjectPermissionEvidence } from "./firebase-deploy-iam.mjs";
import { assertNoCustomRuntimeServiceAccount, REQUIRED_DEPLOYER_PERMISSIONS } from "./preflight-cloud-functions-core.mjs";

const REQUIRED_LIST = [...REQUIRED_DEPLOYER_PERMISSIONS];

function writeActorEvidence(lines) {
  // Always visible in the job log (evidence), and in the step summary.
  process.stdout.write(lines.join("\n") + "\n");
  if (OUTPUT !== "/dev/stdout") writeFileSync(OUTPUT, readFileSync(OUTPUT, "utf8") + lines.join("\n") + "\n");
}

const PROJECT = process.env.PREFLIGHT_PROJECT || "";
const SHA = process.env.PREFLIGHT_SHA || "";
const OUTPUT = process.env.GITHUB_STEP_SUMMARY || "/dev/stdout";
const CONTRACT = JSON.parse(readFileSync(new URL("./functions-contract.json", import.meta.url), "utf8"));
const ENTRY_SOURCE = readFileSync(new URL("../functions/src/index.mjs", import.meta.url), "utf8");

export function sourceCallableNames() {
  const declarations = [...ENTRY_SOURCE.matchAll(/^export\s*\{([^}]+)\}\s*from\s*["']([^"']+)["'];?\s*$/gm)];
  const names = [];
  for (const [, exportList, module] of declarations) {
    const moduleSource = readFileSync(new URL(`../functions/src/${module}`, import.meta.url), "utf8");
    assertNoCustomRuntimeServiceAccount(moduleSource);
    for (const item of exportList.split(",")) {
      const parts = item.trim().split(/\s+as\s+/);
      if (parts.length > 2 || !parts.every((part) => /^[A-Za-z][A-Za-z0-9_]*$/.test(part))) throw new Error("candidate-export-syntax-unsupported");
      const name = parts.at(-1);
      const declaration = new RegExp(`^export\\s+const\\s+${parts[0]}\\s*=\\s*onCall\\(`, "m");
      if (!declaration.test(moduleSource)) throw new Error(`candidate-callable-source-mismatch:${name}`);
      names.push(name);
    }
  }
  const development = new Set(CONTRACT.developmentCallables ?? []);
  const production = new Set(CONTRACT.callables);
  const sorted = [...names].sort();
  const unknown = sorted.filter((name) => !production.has(name) && !development.has(name));
  if (unknown.length > 0) throw new Error(`candidate-callable-contract-mismatch:${unknown.join(",")}`);
  // #683 qa-83: developmentCallables are exported on purpose and deploy to dev
  // only; the PRODUCTION contract comparison covers the production set.
  const productionSorted = sorted.filter((name) => production.has(name));
  if (JSON.stringify(productionSorted) !== JSON.stringify([...CONTRACT.callables].sort())) {
    throw new Error("candidate-callable-contract-mismatch");
  }
  return sorted;
}

function run(command) {
  const output = execFileSync(command[0], command.slice(1), {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 90_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return output;
}

function readJson(command) { return JSON.parse(run(command)); }

/** #683 (PO, opción B): inventory straight from Cloud Functions v2 REST with
 * the publication actor's own token — covered exactly by the already-granted
 * cloudfunctions.functions.list. No gcloud, no extra permissions. v2 names are
 * projects/{p}/locations/{r}/functions/{n} with serviceConfig/buildConfig, the
 * shape collectPreflightEvidence already consumes. */
/** #683 (PO, opción B): enabled services via serviceusage REST with the
 * actor token — serviceusage.services.use covers listing ENABLED services for
 * API consumers; no extra permission, no gcloud. */
/** #683 (PO, opción B): Run IAM policy via REST with the actor token — the
 * gcloud call ran under the metadata SA, which lacks the permission. Policies
 * are pre-fetched per active callable; collectPreflightEvidence reads them
 * synchronously from the map. */
async function runIamPoliciesByService(project, accessToken, inventory, contract, fetchImpl = fetch) {
  const policies = new Map();
  for (const fn of inventory) {
    const name = String(fn?.name ?? "").split("/").at(-1);
    const region = String(fn?.name ?? "").match(/locations\/([^/]+)\/functions/)?.[1];
    const service = fn?.serviceConfig?.service?.split("/").pop();
    if (!contract.callables.includes(name) || !region || !service || policies.has(service)) continue;
    const url = `https://run.googleapis.com/v1/projects/${project}/locations/${region}/services/${service}:getIamPolicy`;
    const response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`run-iam-rest-${response.status}:${service}`);
    policies.set(service, await response.json());
  }
  return policies;
}

/** The build identity the project actually uses — read from the most recent
 * build record; never a guess, never a new permission. */
async function latestBuildServiceAccount(project, accessToken, fetchImpl = fetch) {
  try {
    const response = await fetchImpl(
      `https://cloudbuild.googleapis.com/v1/projects/${project}/locations/us-east1/builds?pageSize=5`,
      { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(30_000) },
    );
    if (!response.ok) return null;
    const payload = await response.json();
    for (const build of payload.builds ?? []) {
      const account = build?.serviceAccount;
      if (typeof account === "string" && /@(?:[A-Za-z0-9.-]+\.iam|cloudbuild|developer)\.gserviceaccount\.com$/.test(account)) {
        // The record carries a full resource name; the inventory wants the email.
        return account.split("/").at(-1);
      }
    }
  } catch { /* fall back to the convention below */ }
  return null;
}

async function listEnabledServices(project, accessToken, fetchImpl = fetch) {
  const enabled = [];
  let pageToken = "";
  do {
    const url = `https://serviceusage.googleapis.com/v1/projects/${project}/services?pageSize=200&filter=state:ENABLED${pageToken}`;
    const response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`services-rest-${response.status}`);
    const payload = await response.json();
    if (!Array.isArray(payload.services)) throw new Error("services-response-invalid");
    enabled.push(...payload.services.map((service) => service.config?.name ?? service.name).filter(Boolean));
    pageToken = payload.nextPageToken ? `&pageToken=${encodeURIComponent(payload.nextPageToken)}` : "";
  } while (pageToken);
  return [...new Set(enabled)].sort();
}

async function listFunctionsV2(project, accessToken, fetchImpl = fetch) {
  const functions = [];
  let pageToken = "";
  do {
    const url = `https://cloudfunctions.googleapis.com/v2/projects/${project}/locations/-/functions?pageSize=100${pageToken}`;
    const response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`functions-inventory-rest-${response.status}`);
    const payload = await response.json();
    if (!Array.isArray(payload.functions)) throw new Error("functions-inventory-response-invalid");
    functions.push(...payload.functions);
    pageToken = payload.nextPageToken ? `&pageToken=${encodeURIComponent(payload.nextPageToken)}` : "";
  } while (pageToken);
  return functions;
}

async function getFirebaseDeployAccessToken(refreshToken) {
  const globalRoot = run(["npm", "root", "-g"]).trim();
  const firebaseRequire = createRequire(join(globalRoot, "firebase-tools", "package.json"));
  const auth = firebaseRequire("./lib/auth");
  const scopes = firebaseRequire("./lib/scopes");
  const credentials = await auth.getAccessToken(refreshToken, [scopes.CLOUD_PLATFORM]);
  if (typeof credentials?.access_token !== "string") throw new Error("firebase-deploy-token-unavailable");
  return credentials.access_token;
}

async function main() {
  const checkoutSha = run(["git", "rev-parse", "HEAD"]).trim();
  if (SHA !== checkoutSha) throw new Error("candidate-sha-does-not-match-checkout");
  if (!process.env.FIREBASE_TOKEN) throw new Error("firebase-deploy-token-unavailable");
  // #683 (PO 14-dic): the actor's effective permissions come FIRST — pure
  // REST from the publication actor's token, independent of the metadata SA.
  // It must be reported even when the later gcloud inventory cannot be read.
  const actorEvidence = await collectProjectPermissionEvidence({
    project: PROJECT,
    refreshToken: process.env.FIREBASE_TOKEN,
    getAccessToken: getFirebaseDeployAccessToken,
  });
  const actorSummary = [
    `### Actor de publicación (${PROJECT}) — evidencia de permisos efectivos`,
    `- Principal: token de despliegue Firebase (FIREBASE_TOKEN); nunca se imprime.`,
    `- testIamPermissions (solo lectura): ${actorEvidence.status}`,
  ];
  if (actorEvidence.status === "verified") {
    const missing = REQUIRED_LIST.filter((permission) => !actorEvidence.permissions.includes(permission));
    actorSummary.push(`- Permisos requeridos: ${REQUIRED_LIST.length - missing.length}/${REQUIRED_LIST.length} verificados${missing.length ? ` — FALTAN: ${missing.join(", ")}` : " ✔"}`);
  } else {
    actorSummary.push("- No se pudo acreditar el actor con los mecanismos existentes (inaccesible).");
  }
  writeActorEvidence(actorSummary);
  const actorAccessToken = await getFirebaseDeployAccessToken(process.env.FIREBASE_TOKEN);
  const inventory = await listFunctionsV2(PROJECT, actorAccessToken);
  const projectNumber = readJson(["gcloud", "projects", "describe", PROJECT, "--format=json"]).projectNumber;
  // #683 (PO, opción B): the CONVENTIONAL {projectNumber}@cloudbuild SA is not
  // queryable by this actor — the REAL build identity comes from the latest
  // Cloud Build record (cloudbuild.builds.list, already verified 18/18),
  // falling back to the convention when no build is readable.
  const buildServiceAccount = await latestBuildServiceAccount(PROJECT, actorAccessToken) ?? `${projectNumber}@cloudbuild.gserviceaccount.com`;
  process.stdout.write(`Build SA: ${buildServiceAccount}\n`);
  const serviceAccounts = getDeploymentServiceAccounts({
    project: PROJECT, projectNumber, callables: CONTRACT.callables, inventory, buildServiceAccount,
  });
  const deploymentPermissions = await collectDeploymentPermissionEvidence({
    project: PROJECT,
    refreshToken: process.env.FIREBASE_TOKEN,
    serviceAccounts,
    getAccessToken: getFirebaseDeployAccessToken,
  });
  // #683: per-account status in the job log — names only, never credentials.
  process.stdout.write(`ActAs evidence: ${deploymentPermissions.status} · ${
    (deploymentPermissions.serviceAccountActAs ?? []).map((entry) => `${entry.serviceAccount}:${entry.status}:${entry.actAs ? "yes" : "no"}`).join(", ") || "(sin cuentas)"}\n`);
  const enabledServices = await listEnabledServices(PROJECT, actorAccessToken);
  const iamPolicies = await runIamPoliciesByService(PROJECT, actorAccessToken, inventory, CONTRACT);
  const { evidence, result, runtimeCount } = collectPreflightEvidence({
    project: PROJECT, sha: SHA, contract: CONTRACT, sourceCallables: sourceCallableNames(),
    inventorySnapshot: inventory, deploymentPermissions,
    read: (args) => {
      if (args[0] === "services") return enabledServices.join("\n");
      if (args[0] === "run") {
        // collectPreflightEvidence calls read(["run","services","get-iam-policy",<service>,...]).
        const service = args[3];
        const policy = iamPolicies.get(service);
        if (!policy) throw new Error(`run-iam-policy-missing:${service}`);
        return policy;
      }
      const command = ["gcloud", ...args];
      return readJson(command);
    },
  });
  const summary = [
    `## Preflight de funciones (${PROJECT})`,
    `- SHA candidato: \`${SHA}\``,
    `- Inventario, APIs, runtime, región, IAM invoker y permisos del actor Firebase deploy: ${result.ok ? "verificados" : "revisar fallos"}`,
    `- Configuración de runtime verificada para ${runtimeCount} callable(s); los valores no se imprimen.`,
    "- Probe callable predeploy: pendiente después del deploy; no se invocan callables en este job.",
    "- Funciones nuevas: el probe postdeploy existente corre antes de deploy-rules.",
    result.ok ? "- Resultado: **APROBADO**" : `- Resultado: **BLOQUEADO** (${result.failures.join(", ")})`,
    "",
  ].join("\n");
  if (OUTPUT === "/dev/stdout") process.stdout.write(summary);
  else writeFileSync(OUTPUT, readFileSync(OUTPUT, "utf8") + summary);
  // Failures belong in the job log too — a silent exit 1 is undiagnosable.
  if (!result.ok) process.stdout.write(`Preflight failures: ${result.failures.join(" | ")}\n`);
  if (!result.ok) process.exitCode = 1;
  void evidence;
}

// CLI guard: importing this module (tests) must never run the preflight.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
try { await main(); } catch (error) {
  const safeMessage = String(error?.message || error).replace(/[^A-Za-z0-9_.:-]/g, " ").slice(0, 180);
  process.stderr.write(`Preflight bloqueado: ${safeMessage}\n`);
  process.exitCode = 1;
}
}
