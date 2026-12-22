// Evidencia de dictámenes para las compuertas de #931 (PO, 2026-12-21).
// Un dictamen acredita cuando su comentario contiene la frase canónica, un
// veredicto afirmativo (APTO/APROBADO) sin veredicto negativo (NO APTO), y un
// SHA de 40 hex. Para la promoción a por-liberar el SHA citado debe ser
// exactamente el del candidato; para la compuerta de despliegue basta que el
// comentario acredite con algún SHA (la aplicación al árbol de release la
// verifica Release por identidad/delta de árbol). Sin GraphQL, sin red aquí.

const SHA_40_RE = /\b[0-9a-f]{40}\b/i;
const SHA_40_EXACT_RE = /^[0-9a-f]{40}$/;
const FINANCIAL_DICTAMEN_RE = /integridad\s+financiera/i;
const TESTING_DICTAMEN_RE = /dictamen\s+de\s+testing|dictamen\s+testing|testing\s+independiente/i;
const VERDICT_POSITIVE_RE = /\bapto\b|\baprobado\b/i;
const VERDICT_NEGATIVE_RE = /\bno apto\b/i;
const FIN_PROMOTION_LABELS = ["fin:F2", "fin:F3"];

export function isValidCandidateSha(sha) {
  return typeof sha === "string" && SHA_40_EXACT_RE.test(sha);
}

export function commentCitesAnySha(text) {
  return SHA_40_RE.test(String(text ?? ""));
}

// Polaridad: un comentario que informa un dictamen NO APTO, o que dice que un
// dictamen está pendiente/falta, no acredita nada aunque traiga la frase y un
// SHA (revisión #936 P2).
function assertsAffirmativeVerdict(s) {
  return VERDICT_POSITIVE_RE.test(s) && !VERDICT_NEGATIVE_RE.test(s);
}

export function commentHasFinancialDictamen(text) {
  const s = String(text ?? "");
  return FINANCIAL_DICTAMEN_RE.test(s) && SHA_40_RE.test(s) && assertsAffirmativeVerdict(s);
}

export function commentHasTestingDictamen(text) {
  const s = String(text ?? "");
  return TESTING_DICTAMEN_RE.test(s) && SHA_40_RE.test(s) && assertsAffirmativeVerdict(s);
}

export function issueRequiresFinancialDictamen(labels) {
  return (labels ?? []).some((l) => FIN_PROMOTION_LABELS.includes(l));
}

// Comentarios: arreglo de cadenas. El dictamen exigido debe citar el SHA del
// candidato (contrato #931: "referenciando el SHA exacto"), sin distinguir
// mayúsculas/minúsculas en el SHA.
export function collectPromotionEvidence(comments, sha) {
  const needle = String(sha ?? "").toLowerCase();
  const cite = (text) => String(text ?? "").toLowerCase().includes(needle);
  return {
    testing: (comments ?? []).some((c) => TESTING_DICTAMEN_RE.test(c) && cite(c) && assertsAffirmativeVerdict(c)),
    financial: (comments ?? []).some((c) => FINANCIAL_DICTAMEN_RE.test(c) && cite(c) && assertsAffirmativeVerdict(c)),
  };
}
