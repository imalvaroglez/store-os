// Gobernanza REST de estados operativos (PO, 2026-12-12). La etiqueta
// `status:*` de cada issue es la fuente canónica del estado del SDLC; el
// tablero de GitHub Projects es una representación derivada. Este módulo
// centraliza la taxonomía, la validación de transiciones y la sustitución
// idempotente de la etiqueta mediante la API REST, con verificación
// read-after-write. Ninguna operación aquí depende de GraphQL. Desde #931
// (PO 2026-12-21) la promoción a por-liberar exige además evidencia de
// dictámenes acreditada en la issue (ver validatePromotionEvidence).

import { isValidCandidateSha, issueRequiresFinancialDictamen } from "./dictamen-evidence.mjs";

export const STATUS_KEYS = [
  "por-iniciar",
  "en-progreso",
  "testing",
  "por-liberar",
  "bloqueado",
  "pendientes",
  "done",
  "cancelado",
];

export const STATUS_LABELS = {
  "por-iniciar": {
    label: "status:por-iniciar",
    color: "c2e0c6",
    column: "Por iniciar",
    description: "Admitida y ejecutable; sin responsable activo de Development.",
  },
  "en-progreso": {
    label: "status:en-progreso",
    color: "fbca04",
    column: "En progreso",
    description: "Development (o investigación activa) con responsable asignado.",
  },
  testing: {
    label: "status:testing",
    color: "d4c5f9",
    column: "Testing",
    description: "Handoff válido con SHA exacto; bajo revisión independiente.",
  },
  "por-liberar": {
    label: "status:por-liberar",
    color: "c5def5",
    column: "Por liberar",
    description: "Compuertas completas (Código/UX/Integridad Financiera/CI); espera Release.",
  },
  bloqueado: {
    label: "status:bloqueado",
    color: "e11d21",
    column: "Bloqueado",
    description: "Impedimento real documentado con causa, dueño y condición de retorno.",
  },
  pendientes: {
    label: "status:pendientes",
    color: "fef2c0",
    column: "Pendientes",
    description: "Admitida y aplazada por decisión expresa del PO; fuera de la ejecución ordinaria.",
  },
  done: {
    label: "status:done",
    color: "0e8a16",
    column: "Done",
    description: "Completada y verificada en producción por Release.",
  },
  cancelado: {
    label: "status:cancelado",
    color: "b0b0b0",
    column: null,
    description: "Cerrada sin completar: descartada, duplicada o no planeada.",
  },
};

const LABEL_TO_KEY = new Map(
  Object.entries(STATUS_LABELS).map(([key, def]) => [def.label, key]),
);

// Transiciones válidas del SDLC. `bloqueado` y `pendientes` son estados de
// estacionamiento: salen hacia el estado de retorno documentado. `done` y
// `cancelado` son terminales (las correcciones de lo publicado viajan en
// issues nuevas trazables, nunca reabriendo el estado).
export const ALLOWED_TRANSITIONS = {
  "por-iniciar": ["en-progreso", "bloqueado", "pendientes", "cancelado"],
  "en-progreso": ["testing", "por-iniciar", "bloqueado", "pendientes", "cancelado"],
  testing: ["en-progreso", "por-liberar", "bloqueado", "cancelado"],
  "por-liberar": ["en-progreso", "done", "cancelado"],
  bloqueado: ["por-iniciar", "en-progreso", "cancelado"],
  pendientes: ["por-iniciar", "cancelado"],
  done: [],
  cancelado: [],
};

export class StatusError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * Extrae el estado canónico de la lista de etiquetas de una issue.
 * Lanza StatusError si hay cero o varias etiquetas de estado.
 */
