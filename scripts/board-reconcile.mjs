#!/usr/bin/env node
// Reconciliador único de GitHub Projects (PO, 2026-12-12). La automatización
// de la sesión de Bloqueados es la única dueña ordinaria de la sincronización
// tablero←etiquetas; el resto de las sesiones opera por REST con
// scripts/issue-status.mjs y encola aquí sus transiciones.
//
//   node scripts/board-reconcile.mjs enqueue <n> --target <estado> --evidence "..."
//   node scripts/board-reconcile.mjs run [--max <n>]
//   node scripts/board-reconcile.mjs queue            # cola pendiente (solo lectura)
//   node scripts/board-reconcile.mjs divergences      # etiqueta vs tablero
//
// Contrato:
// - Cola persistente en ~/.local/share/store-os/board-queue.json; escritura
//   atómica y guardado fusionado: los enqueues concurrentes (issue-status.mjs
//   encola solo desde #900) nunca se pierden ni corrompen el archivo.
// - Antes de cada movimiento verifica el estado canónico (etiqueta REST) y lo
//   re-verifica inmediatamente antes de mutar (último-canónico-gana, #900d).
// - Reutiliza IDs de proyecto/ítems (cache en ~/.local/share/store-os/board-cache.json).
// - Consultas incrementales: nunca volcados completos recurrentes. sync cubre
//   abiertas y cerradas con etiqueta de estado (#900a) e incorpora historias
//   ausentes del Project (#900b).
// - Read-after-write en cada mutación, despacho al confirmar y verificación
//   efectiva post-sync con informe JSON y exit 2 ante deriva residual (#900e).
// - Ante un rate limit REAL de GraphQL: conserva los pendientes y termina
//   ordenadamente (sin temporizadores ni ciclos de reintento). No confía en
//   la lectura de rate_limit: el agotamiento real se detecta en la operación.
//   Un fallo transitorio conserva la entrada y la pasada continúa (#900c).

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { STATUS_LABELS, labelForKey, tryStatusFromLabels } from "./issue-status-lib.mjs";

const REPO = process.env.STORE_OS_REPO || "imalvaroglez/store-os";
const OWNER_LOGIN = "imalvaroglez";
const PROJECT_NUMBER = Number(process.env.STORE_OS_PROJECT || 1);
const STORE_DIR = process.env.STORE_OS_STATE_DIR || path.join(homedir(), ".local", "share", "store-os");
const QUEUE_PATH = path.join(STORE_DIR, "board-queue.json");
const CACHE_PATH = path.join(STORE_DIR, "board-cache.json");

export class RateLimitExhausted extends Error {}

function sh(cmd, args) {
  return execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }).trim();
}

// El adaptador REST reutilizable (idéntico al de issue-status.mjs).
export const restGh = {
  getIssueLabels(number) {
    const out = sh("gh", ["api", `repos/${REPO}/issues/${number}`]);
    return JSON.parse(out).labels.map((l) => l.name);
  },
};

function readJson(file, fallback) {
  if (!existsSync(file)) return fallback;
  return JSON.parse(readFileSync(file, "utf8"));
}

// Escritura atómica: un enqueue concurrente (issue-status) o una corrida en
// paralelo nunca dejan un archivo de cola a medias (#900).
function writeJsonAtomic(file, data) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  renameSync(tmp, file);
}

function writeJson(file, data) {
  writeJsonAtomic(file, data);
}

function loadQueue() {
  return readJson(QUEUE_PATH, { pending: [] });
}

/**
 * Guarda la cola preservando entradas ajenas añadidas al archivo durante la
 * operación (#900: enqueues concurrentes desde issue-status o de otra sesión
 * durante un `run`; sin entradas perdidas).
 * - Las issues conocidas al cargar se rigen por la versión procesada: una
 *   entrada despachada no revive; una conservada se respeta.
 * - Último-canónico-gana: la etiqueta de cada entrada se re-verifica por REST
 *   al inicio de cada pasada, así que una sobreescritura concurrente se
 *   autocorrige en la siguiente corrida sin corromper estado.
 */
