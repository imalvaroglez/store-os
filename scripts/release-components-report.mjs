import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
// #940: los tags del remoto son la fuente de comparación para dejar de decir
// «desconocido» cuando la trazabilidad sí existe.
import { parseLsRemote, resolveReportRefs } from "./release-traceability.mjs";

// Keep these expected resources aligned with CI. The live list adds any
// environment-specific function; retained functions stay visible if that read fails.
const ACTIVE = ["applyCredit", "releaseCredit", "convertOrderToFirstSurtido", "savePointIdentity", "stockPointFromWarehouse", "withdrawFromPoint", "correctWithdrawFromPoint", "registerPointCut", "registerPointCutPayment", "annulPointCut", "correctPointCut", "deliverPointExhibitors", "confirmPointExhibitorCost", "withdrawPointExhibitors"];
const PROJECTS = new Set(["store-os-dev", "store-os-f7cf8"]);
const CANDIDATE_VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

export const COMPONENT_STATES = Object.freeze({ changed: "cambiado", preserved: "preservado", unknown: "desconocido" });

function clean(value, max = 160) {
  if (typeof value !== "string") return null;
  const safe = value.replace(/[\r\n\t`|<>]/g, " ").replace(/\s+/g, " ").trim();
  return safe && safe.length <= max ? safe : safe ? `${safe.slice(0, max - 1)}…` : null;
}

function validSha(value) {
  return typeof value === "string" && /^[a-f0-9]{40}$/i.test(value) ? value.toLowerCase() : null;
}

function summarizeFrontend(observed, candidateSha, previousSha, project, candidateVersion) {
  const sha = validSha(observed?.sourceSha);
  const target = project === "store-os-f7cf8" ? "production" : project === "store-os-dev" ? "preview" : null;
  const ready = observed?.ready === true && observed?.target === target;
  const versionsMatch = typeof observed?.publicVersion === "string" && observed.publicVersion === observed?.deploymentVersion;
  // La URL única del deployment puede quedar tras la protección SSO de
  // Vercel (redirige a vercel.com/login): su versión no es legible y la
  // comparación directa es imposible. En ese caso el acreditado viable es
  // el alias público legible + metadata de la API (target, READY, SHA).
  const deploymentProtected = observed?.deploymentVersionProtected === true && observed?.deploymentVersion == null;
  const versionsVerified = versionsMatch || (deploymentProtected && typeof observed?.publicVersion === "string");
  let state = COMPONENT_STATES.unknown;
  if (ready && versionsVerified && sha && sha === candidateSha && observed.publicVersion === candidateVersion) state = COMPONENT_STATES.changed;
  else if (ready && versionsVerified && sha && previousSha && sha === previousSha) state = COMPONENT_STATES.preserved;
  const protectedNote = deploymentProtected ? "URL única tras protección SSO; acreditado por alias público y metadata de la API." : null;
  return {
    state,
    source: clean(observed?.source),
    sourceSha: sha,
    version: clean(observed?.publicVersion, 48),
    deploymentVersion: clean(observed?.deploymentVersion, 48),
    deployment: clean(observed?.deployment, 120),
    url: clean(observed?.url, 180),
    observedAt: clean(observed?.observedAt, 48),
    deployedAt: clean(observed?.deployedAt, 48),
    reason: !ready ? "No verificado como READY en el entorno esperado; revisa el deployment y el runbook #684." : !versionsVerified ? deploymentProtected && observed?.publicVersion == null ? "El deployment está tras protección SSO y el alias público no devolvió versión legible; revisa el runbook #684." : "No verificado: la versión pública no coincide con el deployment; revisa el runbook #684." : state === COMPONENT_STATES.unknown && sha === candidateSha && observed.publicVersion !== candidateVersion ? "El SHA coincide pero la versión pública no coincide con la versión del candidato." : state === COMPONENT_STATES.unknown ? "La revisión efectiva no se pudo asociar al candidato ni al tag previo; revisa el runbook #684." : protectedNote,
  };
}

function summarizeFunctions(observed, previousObserved, candidateSha, previousSha) {
  const live = (Array.isArray(observed) ? observed : []).filter((item) => typeof item?.name === "string");
  const beforeByKey = new Map((Array.isArray(previousObserved) ? previousObserved : [])
    .filter((item) => typeof item?.name === "string")
    .map((item) => [`${item.name}|${item.region || ""}`, item]));
  const liveNames = new Set(live.map((item) => item.name));
  const missingExpected = ACTIVE.map((name) => [name, "activa"])
    .filter(([name]) => !liveNames.has(name))
    .map(([name, kind]) => ({ name, kind, expectedMissing: true }));
  const resources = [...live.map((item) => ({ ...item, kind: "activa" })), ...missingExpected]
    .sort((a, b) => `${a.name}|${a.region || ""}`.localeCompare(`${b.name}|${b.region || ""}`));
  return resources.map((item) => {
    const { name, region } = item;
    const sha = validSha(item?.sourceSha);
    const sourceVersion = typeof item?.sourceVersion === "string" && /^[a-f0-9]{12,128}$/i.test(item.sourceVersion) ? item.sourceVersion.toLowerCase() : null;
    const revision = clean(item?.revision, 180);
    const traffic = Array.isArray(item?.traffic) ? item.traffic : Number.isFinite(item?.trafficPercent) ? [{ revision, percent: item.trafficPercent }] : [];
    const validTraffic = traffic.filter((entry) => clean(entry?.revision, 180) && Number.isFinite(entry?.percent) && entry.percent >= 0 && entry.percent <= 100);
    const trafficComplete = traffic.length > 0 && validTraffic.length === traffic.length
      && Math.abs(validTraffic.reduce((sum, entry) => sum + entry.percent, 0) - 100) < 0.001;
    const before = beforeByKey.get(`${name}|${region || ""}`);
    const previousSourceVersion = typeof before?.sourceVersion === "string" && /^[a-f0-9]{12,128}$/i.test(before.sourceVersion) ? before.sourceVersion.toLowerCase() : null;
    let state = COMPONENT_STATES.unknown;
    if (revision && trafficComplete && sha && sha === candidateSha) state = COMPONENT_STATES.changed;
    else if (revision && trafficComplete && sha && previousSha && sha === previousSha) state = COMPONENT_STATES.preserved;
    return {
      name,
      ...(typeof region === "string" ? { region } : {}),
      kind: item.kind,
      source: clean(item?.source, 120) || "Firebase CLI + Cloud Run API",
      state,
      revision,
      traffic,
      trafficSummary: traffic.length ? traffic.map((entry) => `${clean(entry?.revision, 180) || "revisión desconocida"}: ${Number.isFinite(entry?.percent) ? `${entry.percent}%` : "porcentaje desconocido"}`).join(", ") : null,
      sourceVersion,
      previousSourceVersion,
      sourceSha: sha,
      observedAt: clean(item?.observedAt, 48),
      updatedAt: clean(item?.updatedAt, 48),
      reason: item.expectedMissing ? "La función esperada no apareció en la consulta efectiva; detén la confirmación y vuelve a consultar acceso e inventario." : !revision || !validTraffic.length ? "La revisión o el tráfico efectivo no están disponibles (API o permiso inaccesible); detén la confirmación y vuelve a consultar." : !trafficComplete ? "La asignación de tráfico está incompleta o no suma 100%; detén la confirmación y vuelve a consultar." : state === COMPONENT_STATES.unknown ? "No se obtuvo un SHA fuente que asocie esta revisión al candidato o al release anterior; detén la confirmación y reconcilia la fuente con el runbook #684." : null,
    };
  });
}

function summarizeRules(observed, previousObserved, candidateSha, previousSha) {
  return ["firestore", "storage"].map((kind) => {
    const item = observed?.[kind];
    const before = previousObserved?.[kind];
    const sha = validSha(item?.sourceSha);
    let state = COMPONENT_STATES.unknown;
    const hasRelease = Boolean(item?.releaseId && item?.rulesetId);
    if (hasRelease && sha && sha === candidateSha) state = COMPONENT_STATES.changed;
    else if (hasRelease && sha && previousSha && sha === previousSha) state = COMPONENT_STATES.preserved;
    return {
      kind,
      source: clean(item?.source, 120) || "Firebase Rules API",
      state,
      releaseId: clean(item?.releaseId, 180),
      rulesetId: clean(item?.rulesetId, 180),
      previousReleaseId: clean(before?.releaseId, 180),
      previousRulesetId: clean(before?.rulesetId, 180),
      sourceSha: sha,
      observedAt: clean(item?.observedAt, 48),
      updatedAt: clean(item?.updatedAt, 48),
      reason: item?.ambiguous ? "La API devolvió varias releases posibles; detén la confirmación y vuelve a consultar." : !hasRelease ? "No se obtuvo release efectiva y ruleset (API o permiso inaccesible); detén la confirmación y vuelve a consultar." : state === COMPONENT_STATES.unknown ? "Los IDs de release no acreditan el SHA fuente; detén la confirmación y reconcilia la fuente con el runbook #684." : null,
    };
  });
}

export function buildReleaseComponentReport(input) {
  const candidateSha = validSha(input?.candidateSha);
  const candidateVersion = clean(input?.candidateVersion, 48);
  const previousSha = validSha(input?.previousSha);
  const project = PROJECTS.has(input?.project) ? input.project : null;
  // #940: si los SHAs de trazabilidad no llegaron (o llegaron «desconocido»)
  // pero sí hay salida de git ls-remote del remoto, resuélvelos desde ahí en
  // vez de reportar un estado que los tags ya acreditan.
  const resolvedRefs = (() => {
    if (!input?.remoteRefsRaw || !candidateSha || !candidateVersion) return null;
    try {
      return resolveReportRefs({ candidateSha, version: candidateVersion, remoteRefs: parseLsRemote(input.remoteRefsRaw) });
    } catch {
      return null;
    }
  })();
  const effectivePreviousSha = previousSha || validSha(resolvedRefs?.previousSha);
  const releaseTagSha = validSha(input?.releaseTagSha) || validSha(resolvedRefs?.releaseTagSha);
  const releaseTag = clean(input?.releaseTag, 80) || (releaseTagSha ? `release/${candidateVersion}` : "");
  return {
    schemaVersion: 1,
    observedAt: clean(input?.observedAt, 48),
    candidateSha,
    candidateVersion,
    previousSha: effectivePreviousSha,
    previousShaStatus: clean(input?.previousShaStatus, 24) || (effectivePreviousSha ? "observado" : "desconocido"),
    releaseTag,
    releaseTagSha,
    releaseTagShaStatus: clean(input?.releaseTagShaStatus, 24) || (releaseTagSha ? "observado" : "desconocido"),
    project,
    runUrl: clean(input?.runUrl, 180),
    jobResults: Object.fromEntries(["buildTest", "rulesE2e", "functions", "rules", "frontend"].map((key) => [key, clean(input?.jobResults?.[key], 32) || "unknown"])),
    frontend: summarizeFrontend(input?.frontend, candidateSha, previousSha, project, candidateVersion),
    functions: summarizeFunctions(input?.functions, input?.previousFunctions, candidateSha, previousSha),
    rules: summarizeRules(input?.rules, input?.previousRules, candidateSha, previousSha),
  };
}

export function renderReleaseComponentReport(report) {
  const statusCell = (state) => state === COMPONENT_STATES.unknown ? "No verificado" : state || "No verificado";
  const lines = [
    "## Versiones efectivas por componente",
    "",
    `- Candidato: \`${report.candidateSha || "desconocido"}\``,
    `- Versión candidata: \`${report.candidateVersion || "desconocida"}\``,
    `- SHA anterior (release/last): \`${report.previousSha || "desconocido"}\` (${report.previousShaStatus || "desconocido"})`,
    `- Tag candidato: \`${report.releaseTag || "desconocido"}\``,
    `- SHA del tag candidato: \`${report.releaseTagSha || "tag no observado"}\` (${report.releaseTagShaStatus || "desconocido"})`,
    `- Proyecto Firebase: \`${report.project || "desconocido"}\``,
    `- Hora de observación: ${report.observedAt || "desconocida"}`,
    `- Ejecución: ${report.runUrl || "desconocida"}`,
    "",
    "El estado se asocia al candidato o al SHA anterior solo cuando la fuente lo acredita; la ejecución verde no prueba por sí sola qué revisión recibe tráfico.",
    "",
    "Si un componente aparece como «No verificado» o falta el SHA fuente, detén la confirmación del release; vuelve a consultar la fuente y reconcilia la publicación parcial con el runbook #684.",
    "",
    "### Frontend público",
    "",
    "| Estado | Versión pública / deployment | SHA fuente | Deployment | URL | Fuente | Observado | Deployment listo | Evidencia pendiente |",
    "|---|---|---|---|---|---|---|---|---|",
    `| ${statusCell(report.frontend.state)} | ${report.frontend.version || "desconocida"} / ${report.frontend.deploymentVersion || "desconocida"} | ${report.frontend.sourceSha || "desconocido"} | ${report.frontend.deployment || "desconocido"} | ${report.frontend.url || "desconocida"} | ${report.frontend.source || "desconocida"} | ${report.frontend.observedAt || "desconocida"} | ${report.frontend.deployedAt || "desconocida"} | ${report.frontend.reason || "—"} |`,
    "",
    "### Funciones y recursos retenidos",
    "",
    "| Recurso | Tipo | Región | Estado | Revisión lista | Tráfico por revisión | Hash anterior | Hash actual | SHA fuente | Fuente | Observado | Recurso actualizado | Evidencia pendiente |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
    ...report.functions.map((fn) => `| ${fn.name} | ${fn.kind} | ${fn.region || "desconocida"} | ${statusCell(fn.state)} | ${fn.revision || "desconocida"} | ${fn.trafficSummary || "desconocido"} | ${fn.previousSourceVersion || "desconocido"} | ${fn.sourceVersion || "desconocido"} | ${fn.sourceSha || "desconocido"} | ${fn.source} | ${fn.observedAt || "desconocida"} | ${fn.updatedAt || "desconocida"} | ${fn.reason || "—"} |`),
    "",
    "### Reglas Firebase",
    "",
    "| Componente | Estado | Release anterior → actual | Ruleset anterior → actual | SHA fuente | Fuente | Observado | Release actualizado | Evidencia pendiente |",
    "|---|---|---|---|---|---|---|---|---|",
    ...report.rules.map((rule) => `| ${rule.kind === "firestore" ? "Firestore Rules" : "Storage Rules"} | ${statusCell(rule.state)} | ${rule.previousReleaseId || "desconocida"} → ${rule.releaseId || "desconocida"} | ${rule.previousRulesetId || "desconocido"} → ${rule.rulesetId || "desconocido"} | ${rule.sourceSha || "desconocido"} | ${rule.source} | ${rule.observedAt || "desconocida"} | ${rule.updatedAt || "desconocida"} | ${rule.reason || "—"} |`),
    "",
    "### Resultado de los pasos de publicación",
    "",
    `- build-test: ${report.jobResults.buildTest}`,
    `- rules-and-e2e: ${report.jobResults.rulesE2e}`,
    `- Functions: ${report.jobResults.functions}`,
    `- Rules: ${report.jobResults.rules}`,
    `- Frontend: ${report.jobResults.frontend}`,
    "",
    "Un campo `desconocido` o estado «No verificado» indica que falta evidencia suficiente; no equivale a fallo ni a éxito. Este informe es de solo lectura; no modifica despliegues, tags ni reglas.",
  ];
  return `${lines.join("\n")}\n`;
}

function run(args) {
  if (args.length === 1 && args[0] === "--snapshot-rules") return snapshotRules();
  if (args.length === 1 && args[0] === "--collect") return collect().catch(() => {
    const fallback = buildReleaseComponentReport({
      candidateSha: process.env.RELEASE_CANDIDATE_SHA,
      candidateVersion: CANDIDATE_VERSION,
      previousSha: process.env.RELEASE_PREVIOUS_SHA,
      previousShaStatus: process.env.RELEASE_PREVIOUS_SHA_STATUS,
      releaseTag: process.env.RELEASE_TAG,
      releaseTagSha: process.env.RELEASE_TAG_SHA,
      releaseTagShaStatus: process.env.RELEASE_TAG_SHA_STATUS,
      remoteRefsRaw: process.env.RELEASE_REMOTE_TAGS_RAW || null,
      project: process.env.RELEASE_FIREBASE_PROJECT,
      runUrl: process.env.GITHUB_RUN_URL,
      observedAt: new Date().toISOString(),
      jobResults: { buildTest: process.env.RELEASE_BUILD_TEST_RESULT, rulesE2e: process.env.RELEASE_RULES_E2E_RESULT, functions: process.env.RELEASE_FUNCTIONS_RESULT, rules: process.env.RELEASE_RULES_RESULT, frontend: process.env.RELEASE_FRONTEND_RESULT },
    });
    const markdown = `${renderReleaseComponentReport(fallback)}\nNo se completó la recopilación automática; se conserva el resultado de los jobs y todas las versiones efectivas quedan desconocidas.\n`;
    try { if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, markdown, { flag: "a" }); }
    catch { /* The job remains best-effort; stdout is the fallback evidence. */ }
    process.stdout.write(markdown);
  });
  if (args.length !== 2) throw new Error("uso: node scripts/release-components-report.mjs --collect | --snapshot-rules | <input.json> <output.md>");
  const input = JSON.parse(readFileSync(args[0], "utf8"));
  const report = buildReleaseComponentReport(input);
  writeFileSync(args[1], renderReleaseComponentReport(report));
  process.stdout.write(JSON.stringify({ schemaVersion: report.schemaVersion, candidateSha: report.candidateSha, project: report.project, unknownFunctions: report.functions.filter((fn) => fn.state === COMPONENT_STATES.unknown).length, unknownRules: report.rules.filter((item) => item.state === COMPONENT_STATES.unknown).length, frontendState: report.frontend.state }) + "\n");
}

