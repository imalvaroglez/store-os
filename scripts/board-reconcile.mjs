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
// - Cola persistente en ~/.local/share/store-os/board-queue.json.
// - Antes de cada movimiento verifica el estado canónico (etiqueta REST).
// - Reutiliza IDs de proyecto/ítems (cache en ~/.local/share/store-os/board-cache.json).
// - Consultas incrementales: nunca volcados completos recurrentes.
// - Read-after-write en cada mutación y despacho al confirmar.
// - Ante un rate limit REAL de GraphQL: conserva los pendientes y termina
//   ordenadamente (sin temporizadores ni ciclos de reintento). No confía en
//   la lectura de rate_limit: el agotamiento real se detecta en la operación.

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

// Escritura atómica por rename POSIX: un lector concurrente (p. ej. `queue`
// mientras otro proceso encola) nunca observa un archivo a medio escribir.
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

function saveQueue(queue) {
  writeJsonAtomic(QUEUE_PATH, queue);
}

/**
 * Guarda la cola preservando entradas ajenas añadidas al archivo durante la
 * operación (#900c/d: enqueues concurrentes desde issue-status o de otra
 * sesión durante un `run`; sin entradas perdidas).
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
      ...Object.entries(variables).flatMap(([key, value]) => ["-F", `${key}=${value}`]),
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
  const node = (data.repository?.issue?.projectItems?.nodes ?? []).find(
    (n) => n.project?.id === cache.project,
  );
  if (!node) return null;
  const current = node.fieldValues.nodes
    .map((v) => v.field && v.field.name === "Status" ? v.name : null)
    .filter(Boolean)[0] ?? null;
  return { id: node.id, column: current };
}

function moveItem(adapter, cache, itemId, key) {
  const column = STATUS_LABELS[key].column;
  const optionId = cache.options[column];
  if (!optionId) throw new Error(`El tablero no tiene columna «${column}»`);
  runGraphql(adapter, MOVE_MUTATION, {
    projectId: cache.project,
    itemId,
    fieldId: cache.field,
    optionId,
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
 * confirma con read-after-write y despacha. Devuelve el resumen de la pasada.
 */
export function runOnce({ adapter, rest, queue, cache, max = 25 }) {
  const results = { moved: [], skipped: [], kept: [], exhausted: false };
  let resolved;
  try {
    resolved = resolveField(adapter, cache);
  } catch (error) {
    if (error instanceof RateLimitExhausted) return { ...results, exhausted: true };
    throw error;
  }
  for (const entry of [...queue.pending]) {
    if (results.moved.length >= max) break;
    const canonical = tryStatusFromLabels(rest.getIssueLabels(entry.issue));
    if (canonical === null) {
      // M1: unknown ≠ valor. Sin estado canónico verificable el reconciliador
      // se abstiene de mover; la entrada queda en cola para reconciliación.
      results.skipped.push({ issue: entry.issue, reason: "sin estado canónico" });
      continue;
    }
    if (canonical !== entry.target) {
      // La etiqueta canónica cambió tras encolar: la mutación sería obsoleta.
      // Conserva la entrada actualizada al estado canónico vigente.
      entry.target = canonical;
      results.skipped.push({ issue: entry.issue, canonical });
      continue;
    }
    let item;
    try {
      item = findItem(adapter, resolved, entry.issue);
    } catch (error) {
      if (error instanceof RateLimitExhausted) {
        results.exhausted = true;
        break;
      }
      throw error;
    }
    if (!item) {
      results.skipped.push({ issue: entry.issue, reason: "sin ítem en el tablero" });
      continue;
    }
    if (item.column === STATUS_LABELS[entry.target].column) {
      // Read-after-write implícito: ya sincronizado (p. ej. por una pasada
      // interrumpida tras mutar pero antes de despachar).
      queue.pending = queue.pending.filter((e) => e !== entry);
      results.moved.push({ issue: entry.issue, column: item.column, confirmed: true });
      continue;
    }
    try {
      moveItem(adapter, resolved, item.id, entry.target);
      const after = findItem(adapter, resolved, entry.issue);
      if (after?.column !== STATUS_LABELS[entry.target].column) {
        throw new Error(`read-after-write falló en #${entry.issue}`);
      }
    } catch (error) {
      if (error instanceof RateLimitExhausted) {
        results.exhausted = true;
        break;
      }
      throw error;
    }
    queue.pending = queue.pending.filter((e) => e !== entry);
    results.moved.push({ issue: entry.issue, column: STATUS_LABELS[entry.target].column });
  }
  return results;
}