export function saveQueueMerged(processed, knownIssues) {
  const fresh = loadQueue();
  const merged = {
    pending: [
      ...processed.pending,
      ...fresh.pending.filter((e) => !knownIssues.has(e.issue)),
    ],
  };
  writeJsonAtomic(QUEUE_PATH, merged);
  return merged;
}

/**
 * Encola directamente en el archivo de cola (#900: encolado automático desde
 * issue-status.mjs). Opera sin GraphQL: funciona en modo REST-degradado.
 * Lanza si la cola es ilegible o no escribible; el llamador decide si el
 * fallo es tolerable, y el archivo queda intacto (sin escrituras parciales).
 */
export function enqueueOnDisk(entry) {
  const queue = loadQueue();
  const known = new Set(queue.pending.map((e) => e.issue));
  const outcome = enqueue(queue, entry);
  saveQueueMerged(queue, known);
  return outcome;
}

function loadCache() {
  return readJson(CACHE_PATH, { project: null, field: null, options: {}, items: {} });
}

function saveCache(cache) {
  writeJson(CACHE_PATH, cache);
}

/** Ejecuta una llamada GraphQL vía gh; traduce el agotamiento real. */
export function runGraphql(adapter, query, variables) {
  let raw;
  try {
    raw = adapter.exec("gh", [
      "api", "graphql",
      "-f", `query=${query}`,
      // -F interpreta valores numéricos como Int y rompe los ids de opción
      // String! que son solo dígitos (issue #900): strings via -f, números via -F.
      ...Object.entries(variables).flatMap(([key, value]) =>
        typeof value === "number" ? ["-F", `${key}=${value}`] : ["-f", `${key}=${value}`],
      ),
    ]);
  } catch (error) {
    if (/rate limit/i.test(String(error.stderr || error.message))) {
      throw new RateLimitExhausted(String(error.stderr || error.message));
    }
    throw error;
  }
  const parsed = JSON.parse(raw);
  if (parsed.errors) {
    const message = parsed.errors.map((e) => e.message).join("; ");
    if (/rate limit/i.test(message)) throw new RateLimitExhausted(message);
    throw new Error(`GraphQL: ${message}`);
  }
  return parsed.data;
}

const PROJECT_FIELDS_QUERY = `
  query($owner: String!, $project: Int!) {
    user(login: $owner) { projectV2(number: $project) {
      id
      fields(first: 20) { nodes { __typename ... on ProjectV2SingleSelectField {
        id name options { id name }
      } } }
    } }
  }`;

const ITEM_QUERY = `
  query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      issue(number: $number) {
        id
        projectItems(first: 10) {
          nodes {
            id
            project { id }
            fieldValues(first: 30) {
              nodes { __typename ... on ProjectV2ItemFieldSingleSelectValue { field { ... on ProjectV2SingleSelectField { name } } name } }
            }
          }
        }
      }
    }
  }`;

const MOVE_MUTATION = `
  mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: String!) {
    updateProjectV2ItemFieldValue(input: { projectId: $projectId, itemId: $itemId, fieldId: $fieldId, value: { singleSelectOptionId: $optionId } }) { clientMutationId }
  }`;

// #900b: incorporación automática de historias ausentes del Project.
const ADD_MUTATION = `
  mutation($projectId: ID!, $contentId: ID!) {
    addProjectV2ItemById(input: { projectId: $projectId, contentId: $contentId }) { item { id } }
  }`;

/** Resuelve (y cachea) el field Status y sus opciones de columna. */
function resolveField(adapter, cache, persist = saveCache) {
  if (cache.field && cache.options && Object.keys(cache.options).length) return cache;
  const data = runGraphql(adapter, PROJECT_FIELDS_QUERY, { owner: OWNER_LOGIN, project: PROJECT_NUMBER });
  const project = data.user.projectV2;
  const status = project.fields.nodes.find(
    (f) => f.__typename === "ProjectV2SingleSelectField" && f.name === "Status",
  );
  if (!status) throw new Error("El proyecto no expone un campo Status de selección única");
  cache.project = project.id;
  cache.field = status.id;
  cache.options = Object.fromEntries(status.options.map((o) => [o.name, o.id]));
  persist(cache);
  return cache;
}