async function snapshotRules() {
  const project = process.env.RELEASE_FIREBASE_PROJECT;
  if (!PROJECTS.has(project)) throw new Error("RELEASE_FIREBASE_PROJECT fuera de allowlist");
  const token = execFileSync("gcloud", ["auth", "print-access-token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim();
  if (!token) throw new Error("Google read token unavailable");
  process.stdout.write(JSON.stringify(await collectRules(project, token)));
}

function execJson(command, commandArgs, env = process.env) {
  try {
    const stdout = execFileSync(command, commandArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 45_000, maxBuffer: 8 * 1024 * 1024, env });
    return JSON.parse(stdout);
  } catch { return null; }
}

async function collectFunctionMetadata(project, token) {
  const env = { ...process.env, FIREBASE_TOKEN: process.env.FIREBASE_TOKEN || "" };
  const listResult = execJson("firebase", ["functions:list", "--project", project, "--json"], env);
  const records = Array.isArray(listResult?.result) ? listResult.result : [];
  const output = [];
  for (const record of records) {
    const service = typeof record.runServiceId === "string" ? record.runServiceId : null;
    let run = null;
    if (token && service && typeof record.region === "string") {
      try {
        const url = `https://run.googleapis.com/v2/projects/${project}/locations/${record.region}/services/${encodeURIComponent(service)}`;
        // Google exige proyecto de cuota cuando el token es de usuario (ADC);
        // sin el header la lectura responde 403 SERVICE_DISABLED.
        const response = await fetch(url, { headers: { Authorization: `Bearer ${token}`, "x-goog-user-project": project }, signal: AbortSignal.timeout(12_000) });
        if (response.ok) run = await response.json();
      } catch { /* Keep revision and traffic explicitly unknown. */ }
    }
    const rawTraffic = run && !run.reconciling ? run.trafficStatuses || run.traffic || [] : [];
    const traffic = Array.isArray(rawTraffic) ? rawTraffic.map((entry) => ({
      revision: clean(entry.revisionName || entry.revision, 180),
      percent: Number.isFinite(entry.percent) && entry.percent >= 0 && entry.percent <= 100 ? entry.percent : null,
    })) : [];
    const observedAt = new Date().toISOString();
    output.push({
      name: clean(record.id, 80),
      region: clean(record.region, 80),
      source: "Firebase CLI + Cloud Run API",
      sourceVersion: record.hash,
      revision: run && !run.reconciling ? clean(run.latestReadyRevision, 180) : null,
      traffic,
      observedAt,
      updatedAt: clean(record.updateTime, 48),
    });
  }
  return output.filter((record) => record.name);
}

async function collectRules(project, token) {
  if (!token) throw new Error("Google read token unavailable");
  const api = "https://firebaserules.googleapis.com/v1";
  // Google exige proyecto de cuota cuando el token es de usuario (ADC); sin
  // el header la lectura responde 403 SERVICE_DISABLED y las reglas quedan
  // «No verificado» aunque el SA del release acaba de publicarlas.
  const headers = { Authorization: `Bearer ${token}`, "x-goog-user-project": project };
  const collected = [];
  const seenPageTokens = new Set();
  for (let pageToken = ""; ; ) {
    if (pageToken && seenPageTokens.has(pageToken)) throw new Error("Rules API repitió page token");
    if (pageToken) seenPageTokens.add(pageToken);
    const url = new URL(`${api}/projects/${project}/releases`);
    url.searchParams.set("pageSize", "100");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`Rules API ${response.status}`);
    const body = await response.json();
    if (!Array.isArray(body.releases)) throw new Error("Rules API incompleta");
    collected.push(...body.releases);
    if (!body.nextPageToken) break;
    pageToken = body.nextPageToken;
  }
  const candidates = { firestore: [], storage: [] };
  for (const release of collected) {
    const name = typeof release.name === "string" ? release.name : "";
    const kind = name.endsWith("/cloud.firestore") ? "firestore" : name.includes("/firebase.storage/") ? "storage" : null;
    if (!kind || !release.rulesetName) continue;
    candidates[kind].push({
      releaseId: clean(name, 180),
      rulesetId: clean(release.rulesetName, 180),
      updatedAt: clean(release.updateTime || release.createTime, 48),
    });
  }
  const observedAt = new Date().toISOString();
  const selected = {};
  for (const kind of ["firestore", "storage"]) {
    if (candidates[kind].length === 1) selected[kind] = { ...candidates[kind][0], source: "Firebase Rules API", observedAt };
    else if (candidates[kind].length > 1) selected[kind] = { ambiguous: true };
  }
  return selected;
}

