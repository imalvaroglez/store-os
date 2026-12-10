import { useMemo, useState } from "react";
import { Button, Card, Screen, ScreenHeader, SelectField } from "../../design-system";
import { LATEST_RELEASE } from "../../releases/notes";
import {
  createScenarioTimeline,
  filterTimeline,
  serializeDiagnosticExport,
  type DiagnosticErrorCode,
  type DiagnosticModule,
  type DiagnosticEvent,
  type IncidentScenario,
} from "../../app/diagnostics/incidentDiagnostics";

const MODULE_LABELS: Record<DiagnosticModule, string> = {
  productos: "Productos",
  compras: "Compras",
  pedidos: "Pedidos",
  inventario: "Disponibilidad",
};

const STEP_LABELS = {
  product_created: "Producto sintético creado",
  order_draft_saved: "Borrador del pedido guardado",
  order_draft_restored: "Borrador del pedido recuperado",
  availability_checked: "Disponibilidad consultada",
  order_save_rejected: "Guardado del pedido rechazado",
  variant_created: "Variante por color creada",
  purchase_line_linked: "Renglón de compra vinculado",
  color_selected: "Color seleccionado en la captura",
  purchase_draft_saved: "Borrador de compra guardado",
  purchase_draft_restored: "Borrador de compra recuperado",
  receipt_validated: "Recepción validada",
  receipt_rejected: "Recepción rechazada",
} as const;

const ERROR_CODES: DiagnosticErrorCode[] = [
  "ORDER_STOCK_UNAVAILABLE",
  "PURCHASE_VARIANT_SELECTION_REQUIRED",
];

export function IncidentDiagnosticsScreen() {
  const [scenario, setScenario] = useState<IncidentScenario>("783");
  const [timeline, setTimeline] = useState<DiagnosticEvent[]>([]);
  const [module, setModule] = useState<DiagnosticModule | "all">("all");
  const [errorCode, setErrorCode] = useState<DiagnosticErrorCode | "all">("all");
  const [exportMessage, setExportMessage] = useState("");
  const sha = document.querySelector('meta[name="x-build"]')?.getAttribute("content") ?? "dev";

  const visibleEvents = useMemo(
    () => filterTimeline(timeline, { module, errorCode }),
    [timeline, module, errorCode]
  );

  function generate() {
    setExportMessage("");
    setTimeline(createScenarioTimeline(scenario, { version: LATEST_RELEASE.version, sha }));
  }

  function downloadEvidence() {
    try {
      const json = serializeDiagnosticExport(visibleEvents);
      const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `evidencia-sintetica-${scenario}.json`;
      link.click();
      URL.revokeObjectURL(url);
      setExportMessage(`Exportación sanitizada: ${visibleEvents.length} eventos, ${new TextEncoder().encode(json).byteLength} bytes.`);
    } catch {
      setExportMessage("No se pudo exportar: la evidencia no cumple el esquema permitido.");
    }
  }

  return (
    <Screen>
      <ScreenHeader
        title="Diagnóstico reproducible"
        subtitle="Herramienta local de desarrollo · evidencia sintética · no conectada a datos de tienda"
      />
      <div className="mx-auto max-w-5xl space-y-4">
        <Card>
          <div className="space-y-4">
            <p className="text-sm text-on-surface">
              Reconstruye recorridos sintéticos inspirados en #783 y #785. No reproduce los incidentes reales ni confirma sus causas.
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
              <SelectField
                label="Escenario"
                value={scenario}
                onChange={setScenario}
                options={[
                  { value: "783", label: "#783 · borrador recuperado y rechazo de pedido" },
                  { value: "785", label: "#785 · color visible y rechazo de recepción" },
                ]}
              />
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <SelectField
                  label="Módulo"
                  value={module}
                  onChange={setModule}
                  options={[
                    { value: "all", label: "Todos" },
                    ...Object.entries(MODULE_LABELS).map(([value, label]) => ({ value: value as DiagnosticModule, label })),
                  ]}
                />
                <SelectField
                  label="Código"
                  value={errorCode}
                  onChange={setErrorCode}
                  options={[
                    { value: "all", label: "Todos" },
                    ...ERROR_CODES.map((value) => ({ value, label: value })),
                  ]}
                />
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button onClick={generate}>Generar secuencia sintética</Button>
              <Button variant="secondary" onClick={downloadEvidence} disabled={visibleEvents.length === 0}>
                Exportar JSON sanitizado
              </Button>
            </div>
            {exportMessage && <p role="status" className="text-sm text-on-surface-soft">{exportMessage}</p>}
          </div>
        </Card>

        <Card>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="font-semibold text-ink">Secuencia de eventos</h2>
            <p className="text-xs text-on-surface-soft">
              {visibleEvents.length} eventos · versión {LATEST_RELEASE.version} · SHA {sha}
            </p>
          </div>
          {visibleEvents.length === 0 ? (
            <p className="mt-3 text-sm text-on-surface-soft">Genera un escenario para consultar su línea de tiempo.</p>
          ) : (
            <ol aria-label="Secuencia de eventos" className="mt-4 divide-y divide-rule/60">
              {visibleEvents.map((event) => (
                <li key={event.eventId} className="grid gap-1 py-3 sm:grid-cols-[5rem_1fr_auto] sm:items-start">
                  <span className="font-mono text-xs text-on-surface-soft">T+{(event.elapsedMs / 1000).toFixed(2)} s</span>
                  <div>
                    <p className="text-sm font-medium text-ink">{STEP_LABELS[event.step]}</p>
                    <p className="text-xs text-on-surface-soft">
                      {MODULE_LABELS[event.module]} · {event.eventId} · secuencia {event.sequence}
                    </p>
                    {event.errorCode && <p className="mt-1 font-mono text-xs text-danger">{event.errorCode}</p>}
                  </div>
                  <span className="text-xs text-on-surface-soft">
                    {event.result === "rejected" ? "Rechazado" : "Observado · sintético"} · {event.layer === "backend" ? "backend" : "frontend"}
                  </span>
                </li>
              ))}
            </ol>
          )}
          <p className="mt-3 border-t border-rule/60 pt-3 text-xs text-on-surface-soft">
            Los tiempos son relativos y simulados. El código de rechazo pertenece al escenario sintético; no es evidencia de la causa real.
          </p>
        </Card>
      </div>
    </Screen>
  );
}