/** Busca el ítem del proyecto para una issue (consulta específica, no volcado). */
function findItem(adapter, cache, number) {
  const [owner, name] = REPO.split("/");
  const data = runGraphql(adapter, ITEM_QUERY, { owner, name, number });
  const issue = data.repository?.issue;
  if (!issue) return null;
  const node = (issue.projectItems?.nodes ?? []).find((n) => n.project?.id === cache.project);
  const current = node
    ? node.fieldValues.nodes
        .map((v) => v.field && v.field.name === "Status" ? v.name : null)
        .filter(Boolean)[0] ?? null
    : null;
  return { id: node?.id ?? null, column: current, contentId: issue.id };
}

/** Añade la issue al Project y devuelve el id del ítem creado (#900b). */
function addItem(adapter, cache, contentId) {
  const data = runGraphql(adapter, ADD_MUTATION, { projectId: cache.project, contentId });
  return data.addProjectV2ItemById.item.id;
}

function moveItem(adapter, cache, itemId, key) {
  const column = STATUS_LABELS[key].column;
  const optionId = cache.options[column];
  if (!optionId) throw new Error(`El tablero no tiene columna «${column}»`);
  runGraphql(adapter, MOVE_MUTATION, {
    projectId: cache.project,
    itemId,
    fieldId: cache.field,
    optionId: String(optionId),
  });
}

export function enqueue(queue, entry) {
  const duplicate = queue.pending.find(
    (e) => e.issue === entry.issue && !e.done,
  );
  if (duplicate) {
    // Actualiza el objetivo de la entrada vigente; no acumula duplicados.
    duplicate.target = entry.target;
    duplicate.evidence = entry.evidence;
    duplicate.updatedAt = new Date().toISOString();
    return { queued: false, updated: true };
  }
  queue.pending.push({ ...entry, createdAt: new Date().toISOString() });
  return { queued: true, updated: false };
}

/**
 * Procesa la cola: verifica el estado canónico por REST, mueve el ítem,
 * confirma con read-after-write y despacha. Un fallo transitorio (no rate
 * limit) conserva la entrada y la pasada continúa con el resto (#900c).
 * Devuelve el resumen de la pasada.
 */
export function runOnce({ adapter, rest, queue, cache, max = 25 }) {
  const results = { moved: [], added: [], skipped: [], kept: [], errors: [], exhausted: false };
  let resolved;
  try {
    resolved = resolveField(adapter, cache);
  } catch (error) {
    if (error instanceof RateLimitExhausted) return { ...results, exhausted: true };
    throw error;
  }
  for (const entry of [...queue.pending]) {
    if (results.moved.length >= max) break;
    try {
      processQueueEntry({ adapter, rest, resolved, queue, entry, results });
    } catch (error) {
      if (error instanceof RateLimitExhausted) {
        results.exhausted = true;
        break; // corte ordenado: los pendientes permanecen en cola
      }
      results.errors.push({ issue: entry.issue, message: String(error.message || error) });
    }
  }
  return results;
}

