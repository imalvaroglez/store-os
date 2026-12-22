#!/usr/bin/env node
// Compuerta de dictámenes por rango para producción (#931, PO 2026-12-21).
//
// Verifica que todo contenido fin:F2/fin:F3 integrado en el rango
// `base...head` tenga dictámenes vigentes en su issue (Integridad Financiera
// + Testing, en comentarios que citen un SHA). Es independiente de las
// etiquetas de estado: moverlas no elude la compuerta. Falla cerrado ante
// cualquier error de obtención: un rango que no se puede auditar no se
// libera. La vía Sev-1 autorizada se preserva: quien la invoque omite este
// paso por sus entradas propias (sev1_reuse_ci / sev1_reuse_tree, #885).
//
//   node scripts/release-dictamen-gate.mjs --head <sha40> [--base <sha40>] [--json]
//
// exit 0 → elegible · exit 2 → bloqueado · exit 1 → falla de obtención
import { execFileSync } from "node:child_process";
import { evaluateDictamenGate, issueRefsInMessages } from "./dictamen-gate-lib.mjs";
import { isValidCandidateSha } from "./dictamen-evidence.mjs";

const REPO = process.env.STORE_OS_REPO || "imalvaroglez/store-os";

function ghApi(endpoint) {
  const out = execFileSync("gh", ["api", endpoint, "-X", "GET"], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  return out.trim() ? JSON.parse(out) : {};
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--head" || a === "--base" || a === "--repo") opts[a.slice(2)] = argv[++i];
    else if (a === "--json") opts.json = true;
    else {
      process.stderr.write("uso: release-dictamen-gate.mjs --head <sha40> [--base <sha40>] [--json]\n");
      process.exit(1);
    }
  }
  return opts;
}

function resolveBase(explicit) {
  if (explicit) return explicit;
  const ref = ghApi(`repos/${REPO}/git/ref/tags/release/last`);
  const sha = ref?.object?.sha;
  if (!isValidCandidateSha(sha)) {
    throw new Error("no pude resolver release/last (--base ausente y tag inexistente)");
  }
  return sha;
}

function fetchIssueWithComments(number) {
  const issue = ghApi(`repos/${REPO}/issues/${number}`);
  const bodies = [];
  let page = 1;
  for (;;) {
    const batch = ghApi(`repos/${REPO}/issues/${number}/comments?per_page=100&page=${page}`);
    if (!Array.isArray(batch) || batch.length === 0) break;
    for (const c of batch) bodies.push(String(c.body ?? ""));
    if (batch.length < 100) break;
    page += 1;
  }
  return { issue, bodies };
}

const opts = parseArgs(process.argv.slice(2));
try {
  if (!isValidCandidateSha(opts.head)) {
    process.stderr.write("FALLO: --head debe ser un SHA de 40 hex.\n");
    process.exit(1);
  }
  const base = resolveBase(opts.base);
  const comparison = ghApi(`repos/${REPO}/compare/${base}...${opts.head}`);
  // Fail-closed (#936 revisión): la compare API trunca a 250 commits; un
  // rango truncado no se puede auditar completo. Y si release/last no es
  // ancestro del candidato (tag movido), el rango vacío no audita nada.
  if ((comparison?.total_commits ?? 0) > (comparison?.commits?.length ?? 0)) {
    process.stderr.write(`FALLO DE COMPUERTA (fail-closed): el rango ${base.slice(0, 8)}...${opts.head.slice(0, 8)} tiene ${comparison.total_commits} commits y la API truncó la lista; no se puede auditar completo.\n`);
    process.exit(1);
  }
  const mergeBase = comparison?.merge_base_commit?.sha;
  if (mergeBase && mergeBase !== base) {
    process.stderr.write(`FALLO DE COMPUERTA (fail-closed): release/last (${base.slice(0, 8)}) no es ancestro del candidato (merge-base ${mergeBase.slice(0, 8)}); rango inválido.\n`);
    process.exit(1);
  }
  const baseCommittedAt = comparison?.base_commit?.commit?.committer?.date;
  const commits = (comparison?.commits ?? []).map((c) => ({ sha: c.sha, message: c.commit?.message ?? "" }));

  // Archivos por commit que menciona issues: distingue contenido real de una
  // mención sólo-documental (p. ej. casos de prueba del orquestador en
  // docs/delivery). Si no se pueden obtener los archivos, el commit se trata
  // como portador de contenido (fail-closed).
  for (const sha of new Set(commits.filter((c) => /#\d+/.test(c.message)).map((c) => c.sha))) {
    try {
      const detail = ghApi(`repos/${REPO}/commits/${sha}`);
      const commit = commits.find((c) => c.sha === sha);
      if (commit) commit.files = (detail?.files ?? []).map((f) => f.filename);
    } catch (error) {
      process.stderr.write(`advertencia: archivos de ${sha.slice(0, 8)} no obtenibles (${error.message}); se trata como portador de contenido.\n`);
    }
  }

  const issuesById = {};
  const commentsByIssue = {};
  for (const number of issueRefsInMessages(commits)) {
    try {
      const { issue, bodies } = fetchIssueWithComments(number);
      issuesById[number] = issue;
      commentsByIssue[number] = bodies;
    } catch (error) {
      // Fail-closed: una issue del rango que no se puede auditar bloquea.
      process.stderr.write(`advertencia: #${number} no se pudo obtener (${error.message}); se trata como sin acreditar.\n`);
    }
  }

  const result = evaluateDictamenGate({ commits, issuesById, commentsByIssue, baseCommittedAt });
  const payload = {
    eligible: result.eligible,
    base,
    head: opts.head,
    commits: commits.length,
    gated: result.gated,
  };
  if (opts.json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  if (result.eligible) {
    process.stderr.write(
      `compuerta de dictámenes ✔ — rango ${base.slice(0, 8)}..${opts.head.slice(0, 8)} (${commits.length} commits) sin contenido fin:F2/F3 sin acreditar.\n`,
    );
    process.exit(0);
  }
  process.stderr.write(
    `COMPUERTA DE DICTÁMENES BLOQUEA el rango ${base.slice(0, 8)}..${opts.head.slice(0, 8)} (issue #931):\n` +
      result.gated.map((g) => `  #${g.number}: falta ${g.missing.join(", ")}`).join("\n") +
      "\nAcredita los dictámenes exigidos en cada issue antes de liberar este contenido.\n",
  );
  process.exit(2);
} catch (error) {
  // Fail-closed: cualquier falla de obtención impide la liberación.
  process.stderr.write(`FALLO DE COMPUERTA (fail-closed): ${error.message}\n`);
  process.exit(1);
}
