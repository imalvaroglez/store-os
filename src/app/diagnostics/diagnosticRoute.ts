export function isDevDiagnosticsRoute(isDevelopment: boolean, pathname: string): boolean {
  return isDevelopment && pathname.replace(/\/$/, "") === "/diagnostico-incidentes";
}