export function statusFromLabels(labelNames) {
  const found = labelNames.filter((name) => LABEL_TO_KEY.has(name));
  if (found.length === 0) {
    throw new StatusError(
      "NO_STATUS",
      `La issue no tiene etiqueta de estado; se requiere exactamente una de ${[
        ...LABEL_TO_KEY.values(),
      ].join(", ")}`,
    );
  }
  if (found.length > 1) {
    throw new StatusError(
      "MULTIPLE_STATUS",
      `La issue tiene varias etiquetas de estado mutuamente excluyentes: ${found.join(", ")}`,
    );
  }
  return LABEL_TO_KEY.get(found[0]);
}

/** Como statusFromLabels, pero devuelve null en lugar de lanzar (auditorías). */
export function tryStatusFromLabels(labelNames) {
  try {
    return statusFromLabels(labelNames);
  } catch {
    return null;
  }
}

export function labelForKey(key) {
  const def = STATUS_LABELS[key];
  if (!def) throw new StatusError("UNKNOWN_STATUS", `Estado desconocido: ${key}`);
  return def.label;
}

/**
 * Valida una transición según el SDLC. `null` como origen sólo es válido en
 * migración (asignación inicial). Una transición al mismo estado es no-op
 * idempotente válido.
 */
export function validateTransition({ from, to }) {
  if (!STATUS_LABELS[to]) {
    throw new StatusError("UNKNOWN_STATUS", `Estado destino desconocido: ${to}`);
  }
  if (from === to) return { noOp: true };
  if (from === null) return { initial: true };
  const allowed = ALLOWED_TRANSITIONS[from];
  if (!allowed || !allowed.includes(to)) {
    throw new StatusError(
      "INVALID_TRANSITION",
      `Transición no válida: ${from} → ${to}` +
        (allowed ? `; permitidas desde ${from}: ${allowed.join(", ")}` : "; el estado es terminal"),
    );
  }
  return { noOp: false };
}

/**
 * Compuerta de dictámenes para la promoción a por-liberar (#931, PO
 * 2026-12-21): exige el SHA del candidato (40 hex), evidencia de dictamen de
 * Testing y — para issues fin:F2/fin:F3 — evidencia de Integridad Financiera.
 * `evidence` es el resultado de `collectPromotionEvidence` sobre los
 * comentarios reales de la issue; el llamador debe acreditarlo: no existe
 * bandera de bypass. La idempotencia (estado ya vigente) no exige evidencia.
 */
export function validatePromotionEvidence({ labels = [], sha, evidence }) {
  if (!evidence || typeof evidence !== "object") {
    throw new StatusError(
      "MISSING_PROMOTION_EVIDENCE_CHECK",
      "promover a por-liberar exige acreditar la evidencia de dictámenes de la issue (comentarios con la frase canónica y el SHA del candidato); ningún llamador puede omitir la comprobación y no existe flag de bypass (issue #931).",
    );
  }
  if (!isValidCandidateSha(sha)) {
    throw new StatusError(
      "MISSING_CANDIDATE_SHA",
      "la promoción a por-liberar exige el SHA del candidato (40 hex) y su evidencia de dictámenes (--sha <sha40>).",
    );
  }
  const missing = [];
  if (evidence.testing !== true) missing.push("Testing");
  if (issueRequiresFinancialDictamen(labels) && evidence.financial !== true) missing.push("Integridad Financiera");
  if (missing.length) {
    throw new StatusError(
      "MISSING_DICTAMEN_EVIDENCE",
      `no se promueve a por-liberar: falta evidencia de dictamen (${missing.join(", ")}) en un comentario que cite el SHA del candidato ${sha}. Publica primero los dictámenes exigidos (issue #931); no existe flag de bypass.`,
    );
  }
}

/**
 * Sustituye la etiqueta de estado de una issue vía REST preservando el resto
 * de las etiquetas. `gh` es un adaptador con { getIssueLabels(number),
 * replaceLabels(number, names) } para inyectar una API falsa en pruebas.
 *
 * - Detecta cero/múltiples estados previos y estados incompatibles.
 * - Es idempotente: si el estado canónico ya es `to`, no muta.
 * - Protege contra cambios concurrentes: si entre la lectura y la escritura
 *   el estado cambió a un tercero, reintenta una vez; si persiste, falla con
 *   CONCURRENT_CHANGE sin sobrescribir el trabajo ajeno.
 * - Verifica con read-after-write y falla si el resultado no coincide.
 * - Compuerta #931: hacia por-liberar exige promotionEvidence acreditada.
 */
