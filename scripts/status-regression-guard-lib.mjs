// Detector de regresiones de historias aprobadas (#854, PO 2026-12-14).
// La anomalía del 14-dic 02:05 CST regreso siete `status:por-liberar` a
// `en-progreso` sin comentario de devolución: un modelo de estados válido a
// simple vista, invisible para `issue-status.mjs audit`. Este módulo exige
// que toda pérdida reciente de `status:por-liberar` que hoy no esté
// restaurada cuente con un comentario posterior que la documente
// (devolución de Testing o evidencia de Release). Sin comentario → alerta
// fail-closed. Lógica pura con adaptador falsificable para pruebas.

import { tryStatusFromLabels } from "./issue-status-lib.mjs";

export const POR_LIBERAR_LABEL = "status:por-liberar";

/**
 * Audita un conjunto de issues abiertas (sin PRs) contra la ventana `since`.
 *
 * Cada issue: { number, labels: string[], events: [{ event, labelName,
 * created_at }] } — `events` proviene del endpoint REST de eventos
 * (labeled/unlabeled/commented). Devuelve { audited, alerts } donde cada
 * alerta es { number, unlabeledAt } del evento más reciente sin respaldo.
 */
export function auditApprovedRegressions({ issues, since }) {
  const alerts = [];
  let audited = 0;
  for (const issue of issues) {
    audited += 1;
    const status = tryStatusFromLabels(issue.labels);
    // Restaurada (o nunca perdida): el por-liberar vigente es el contrato.
    if (status === "por-liberar") continue;
    const unlabeled = issue.events
      .filter(
        (e) =>
          e.event === "unlabeled" &&
          e.labelName === POR_LIBERAR_LABEL &&
          e.created_at >= since,
      )
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .pop();
    if (!unlabeled) continue;
    const documented = issue.events.some(
      (e) => e.event === "commented" && e.created_at > unlabeled.created_at,
    );
    if (!documented) {
      alerts.push({ number: issue.number, unlabeledAt: unlabeled.created_at });
    }
  }
  return { audited, alerts };
}