/** Procesa una entrada de la cola; lanza cualquier error al llamador. */
function processQueueEntry({ adapter, rest, resolved, queue, entry, results }) {
  const canonical = tryStatusFromLabels(rest.getIssueLabels(entry.issue));
  if (canonical === null) {
    // M1: unknown ≠ valor. Sin estado canónico verificable el reconciliador
    // se abstiene de mover; la entrada queda en cola para reconciliación.
    results.skipped.push({ issue: entry.issue, reason: "sin estado canónico" });
    return;
  }
  if (canonical !== entry.target) {
    // La etiqueta canónica cambió tras encolar: la mutación sería obsoleta.
    // Conserva la entrada actualizada al estado canónico vigente.
    entry.target = canonical;
    results.skipped.push({ issue: entry.issue, canonical });
    return;
  }
  if (!STATUS_LABELS[entry.target].column) {
    // cancelado no tiene columna canónica: nada que sincronizar; se despacha
    // como no-op para no acumular trabajo imposible (#900a).
    queue.pending = queue.pending.filter((e) => e !== entry);
    results.skipped.push({ issue: entry.issue, reason: "sin columna canónica" });
    return;
  }
  const item = findItem(adapter, resolved, entry.issue);
  if (item === null) {
    results.skipped.push({ issue: entry.issue, reason: "issue no encontrada" });
    return;
  }
  if (item.id && item.column === STATUS_LABELS[entry.target].column) {
    // Read-after-write implícito: ya sincronizado (p. ej. por una pasada
    // interrumpida tras mutar pero antes de despachar).
    queue.pending = queue.pending.filter((e) => e !== entry);
    results.moved.push({ issue: entry.issue, column: item.column, confirmed: true });
    return;
  }
  // #900d: re-verificación canónica inmediatamente antes de mutar
  // (último-canónico-gana): una transición legítima concurrente JAMÁS se
  // sobrescribe; la entrada se re-alinea al canónico vigente.
  const fresh = tryStatusFromLabels(rest.getIssueLabels(entry.issue));
  if (fresh === null) {
    results.skipped.push({ issue: entry.issue, reason: "sin estado canónico" });
    return;
  }
  if (fresh !== entry.target) {
    entry.target = fresh;
    results.skipped.push({ issue: entry.issue, canonical: fresh });
    return;
  }
  if (!item.id) {
    // #900b: historia ausente del Project → incorporación automática,
    // colocación en su columna y confirmación por read-after-write.
    const itemId = addItem(adapter, resolved, item.contentId);
    moveItem(adapter, resolved, itemId, entry.target);
    const after = findItem(adapter, resolved, entry.issue);
    if (after?.column !== STATUS_LABELS[entry.target].column) {
      throw new Error(`read-after-write falló en #${entry.issue}`);
    }
    queue.pending = queue.pending.filter((e) => e !== entry);
    results.added.push({ issue: entry.issue, column: STATUS_LABELS[entry.target].column });
    return;
  }
  moveItem(adapter, resolved, item.id, entry.target);
  const after = findItem(adapter, resolved, entry.issue);
  if (after?.column !== STATUS_LABELS[entry.target].column) {
    throw new Error(`read-after-write falló en #${entry.issue}`);
  }
  queue.pending = queue.pending.filter((e) => e !== entry);
  results.moved.push({ issue: entry.issue, column: STATUS_LABELS[entry.target].column });
}

/**
 * Sincronización stateless (continuidad, PO 2026-12-13). Deriva el trabajo
 * pendiente comparando las etiquetas canónicas (REST) con la columna de cada
 * issue en el tablero (consulta específica por issue), sin depender de la
 * cola local: tras una interrupción, agotamiento de cuota o pérdida del
 * archivo de cola, `sync` reconstruye y aplica todo lo pendiente.
 * `listIssues()` devuelve [{number, labels}] de las issues ABIERTAS y
 * CERRADAS con etiqueta de estado (#900a). Un fallo transitorio en una issue
 * se registra y la pasada continúa (#900c).
 */
export function syncFromCanonical({ adapter, rest, cache, listIssues, max = 100 }) {
  const results = { moved: [], added: [], skipped: [], errors: [], exhausted: false, checked: 0 };
  let resolved;
  try {
    resolved = resolveField(adapter, cache);
  } catch (error) {
    if (error instanceof RateLimitExhausted) return { ...results, exhausted: true };
    throw error;
  }
  for (const issue of listIssues()) {
    if (results.moved.length >= max) break;
    try {
      processSyncIssue({ adapter, rest, resolved, issue, results });
    } catch (error) {
      if (error instanceof RateLimitExhausted) {
        results.exhausted = true;
        break; // corte ordenado; la siguiente ejecución reconvoca (stateless)
      }
      results.errors.push({ issue: issue.number, message: String(error.message || error) });
    }
  }
  return results;
}

