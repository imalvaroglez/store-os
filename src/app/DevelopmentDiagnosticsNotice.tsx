/** Visible transparency notice for development-only operational diagnostics. */
export function DevelopmentDiagnosticsNotice({ enabled }: { enabled: boolean }) {
  if (!enabled) return null;
  return (
    <p role="status" className="rounded-lg bg-surface-muted px-3 py-2 text-sm text-ink">
      Diagnóstico operativo activo en desarrollo: se registran eventos de operación y validación para investigar fallos. No se guardan nombres, textos libres ni importes.
    </p>
  );
}