async function collect() {
  const project = process.env.RELEASE_FIREBASE_PROJECT;
  if (!PROJECTS.has(project)) throw new Error("RELEASE_FIREBASE_PROJECT fuera de allowlist");
  const candidateSha = validSha(process.env.RELEASE_CANDIDATE_SHA);
  const previousSha = validSha(process.env.RELEASE_PREVIOUS_SHA);
  const frontendUrl = clean(process.env.RELEASE_FRONTEND_URL, 180);
  let frontend = null;
  if (frontendUrl && process.env.VERCEL_TOKEN && process.env.VERCEL_PROJECT_ID && process.env.VERCEL_ORG_ID) {
    let inspected = null;
    try {
      // La API v13 resuelve el deployment por hostname sin esquema; con
      // «https://» codificado responde 404 y el frontend queda «desconocido»
      // aunque el metadata del deployment traiga el SHA servido.
      const deploymentHost = frontendUrl.replace(/^https?:\/\//i, "");
      const url = new URL(`https://api.vercel.com/v13/deployments/${encodeURIComponent(deploymentHost)}`);
      url.searchParams.set("teamId", process.env.VERCEL_ORG_ID);
      url.searchParams.set("projectId", process.env.VERCEL_PROJECT_ID);
      const response = await fetch(url, { headers: { Authorization: `Bearer ${process.env.VERCEL_TOKEN}` }, signal: AbortSignal.timeout(15_000) });
      if (response.ok) inspected = await response.json();
    } catch { /* Missing or inaccessible deployment stays unknown. */ }
    const meta = inspected?.meta || inspected?.source?.meta || {};
    const deploymentUrl = inspected?.url ? (inspected.url.startsWith("http") ? inspected.url : `https://${inspected.url}`) : null;
    const fetchVersion = async (url) => {
      if (!url) return { version: null, loginWall: false };
      try {
        const page = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(12_000) });
        if (!page.ok) return { version: null, loginWall: false };
        const html = await page.text();
        const version = html.match(/<meta\s+name=["']store-os-version["']\s+content=["']([0-9]+\.[0-9]+\.[0-9]+)["']/i)?.[1] || null;
        return { version, loginWall: !version && /vercel\.com\/login/.test(page.url || "") };
      } catch { return { version: null, loginWall: false }; }
    };
    const [publicResult, deploymentResult] = await Promise.all([fetchVersion(frontendUrl), fetchVersion(deploymentUrl)]);
    const publicVersion = publicResult.version;
    const deploymentVersion = deploymentResult.version;
    const deploymentVersionProtected = !deploymentVersion && deploymentResult.loginWall;
    const expectedTarget = project === "store-os-f7cf8" ? "production" : "preview";
    const ready = inspected?.readyState === "READY" && inspected?.target === expectedTarget;
    frontend = ready ? {
      ready: true,
      target: expectedTarget,
      sourceSha: meta.githubCommitSha || meta.gitCommitSha || inspected.gitSource?.sha || null,
      source: meta.githubCommitRepo || inspected.gitSource?.repoName || inspected.gitSource?.repoId || "Vercel deployment metadata",
      publicVersion,
      deploymentVersion,
      deploymentVersionProtected,
      deployment: inspected.id || inspected.uid || inspected.url || frontendUrl,
      url: frontendUrl,
      observedAt: new Date().toISOString(),
      deployedAt: inspected.createdAt || inspected.readyAt || null,
    } : null;
  }
  let googleToken = null;
  try { googleToken = execFileSync("gcloud", ["auth", "print-access-token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim() || null; } catch { /* Metadata reads remain unknown without Google API access. */ }
  let rules = {};
  try { rules = await collectRules(project, googleToken); } catch { rules = {}; }
  let functions = [];
  try { functions = await collectFunctionMetadata(project, googleToken); } catch { functions = []; }
  const input = {
    candidateSha,
    candidateVersion: CANDIDATE_VERSION,
    previousSha,
    previousShaStatus: process.env.RELEASE_PREVIOUS_SHA_STATUS,
    project,
    releaseTag: process.env.RELEASE_TAG,
    releaseTagSha: process.env.RELEASE_TAG_SHA,
    releaseTagShaStatus: process.env.RELEASE_TAG_SHA_STATUS,
    remoteRefsRaw: process.env.RELEASE_REMOTE_TAGS_RAW || null,
    runUrl: process.env.GITHUB_RUN_URL || null,
    observedAt: new Date().toISOString(),
    jobResults: {
      buildTest: process.env.RELEASE_BUILD_TEST_RESULT,
      rulesE2e: process.env.RELEASE_RULES_E2E_RESULT,
      functions: process.env.RELEASE_FUNCTIONS_RESULT,
      rules: process.env.RELEASE_RULES_RESULT,
      frontend: process.env.RELEASE_FRONTEND_RESULT,
    },
    frontend,
    functions,
    previousFunctions: (() => {
      try { return JSON.parse(process.env.RELEASE_FUNCTIONS_BEFORE || "null"); } catch { return null; }
    })(),
    previousRules: (() => {
      try { return JSON.parse(process.env.RELEASE_RULES_BEFORE || "null"); } catch { return null; }
    })(),
    rules,
  };
  writeFileSync(process.env.RELEASE_REPORT_INPUT || "/tmp/release-components-input.json", JSON.stringify(input));
  const report = buildReleaseComponentReport(input);
  const markdown = renderReleaseComponentReport(report);
  if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, markdown, { flag: "a" });
  else process.stdout.write(markdown);
  process.stdout.write(`Observaciones: frontend=${report.frontend.state}, funciones desconocidas=${report.functions.filter((fn) => fn.state === COMPONENT_STATES.unknown).length}, reglas desconocidas=${report.rules.filter((rule) => rule.state === COMPONENT_STATES.unknown).length}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { run(process.argv.slice(2)); }
  catch (error) {
    console.error(`No se pudo generar el reporte de componentes: ${error.message}`);
    process.exitCode = 1;
  }
}
