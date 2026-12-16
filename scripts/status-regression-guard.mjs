#!/usr/bin/env node
// CLI del detector de regresiones de historias aprobadas (#854). REST puro,
// sin GraphQL, con el token nativo del repositorio; lectura únicamente.
//
//   node scripts/status-regression-guard.mjs audit [--hours 24] [--since ISO]
//
// Fail-closed: cualquier pérdida de status:por-liberar en la ventana sin
// comentario de devolución posterior (y sin restauración vigente) imprime el
// listado por stderr y sale con código 2 para pintar el workflow en rojo.

import { execFileSync } from "node:child_process";
import { auditApprovedRegressions } from "./status-regression-guard-lib.mjs";

const REPO = process.env.STORE_OS_REPO || "imalvaroglez/store-os";

function ghApi(endpoint) {
  const out = execFileSync("gh", ["api", endpoint], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  return out.trim() ? JSON.parse(out) : [];
}

function usage(code = 1) {
  process.stderr.write(
    "uso: status-regression-guard.mjs audit [--hours <h>] [--since <ISO>]\n",
  );
  process.exit(code);
}

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const opts = { hours: 24 };
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === "--hours") opts.hours = Number(rest[++i]);
    else if (a === "--since") opts.since = rest[++i];
    else usage();
  }
  if (!opts.since) {
    opts.since = new Date(Date.now() - opts.hours * 3600_000).toISOString();
  }
  return { cmd, opts };
}

/** Eventos de una issue normalizados (label.name → labelName). */
function listEvents(number) {
  const events = [];
  let page = 1;
  for (;;) {
    const batch = ghApi(
      `repos/${REPO}/issues/${number}/events?per_page=100&page=${page}`,
    );
    if (!batch.length) break;
    for (const e of batch) {
      events.push({
        event: e.event,
        labelName: e.label ? e.label.name : undefined,
        created_at: e.created_at,
      });
    }
    page += 1;
  }
  return events;
}

function cmdAudit(opts) {
  // Sólo issues abiertas sin PR; la regresión operativa vive en abiertas.
  const issues = [];
  let page = 1;
  for (;;) {
    const batch = ghApi(`repos/${REPO}/issues?state=open&per_page=100&page=${page}`);
    if (!batch.length) break;
    for (const issue of batch) {
      if (issue.pull_request) continue;
      const labels = issue.labels.map((l) => l.name);
      if (labels.includes("status:por-liberar")) continue; // vigente: sin fetch
      issues.push({
        number: issue.number,
        labels,
        events: listEvents(issue.number),
      });
    }
    page += 1;
  }
  const { audited, alerts } = auditApprovedRegressions({ issues, since: opts.since });
  if (alerts.length) {
    for (const a of alerts) {
      process.stderr.write(
        `#${a.number}: status:por-liberar perdido ${a.unlabeledAt} sin comentario de devolución posterior ni restauración vigente\n`,
      );
    }
    process.exitCode = 2;
  } else {
    console.log(`OK: ${audited} issues abiertas sin regresiones de historias aprobadas (desde ${opts.since})`);
  }
}

const { cmd, opts } = parseArgs(process.argv.slice(2));
if (cmd === "audit") cmdAudit(opts);
else usage();