export async function setIssueStatus({
  gh,
  number,
  to,
  from = undefined,
  allowInitial = false,
  promotionEvidence = undefined,
}) {
  const target = labelForKey(to);
  const read = async () => {
    const labels = await gh.getIssueLabels(number);
    return { labels, status: tryStatusFromLabels(labels) };
  };
  let { labels, status } = await read();

  if (from !== undefined && from !== null && status !== from) {
    throw new StatusError(
      "STALE_TRANSITION",
      `Estado actual ${status ?? "sin estado"} ≠ esperado ${from}; la transición quedó obsoleta. Revisa la evidencia antes de mover.`,
    );
  }
  const verdict = validateTransition({
    from: status ?? null,
    to,
  });
  if (status === null && !allowInitial) {
    throw new StatusError(
      "NO_STATUS",
      "La issue no tiene estado previo; usa allowInitial para la migración canónica.",
    );
  }
  if (verdict.noOp) return { number, from: status, to, changed: false };

  // Compuerta #931: la promoción a por-liberar exige evidencia de dictámenes
  // acreditada (Testing siempre; Integridad Financiera para fin:F2/fin:F3),
  // citando el SHA del candidato. Fail-closed antes de cualquier mutación.
  if (to === "por-liberar") {
    validatePromotionEvidence({ labels, sha: promotionEvidence?.sha, evidence: promotionEvidence?.evidence });
  }

  const kept = labels.filter((name) => !LABEL_TO_KEY.has(name));
  const next = [...kept, target].sort();
  await gh.replaceLabels(number, next);

  const after = await read();
  if (after.status !== to) {
    if (after.status !== null) {
      // M2: una transición canónica legítima concurrente (p. ej. status:done
      // aplicado por Release) JAMÁS se sobrescribe. Fail-closed inmediato.
      throw new StatusError(
        "CONCURRENT_CHANGE",
        `Conflicto concurrente en #${number}: otra sesión aplicó ${after.status} entre la lectura y la escritura; no se sobrescribe. Revisa la evidencia y reintenta si procede.`,
      );
    }
    // Escritura parcial (la etiqueta de estado desapareció): una sola
    // recomposición antes de declarar conflicto.
    const merged = [...after.labels.filter((name) => !LABEL_TO_KEY.has(name)), target].sort();
    await gh.replaceLabels(number, merged);
    const retry = await read();
    if (retry.status !== to) {
      throw new StatusError(
        "CONCURRENT_CHANGE",
        `Conflicto concurrente en #${number}: el estado quedó en ${retry.status ?? "sin estado"} tras reintentar.`,
      );
    }
  }
  return { number, from: status, to, changed: true };
}

/**
 * Decide qué hacer con una etiqueta de estado existente: conservarla si
 * coincide con la definición canónica (color y descripción) o repararla.
 */
export function planLabelRepair(current, def) {
  if (!current) return "create";
  if (current.color !== def.color || current.description !== def.description) return "repair";
  return "keep";
}

/** Deriva el estado de una issue cerrada a partir de su evidencia REST. */
export function statusForClosedIssue({ stateReason, labelNames = [] }) {
  if (labelNames.includes("duplicate") || labelNames.includes("invalid") || labelNames.includes("wontfix")) {
    return "cancelado";
  }
  if (stateReason === "not_planned") return "cancelado";
  if (stateReason === "completed") return "done";
  // stateReason ausente (cierre antiguo): completada por defecto; las
  // excepciones se corrigen caso por caso con evidencia.
  return "done";
}