/**
 * Sincronización stateless (continuidad, PO 2026-12-13). Deriva el trabajo
 * pendiente comparando las etiquetas canónicas (REST) con la columna de cada
 * issue en el tablero (consulta específica por issue), sin depender de la
 * cola local: tras una interrupción, agotamiento de cuota o pérdida del
 * archivo de cola, `sync` reconstruye y aplica todo lo pendiente.
 * `listIssues()` devuelve [{number, labels}] de las issues ABIERTAS.
 */
export function syncFromCanonical({ adapter, rest, cache, listIssues, max = 100 }) {
  const results = { moved: [], skipped: [], exhausted: false, checked: 0 };
  let resolved;
  try {
    resolved = resolveField(adapter, cache);
  } catch (error) {
    if (error instanceof RateLimitExhausted) return { ...results, exhausted: true };
    throw error;
  }
  for (const issue of listIssues()) {
    if (results.moved.length >= max) break;
    const canonical = tryStatusFromLabels(issue.labels ?? rest.getIssueLabels(issue.number));
    if (canonical === null) {
      results.skipped.push({ issue: issue.number, reason: "sin estado canónico" });
      continue;
    }
    const expected = STATUS_LABELS[canonical].column;
    if (!expected) continue; // cancelado: sin columna canónica
    let item;
    try {
      item = findItem(adapter, resolved, issue.number);
    } catch (error) {
      if (error instanceof RateLimitExhausted) { results.exhausted = true; break; }
      throw error;
    }
    if (!item) {
      results.skipped.push({ issue: issue.number, reason: "sin ítem en el tablero" });
      continue;
    }
    if (item.column === expected) { results.checked += 1; continue; }
    try {
      moveItem(adapter, resolved, item.id, canonical);
      const after = findItem(adapter, resolved, issue.number);
      if (after?.column !== expected) throw new Error(`read-after-write falló en #${issue.number}`);
    } catch (error) {
      if (error instanceof RateLimitExhausted) { results.exhausted = true; break; }
      throw error;
    }
    results.moved.push({ issue: issue.number, column: expected });
  }
  return results;
}

function listOpenIssues() {
  const issues = [];
  for (let page = 1; ; page += 1) {
    const batch = JSON.parse(sh("gh", ["api", `repos/${REPO}/issues?state=open&per_page=100&page=${page}`]));
    if (!batch.length) break;
    for (const issue of batch) {
      if (issue.pull_request) continue;
      issues.push({ number: issue.number, labels: issue.labels.map((l) => l.name) });
    }
  }
  return issues;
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
    const queue = loadQueue();
    const outcome = enqueue(queue, {
      issue: opts.number,
      target: opts.target,
      evidence: opts.evidence || "",
      session: process.env.STORE_OS_SESSION || "unknown",
    });
    saveQueue(queue);
    console.log(outcome.queued ? `encolada #${opts.number} → ${opts.target}` : `actualizada #${opts.number} → ${opts.target}`);
  } else if (command === "run") {
    const queue = loadQueue();
    const cache = loadCache();
    const results = runOnce({
      adapter: realAdapter,
      rest: restGh,
      queue,
      cache,
      max: Number(opts.max || 25),
    });
    saveQueue(queue);
    for (const m of results.moved) console.log(`movida #${m.issue} → ${m.column}${m.confirmed ? " (ya confirmada)" : ""}`);
    for (const s of results.skipped) console.log(`omitida #${s.issue}: ${s.reason ?? `canónico ${s.canonical}`}`);
    if (results.exhausted) {
      console.error(`rate limit de GraphQL alcanzado; ${queue.pending.length} pendientes conservadas para la siguiente ejecución`);
    }
    console.log(`cola restante: ${queue.pending.length}`);
  } else if (command === "sync") {
    // Recuperación stateless: no depende de la cola local.
    const cache = loadCache();
    const results = syncFromCanonical({
      adapter: realAdapter,
      rest: restGh,
      cache,
      listIssues: listOpenIssues,
      max: Number(opts.max || 100),
    });
    saveCache(cache);
    for (const m of results.moved) console.log(`movida #${m.issue} → ${m.column}`);
    for (const sk of results.skipped) console.log(`omitida #${sk.issue}: ${sk.reason ?? sk.canonical}`);
    console.log(`ya sincronizadas: ${results.checked}`);
    if (results.exhausted) console.error("rate limit de GraphQL alcanzado; la siguiente ejecución de sync reconvoca el pendiente (stateless)");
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
