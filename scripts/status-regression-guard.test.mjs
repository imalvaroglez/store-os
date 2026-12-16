// Contrato del detector de regresiones de historias aprobadas (#854).
// Detecta `unlabeled status:por-liberar` recientes sin comentario de
// devolución posterior (evidencia de Testing/Release). Todo el mecanismo es
// REST puro con adaptador falsificable; las pruebas no consumen GitHub real.
import { describe, expect, it } from "vitest";
import { auditApprovedRegressions, POR_LIBERAR_LABEL } from "./status-regression-guard-lib.mjs";

const SINCE = "2026-12-13T00:00:00Z";

function issue(number, { labels = ["status:en-progreso"], events = [] } = {}) {
  return { number, labels, events };
}

describe("auditApprovedRegressions", () => {
  it("alerta una regresión por-liberar sin comentario posterior", () => {
    const issues = [
      issue(841, {
        events: [
          { event: "labeled", labelName: "status:por-liberar", created_at: "2026-12-13T20:00:00Z" },
          { event: "unlabeled", labelName: POR_LIBERAR_LABEL, created_at: "2026-12-14T08:05:26Z" },
          { event: "labeled", labelName: "status:en-progreso", created_at: "2026-12-14T08:05:26Z" },
        ],
      }),
    ];
    const result = auditApprovedRegressions({ issues, since: SINCE });
    expect(result.alerts).toEqual([
      { number: 841, unlabeledAt: "2026-12-14T08:05:26Z" },
    ]);
  });

  it("no alerta cuando existe comentario de devolución posterior al evento", () => {
    const issues = [
      issue(672, {
        events: [
          { event: "unlabeled", labelName: POR_LIBERAR_LABEL, created_at: "2026-12-14T08:05:26Z" },
          { event: "commented", created_at: "2026-12-14T08:10:00Z" },
        ],
      }),
    ];
    const result = auditApprovedRegressions({ issues, since: SINCE });
    expect(result.alerts).toEqual([]);
  });

  it("no alerta un comentario anterior al evento de regresión", () => {
    const issues = [
      issue(671, {
        events: [
          { event: "commented", created_at: "2026-12-14T07:00:00Z" },
          { event: "unlabeled", labelName: POR_LIBERAR_LABEL, created_at: "2026-12-14T08:05:26Z" },
        ],
      }),
    ];
    const result = auditApprovedRegressions({ issues, since: SINCE });
    expect(result.alerts).toEqual([
      { number: 671, unlabeledAt: "2026-12-14T08:05:26Z" },
    ]);
  });

  it("no alerta cuando la issue sigue (o volvió a estar) en por-liberar", () => {
    const issues = [
      issue(317, {
        labels: ["status:por-liberar", "fin:F1"],
        events: [{ event: "unlabeled", labelName: POR_LIBERAR_LABEL, created_at: "2026-12-14T08:05:26Z" }],
      }),
    ];
    const result = auditApprovedRegressions({ issues, since: SINCE });
    expect(result.alerts).toEqual([]);
  });

  it("ignora eventos por-liberar anteriores a la ventana", () => {
    const issues = [
      issue(489, {
        events: [{ event: "unlabeled", labelName: POR_LIBERAR_LABEL, created_at: "2026-12-10T08:05:26Z" }],
      }),
    ];
    const result = auditApprovedRegressions({ issues, since: SINCE });
    expect(result.alerts).toEqual([]);
  });

  it("ignora unlabels de otras etiquetas y issues sin regresión", () => {
    const issues = [
      issue(4, {
        events: [{ event: "unlabeled", labelName: "bug", created_at: "2026-12-14T08:05:26Z" }],
      }),
      issue(5, { events: [] }),
    ];
    const result = auditApprovedRegressions({ issues, since: SINCE });
    expect(result.alerts).toEqual([]);
  });

  it("sin regresiones en el conjunto → OK con resumen", () => {
    const result = auditApprovedRegressions({ issues: [issue(1), issue(2, { labels: ["status:testing"] })], since: SINCE });
    expect(result.alerts).toEqual([]);
    expect(result.audited).toBe(2);
  });
});