/** Sincroniza una issue contra el tablero; lanza cualquier error al llamador. */
function processSyncIssue({ adapter, rest, resolved, issue, results }) {
  const canonical = tryStatusFromLabels(issue.labels ?? rest.getIssueLabels(issue.number));
  if (canonical === null) {
    results.skipped.push({ issue: issue.number, reason: "sin estado canónico" });
    return;
  }
  const expected = STATUS_LABELS[canonical].column;
  if (!expected) return; // cancelado: sin columna canónica
  const item = findItem(adapter, resolved, issue.number);
  if (item === null) {
    results.skipped.push({ issue: issue.number, reason: "issue no encontrada" });
    return;
  }
  if (item.id && item.column === expected) {
    results.checked += 1;
    return;
  }
  // #900d: re-verificación canónica inmediatamente antes de mutar
  // (último-canónico-gana): el listado puede traer una etiqueta que una
  // transición legítima concurrente ya sustituyó.
  const fresh = tryStatusFromLabels(rest.getIssueLabels(issue.number));
  if (fresh === null) {
    results.skipped.push({ issue: issue.number, reason: "sin estado canónico" });
    return;
  }
  if (fresh !== canonical) {
    results.skipped.push({ issue: issue.number, canonical: fresh });
    return;
  }
  if (!item.id) {
    // #900b: historia ausente del Project → incorporación automática con
    // colocación en su columna canónica y confirmación por read-after-write.
    const itemId = addItem(adapter, resolved, item.contentId);
    moveItem(adapter, resolved, itemId, canonical);
    const after = findItem(adapter, resolved, issue.number);
    if (after?.column !== expected) throw new Error(`read-after-write falló en #${issue.number}`);
    results.added.push({ issue: issue.number, column: expected });
    return;
  }
  moveItem(adapter, resolved, item.id, canonical);
  const after = findItem(adapter, resolved, issue.number);
  if (after?.column !== expected) throw new Error(`read-after-write falló en #${issue.number}`);
  results.moved.push({ issue: issue.number, column: expected });
}

/**
 * Verificación efectiva post-sync (#900e): relee el estado del tablero contra
 * las etiquetas canónicas vigentes y produce un informe legible por máquina.
 * Sin verificación completa no hay éxito: ante un rate limit `ok` es false
 * (fail-closed, nunca se afirma sincronización sin evidencia). Es sólo lectura,
 * así que por defecto cubre TODO el alcance; un `max` explícito que trunque el
 * recorrido también marca `ok: false` (un truncamiento silencioso afirmaría
 * éxito sin cobertura — dictamen de Testing del PR #902, hallazgo F1).
 * `listIssues()` se evalúa de nuevo: la etiqueta canónica pudo cambiar
 * legítimamente durante la propia pasada de sincronización.
 */
export function verifyFromCanonical({ adapter, rest, cache, listIssues, max = Number.POSITIVE_INFINITY }) {
  const report = { ok: true, checked: 0, drifts: [], truncated: false, exhausted: false };
  let resolved;
  try {
    resolved = resolveField(adapter, cache);
  } catch (error) {
    if (error instanceof RateLimitExhausted) {
      report.exhausted = true;
      report.ok = false;
      return report;
    }
    throw error;
  }
  for (const issue of listIssues()) {
    if (report.checked >= max) {
      report.truncated = true;
      report.ok = false;
      break;
    }
    try {
      const canonical = tryStatusFromLabels(issue.labels ?? rest.getIssueLabels(issue.number));
      if (canonical === null) continue; // sin estado: dominio de la auditoría, no del tablero
      const expected = STATUS_LABELS[canonical].column;
      if (!expected) continue; // cancelado: sin columna canónica
      const item = findItem(adapter, resolved, issue.number);
      report.checked += 1;
      const actual = item?.id ? item.column ?? "sin columna" : "sin ítem";
      if (actual !== expected) {
        report.ok = false;
        report.drifts.push({ issue: issue.number, canonical, expected, actual });
      }
    } catch (error) {
      if (error instanceof RateLimitExhausted) {
        report.exhausted = true;
        report.ok = false;
        return report;
      }
      throw error;
    }
  }
  return report;
}

