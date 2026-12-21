#!/usr/bin/env node
// CLI de estados operativos vía REST (PO, 2026-12-12). Sin GraphQL.
//
//   node scripts/issue-status.mjs get 632
//   node scripts/issue-status.mjs set 632 --to por-liberar --from testing
//   node scripts/issue-status.mjs audit                     # issues con 0 o >1 estados
//   node scripts/issue-status.mjs labels --ensure           # crea las etiquetas del contrato
//
// Las transiciones usan la sustitución idempotente de issue-status-lib.mjs
// (preserva el resto de las etiquetas, read-after-write, sin regresiones).

import { execFileSync } from "node:child_process";
import { enqueueOnDisk } from "./board-reconcile.mjs";
import {
  STATUS_LABELS,
  planLabelRepair,
  setIssueStatus,
  statusFromLabels,
  tryStatusFromLabels,
  StatusError,
} from "./issue-status-lib.mjs";

const REPO = process.env.STORE_OS_REPO || "imalvaroglez/store-os";

function ghApi(endpoint, method = "GET", body) {
  const args = ["api", endpoint, "-X", method];
  if (body !== undefined) args.push("--input", "-");
  const out = execFileSync("gh", args, {
    encoding: "utf8",
    input: body === undefined ? "" : JSON.stringify(body),
    maxBuffer: 32 * 1024 * 1024,
  });
  return out.trim() ? JSON.parse(out) : {};
}

const gh = {
  getIssueLabels: (number) => ghApi(`repos/${REPO}/issues/${number}`).labels.map((l) => l.name),
  replaceLabels: (number, names) => ghApi(`repos/${REPO}/issues/${number}/labels`, "PUT", names),
};

function usage(code = 1) {
  process.stderr.write(
    "uso: issue-status.mjs get <n> | set <n> --to <estado> [--from <estado>] [--initial] [--evidence \"...\"] | audit [--all] | labels --ensure\n",
  );
  process.exit(code);
}

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const opts = { _: [] };
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === "--to" || a === "--from" || a === "--evidence") opts[a.slice(2)] = rest[++i];
    else if (a === "--initial" || a === "--all" || a === "--ensure") opts[a.slice(2)] = true;
    else if (/^\d+$/.test(a)) opts.number = Number(a);
    else usage();
  }
  return { cmd, opts };
}

function cmdGet(number) {
  const labels = gh.getIssueLabels(number);
  const status = tryStatusFromLabels(labels);
  console.log(status ?? "SIN-ESTADO");
  if (!status) process.exitCode = 2;
}

/**
 * Aplica la transición canónica y encola la sincronización del tablero (#900).
 * El encolado (misma cola del reconciliador único) es best-effort: un fallo de
 * cola JAMÁS convierte una transición aplicada en fallo; se avisa por stderr y
 * la deriva pendiente la corrige la siguiente corrida de `board-reconcile sync`
 * o `run`. Funciona en modo REST-degradado: encolar no usa GraphQL.
 */
export async function applyTransition({
  gh,
  number,
  to,
  from,
  allowInitial,
  evidence,
  session,
  enqueue = enqueueOnDisk,
}) {
  const result = await setIssueStatus({ gh, number, to, from, allowInitial });
  let board;
  if (result.changed) {
    try {
      board = enqueue({
        issue: number,
        target: to,
        evidence: evidence || "",
        session: session || process.env.STORE_OS_SESSION || "issue-status",
      });
    } catch (error) {
      board = { error: `no se pudo encolar la sincronización del tablero: ${error.message}` };
    }
  }
  return { result, board };
}

async function cmdSet(number, opts) {
  if (!opts.to) usage();
  const { result, board } = await applyTransition({
    gh,
    number,
    to: opts.to,
    from: opts.from,
    allowInitial: Boolean(opts.initial),
    evidence: opts.evidence,
  });
  console.log(
    `#${number}: ${result.from ?? "(sin estado)"} → ${result.to}${result.changed ? "" : " (sin cambios, ya vigente)"}`,
  );
  if (board?.queued || board?.updated) {
    console.log(`tablero: ${board.queued ? "encolada" : "actualizada"} para la siguiente corrida del reconciliador`);
  }
  if (board?.error) {
    process.stderr.write(
      `aviso: transición aplicada, pero ${board.error}; la siguiente corrida de board-reconcile sync/run corrige la deriva\n`,
    );
  }
}

function cmdAudit(opts) {
  const state = opts.all ? "all" : "open";
  // paginación completa: los volcados son de auditoría puntual, no rutina.
  const bad = [];
  let page = 1;
  for (;;) {
    const batch = ghApi(`repos/${REPO}/issues?state=${state}&per_page=100&page=${page}`);
    if (!batch.length) break;
    for (const issue of batch) {
      if (issue.pull_request) continue;
      try {
        statusFromLabels(issue.labels.map((l) => l.name));
      } catch (error) {
        bad.push({ number: issue.number, reason: error.code });
      }
    }
    page += 1;
  }
  if (bad.length) {
    for (const b of bad) console.error(`#${b.number}: ${b.reason}`);
    process.exitCode = 2;
  } else {
    console.log("OK: todas las issues tienen exactamente una etiqueta de estado");
  }
}

function cmdLabels() {
  const existing = new Map(
    ghApi(`repos/${REPO}/labels?per_page=100`).map((l) => [l.name, l]),
  );
  for (const def of Object.values(STATUS_LABELS)) {
    const current = existing.get(def.label);
    const plan = planLabelRepair(current, def);
    if (plan === "keep") {
      console.log(`= ${def.label}`);
      continue;
    }
    if (plan === "repair") {
      ghApi(`repos/${REPO}/labels/${encodeURIComponent(def.label)}`, "PATCH", {
          color: def.color,
          description: def.description,
        });
        const check = ghApi(`repos/${REPO}/labels/${encodeURIComponent(def.label)}`);
        if (check.color !== def.color || check.description !== def.description) {
          throw new Error(`read-after-write falló reparando ${def.label}`);
        }
        console.log(`~ ${def.label} (color/descripción reparados)`);
      continue;
    }
    ghApi(`repos/${REPO}/labels`, "POST", {
      name: def.label,
      color: def.color,
      description: def.description,
    });
    const check = ghApi(`repos/${REPO}/labels/${encodeURIComponent(def.label)}`);
    if (check.name !== def.label) throw new Error(`read-after-write falló para ${def.label}`);
    console.log(`+ ${def.label}`);
  }
}

// Igual que board-reconcile.mjs: el despacho CLI sólo corre cuando el archivo
// es el proceso principal; importarlo (p. ej. desde pruebas) es inofensivo.
function isMain() {
  return process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
}

if (isMain()) await main();

async function main() {
  const { cmd, opts } = parseArgs(process.argv.slice(2));
  try {
    if (cmd === "get" && opts.number) cmdGet(opts.number);
    else if (cmd === "set" && opts.number) await cmdSet(opts.number, opts);
    else if (cmd === "audit") cmdAudit(opts);
    else if (cmd === "labels" && opts.ensure) cmdLabels();
    else usage();
  } catch (error) {
    if (error instanceof StatusError) {
      process.stderr.write(`${error.code}: ${error.message}\n`);
      process.exit(3);
    }
    throw error;
  }
}
