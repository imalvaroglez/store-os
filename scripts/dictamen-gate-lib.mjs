// Compuerta de dictámenes por rango de integración (#931, PO 2026-12-21).
// Dado el conjunto de commits entre release/last y el candidato, toda issue
// ABIERTA con etiqueta fin:F2/fin:F3 referenciada en el rango exige sus
// dictámenes vigentes (Integridad Financiera + Testing) en comentarios que
// citen un SHA. Falla cerrado: una issue del rango sin datos obtenibles
// bloquea. NO mira etiquetas de estado (cambiarlas no elude la compuerta).
import {
  commentHasFinancialDictamen,
  commentHasTestingDictamen,
  issueRequiresFinancialDictamen,
} from "./dictamen-evidence.mjs";

export function issueRefsInMessages(commits) {
  const refs = [];
  const seen = new Set();
  for (const commit of commits ?? []) {
    const message = String(commit?.message ?? "");
    for (const m of message.matchAll(/#(\d+)/g)) {
      const number = Number(m[1]);
      if (!seen.has(number)) {
        seen.add(number);
        refs.push(number);
      }
    }
  }
  return refs;
}

// Misma regla que el guard de contenido de la ventana: los cambios en docs/
// y *.md no constituyen contenido liberable. Una mención a una issue en un
// commit sólo-documental (p. ej. los casos de prueba del orquestador en
// docs/delivery) NO convierte a esa issue en contenido del rango. Archivos
// desconocidos se tratan como contenido (fail-closed).
function isDocsOnlyPath(path) {
  return String(path ?? "").startsWith("docs/") || String(path ?? "").endsWith(".md");
}

function mentionCarriesContent(commitsMentioning) {
  if (!Array.isArray(commitsMentioning) || commitsMentioning.length === 0) return true;
  return commitsMentioning.some((commit) => {
    const files = commit?.files;
    if (!Array.isArray(files)) return true; // desconocido → contenido
    return files.some((f) => !isDocsOnlyPath(f));
  });
}

export function evaluateDictamenGate({ commits, issuesById, commentsByIssue, baseCommittedAt = undefined }) {
  // Índice de menciones: issue → commits del rango que la mencionan, con la
  // bandera de si la mención aparece en el SUBJECT (convención del repo: el
  // commit que lleva el contenido de una historia la nombra en el subject)
  // o sólo en el cuerpo (menciones contextuales, p. ej. barreras vecinas).
  const mentions = new Map();
  for (const commit of commits ?? []) {
    const message = String(commit?.message ?? "");
    const subject = message.split("\n", 1)[0] ?? "";
    for (const m of message.matchAll(/#(\d+)/g)) {
      const number = Number(m[1]);
      if (!mentions.has(number)) mentions.set(number, []);
      mentions.get(number).push({ commit, inSubject: subject.includes(`#${number}`) });
    }
  }

  const gated = [];
  for (const [number, mentioning] of mentions) {
    const issue = issuesById?.[number];
    if (!issue) {
      // Fail-closed: no pudimos acreditar la naturaleza de un cambio del rango.
      gated.push({ number, missing: ["obtención-de-issue (fail-closed)"] });
      continue;
    }
    if (issue.pull_request) continue;
    const subjectMentions = mentioning.filter((m) => m.inSubject);
    // Sin mención en subject NO hay contenido propio en el rango (cero
    // menciones no es "archivos desconocidos": es ausencia de declaración).
    const contentMention = subjectMentions.length > 0 && mentionCarriesContent(subjectMentions.map((m) => m.commit));
    const anyContentMention = mentionCarriesContent(mentioning.map((m) => m.commit));
    if (issue.state !== "open") {
      // #931: cerrar una historia no omite su contenido ("no cerrar historias
      // sin verificación"). Un cierre posterior al corte exige evidencia sólo
      // si un commit del rango lleva su contenido nombrándola en el subject;
      // menciones contextuales en el cuerpo (barreras vecinas, casos de
      // prueba) sobre una historia ya publicada no son contenido del rango.
      const closedAt = issue.closed_at ? Date.parse(issue.closed_at) : Number.NaN;
      const cutoff = baseCommittedAt ? Date.parse(baseCommittedAt) : Number.NaN;
      const closedBeforeCutoff = Number.isFinite(closedAt) && Number.isFinite(cutoff) && closedAt < cutoff;
      if (closedBeforeCutoff || !contentMention) continue;
    } else if (!anyContentMention) {
      // Issue abierta: cualquier mención en commit portador de contenido la
      // pone en el rango; menciones sólo-documentales no (regla del guard).
      continue;
    }
    // La API REST entrega etiquetas como objetos {name}; en pruebas llegan
    // como cadenas. Normalizar antes de clasificar (bug de integración #931).
    const labelNames = (issue.labels ?? [])
      .map((l) => (typeof l === "string" ? l : l?.name))
      .filter(Boolean);
    if (!issueRequiresFinancialDictamen(labelNames)) continue;
    const comments = commentsByIssue?.[number] ?? [];
    const missing = [];
    if (!comments.some(commentHasFinancialDictamen)) missing.push("Integridad Financiera");
    if (!comments.some(commentHasTestingDictamen)) missing.push("Testing");
    if (missing.length) gated.push({ number, missing });
  }
  // Orden estable por número para salidas deterministas.
  gated.sort((a, b) => a.number - b.number);
  return { eligible: gated.length === 0, gated };
}