/**
 * Listado para sync (#900a): issues ABIERTAS (paginación completa, como antes)
 * más CERRADAS con alguna etiqueta de estado con columna — consulta acotada
 * por etiqueta, nunca un volcado completo de cerradas. El caso #784: cerrada
 * con status:done que seguía en Testing porque el listado previo ignoraba
 * cerradas. `cancelado` se excluye porque no tiene columna canónica.
 */
export function listIssuesWithStatus(fetchPage = defaultFetchIssuesPage) {
  const issues = [];
  const seen = new Set();
  const push = (raw) => {
    if (!raw || raw.pull_request) return;
    if (seen.has(raw.number)) return; // cierre concurrente durante el listado
    seen.add(raw.number);
    issues.push({ number: raw.number, labels: raw.labels.map((l) => l.name), state: raw.state });
  };
  for (let page = 1; ; page += 1) {
    const batch = fetchPage(`repos/${REPO}/issues?state=open&per_page=100&page=${page}`);
    if (!batch.length) break;
    for (const raw of batch) push(raw);
  }
  for (const key of Object.keys(STATUS_LABELS)) {
    if (!STATUS_LABELS[key].column) continue;
    const label = encodeURIComponent(STATUS_LABELS[key].label);
    for (let page = 1; ; page += 1) {
      const batch = fetchPage(`repos/${REPO}/issues?state=closed&labels=${label}&per_page=100&page=${page}`);
      if (!batch.length) break;
      for (const raw of batch) push(raw);
    }
  }
  return issues;
}

function defaultFetchIssuesPage(restPath) {
  return JSON.parse(sh("gh", ["api", restPath]));
}

// ---- CLI -------------------------------------------------------------------

function usage(code = 1) {
  process.stderr.write(
    "uso: board-reconcile.mjs enqueue <n> --target <estado> --evidence \"...\" | run [--max n] | queue | divergences | sync [--max n]\n",
  );
  process.exit(code);
}

const realAdapter = {
  exec(cmd, args) {
    return sh(cmd, args);
  },
};

function isMain() {
  return process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
}

if (isMain()) main();

function main() {
const [, , command, ...rest] = process.argv;
const opts = { _: [] };
for (let i = 0; i < rest.length; i += 1) {
  const a = rest[i];
  if (a === "--target" || a === "--evidence" || a === "--max") opts[a.slice(2)] = rest[++i];
  else if (/^\d+$/.test(a)) opts.number = Number(a);
  else usage();
}

try {
  if (command === "queue") {
    const queue = loadQueue();
    console.log(JSON.stringify(queue.pending, null, 2));
  } else if (command === "enqueue") {
    if (!opts.number || !opts.target) usage();
    labelForKey(opts.target); // valida el estado
    const outcome = enqueueOnDisk({
      issue: opts.number,
      target: opts.target,
      evidence: opts.evidence || "",
      session: process.env.STORE_OS_SESSION || "unknown",
    });
    console.log(outcome.queued ? `encolada #${opts.number} → ${opts.target}` : `actualizada #${opts.number} → ${opts.target}`);
  } else if (command === "run") {
    const queue = loadQueue();
    const known = new Set(queue.pending.map((e) => e.issue));
    const cache = loadCache();
    const results = runOnce({
      adapter: realAdapter,
      rest: restGh,
      queue,
      cache,
      max: Number(opts.max || 25),
    });
    saveQueueMerged(queue, known);
    for (const m of results.moved) console.log(`movida #${m.issue} → ${m.column}${m.confirmed ? " (ya confirmada)" : ""}`);
    for (const a of results.added) console.log(`añadida al tablero #${a.issue} → ${a.column}`);
    for (const s of results.skipped) console.log(`omitida #${s.issue}: ${s.reason ?? `canónico ${s.canonical}`}`);
    for (const e of results.errors) {
      console.error(`error en #${e.issue}: ${e.message} (la siguiente corrida la reintenta)`);
    }
    if (results.exhausted) {
      console.error(`rate limit de GraphQL alcanzado; ${queue.pending.length} pendientes conservadas para la siguiente ejecución`);
    }
    console.log(`cola restante: ${queue.pending.length}`);
  } else if (command === "sync") {
    // Recuperación stateless: no depende de la cola local. Cobertura de
    // abiertas y cerradas (#900a) con incorporación de ausentes (#900b).
    const cache = loadCache();
    const max = Number(opts.max || 100); // tope de MUTACIONES por pasada; la verificación es sólo lectura y no lo hereda
    const results = syncFromCanonical({
      adapter: realAdapter,
      rest: restGh,
      cache,
      listIssues: listIssuesWithStatus,
      max,
    });
    saveCache(cache);
    for (const m of results.moved) console.log(`movida #${m.issue} → ${m.column}`);
    for (const a of results.added) console.log(`añadida al tablero #${a.issue} → ${a.column}`);
    for (const sk of results.skipped) console.log(`omitida #${sk.issue}: ${sk.reason ?? sk.canonical}`);
    for (const e of results.errors) {
      console.error(`error en #${e.issue}: ${e.message} (la siguiente corrida de sync la reintenta)`);
    }
    console.log(`ya sincronizadas: ${results.checked}`);
    if (results.exhausted) {
      console.error("rate limit de GraphQL alcanzado; la siguiente ejecución de sync reconvoca el pendiente (stateless)");
    }
    // #900e: verificación efectiva con relectura contra las etiquetas
    // canónicas VIGENTES (re-lista: pudieron cambiar durante la pasada).
    const verification = verifyFromCanonical({
      adapter: realAdapter,
      rest: restGh,
      cache,
      listIssues: listIssuesWithStatus,
      ...(opts.max !== undefined ? { max: Number(opts.max) } : {}),
    });
    const report = {
      moved: results.moved,
      added: results.added,
      skipped: results.skipped,
      errors: results.errors,
      exhausted: results.exhausted || verification.exhausted,
      verification: {
        ok: verification.ok,
        checked: verification.checked,
        truncated: verification.truncated,
        drifts: verification.drifts,
      },
    };
    console.log(`report ${JSON.stringify(report)}`);
    for (const d of verification.drifts) {
      console.error(`deriva #${d.issue}: etiqueta ${d.canonical} → columna esperada «${d.expected}», tablero «${d.actual}»`);
    }
    if (verification.exhausted) {
      console.error("rate limit durante la verificación; la siguiente corrida re-verifica (sin éxito afirmado)");
    }
    if (verification.truncated) {
      console.error(`verificación truncada por --max: sólo ${verification.checked} comprobadas; no se afirma éxito`);
    }
    if (!verification.ok) process.exitCode = 2; // fail-closed: la deriva residual no pasa como éxito
  } else if (command === "divergences") {
    // Comparación puntual: sólo las issues en cola, nunca un volcado completo.
    const cache = loadCache();
    if (!cache.field) {
      console.error("sin cache de proyecto: corre `run` una vez con GraphQL disponible");
      process.exit(2);
    }
    resolveField(realAdapter, cache);
    const queue = loadQueue();
    for (const entry of queue.pending) {
      const canonical = tryStatusFromLabels(restGh.getIssueLabels(entry.issue));
      const item = findItem(realAdapter, cache, entry.issue);
      const expected = canonical && STATUS_LABELS[canonical].column;
      console.log(
        `#${entry.issue}: etiqueta=${canonical ?? "sin estado"} tablero=${item?.column ?? "sin ítem"}${expected && item?.column !== expected ? " DIVERGENCIA" : ""}`,
      );
    }
  } else {
    usage();
  }
} catch (error) {
  if (error instanceof RateLimitExhausted) {
    process.stderr.write(`agotado: ${error.message}\n`);
    process.exit(0); // los pendientes ya quedaron persistidos
  }
  throw error;
}
}
