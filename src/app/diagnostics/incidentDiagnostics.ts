export type IncidentScenario = "783" | "785";
export type DiagnosticModule = "productos" | "compras" | "pedidos" | "inventario";
export type DiagnosticLayer = "frontend" | "backend";
export type DiagnosticResult = "observed" | "rejected";

export const DIAGNOSTIC_ERROR_CODES = [
  "ORDER_STOCK_UNAVAILABLE",
  "PURCHASE_VARIANT_SELECTION_REQUIRED",
] as const;
export type DiagnosticErrorCode = typeof DIAGNOSTIC_ERROR_CODES[number];

const ALLOWED_STEPS = [
  "product_created",
  "order_draft_saved",
  "order_draft_restored",
  "availability_checked",
  "order_save_rejected",
  "variant_created",
  "purchase_line_linked",
  "color_selected",
  "purchase_draft_saved",
  "purchase_draft_restored",
  "receipt_validated",
  "receipt_rejected",
] as const;
export type DiagnosticStep = typeof ALLOWED_STEPS[number];

export type DiagnosticEvent = {
  schemaVersion: 1;
  eventId: string;
  scenarioId: `synthetic-${IncidentScenario}`;
  sequence: number;
  elapsedMs: number;
  layer: DiagnosticLayer;
  module: DiagnosticModule;
  step: DiagnosticStep;
  result: DiagnosticResult;
  errorCode?: DiagnosticErrorCode;
  build: { version: string; sha: string };
  evidence: "synthetic";
};

export type DiagnosticBuild = { version: string; sha: string };
export type TimelineFilter = {
  scenario?: IncidentScenario | "all";
  module?: DiagnosticModule | "all";
  errorCode?: DiagnosticErrorCode | "all";
};

const MAX_EVENTS = 40;
const MAX_EXPORT_BYTES = 12_000;
const MODULES: readonly DiagnosticModule[] = ["productos", "compras", "pedidos", "inventario"];
const RESULTS: readonly DiagnosticResult[] = ["observed", "rejected"];

type EventSeed = Pick<DiagnosticEvent, "layer" | "module" | "step" | "result"> & {
  errorCode?: DiagnosticErrorCode;
  elapsedMs: number;
};

const SCENARIOS: Record<IncidentScenario, readonly EventSeed[]> = {
  "783": [
    { elapsedMs: 0, layer: "frontend", module: "productos", step: "product_created", result: "observed" },
    { elapsedMs: 420, layer: "frontend", module: "pedidos", step: "order_draft_saved", result: "observed" },
    { elapsedMs: 8_140, layer: "frontend", module: "pedidos", step: "order_draft_restored", result: "observed" },
    { elapsedMs: 8_310, layer: "frontend", module: "inventario", step: "availability_checked", result: "observed" },
    { elapsedMs: 8_365, layer: "backend", module: "pedidos", step: "order_save_rejected", result: "rejected", errorCode: "ORDER_STOCK_UNAVAILABLE" },
  ],
  "785": [
    { elapsedMs: 0, layer: "frontend", module: "productos", step: "variant_created", result: "observed" },
    { elapsedMs: 610, layer: "frontend", module: "compras", step: "purchase_line_linked", result: "observed" },
    { elapsedMs: 2_030, layer: "frontend", module: "compras", step: "color_selected", result: "observed" },
    { elapsedMs: 2_440, layer: "frontend", module: "compras", step: "purchase_draft_saved", result: "observed" },
    { elapsedMs: 9_880, layer: "frontend", module: "compras", step: "purchase_draft_restored", result: "observed" },
    { elapsedMs: 10_010, layer: "frontend", module: "compras", step: "receipt_validated", result: "observed" },
    { elapsedMs: 10_025, layer: "frontend", module: "compras", step: "receipt_rejected", result: "rejected", errorCode: "PURCHASE_VARIANT_SELECTION_REQUIRED" },
  ],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isOneOf<T extends string>(value: unknown, options: readonly T[]): value is T {
  return typeof value === "string" && options.includes(value as T);
}

function safeBuild(value: unknown): value is DiagnosticBuild {
  if (!isRecord(value) || Object.keys(value).sort().join(",") !== "sha,version") return false;
  return typeof value.version === "string"
    && /^[0-9A-Za-z.+-]{1,24}$/.test(value.version)
    && typeof value.sha === "string"
    && /^(?:[0-9a-f]{7,40}|dev)$/i.test(value.sha);
}

export function createScenarioTimeline(scenario: IncidentScenario, build: DiagnosticBuild): DiagnosticEvent[] {
  if (!isOneOf(scenario, ["783", "785"]) || !safeBuild(build)) {
    throw new Error("Escenario o compilación diagnóstica no permitidos.");
  }
  return SCENARIOS[scenario].map((seed, index) => ({
    schemaVersion: 1,
    eventId: `synthetic-${scenario}-${index + 1}`,
    scenarioId: `synthetic-${scenario}`,
    sequence: index + 1,
    elapsedMs: seed.elapsedMs,
    layer: seed.layer,
    module: seed.module,
    step: seed.step,
    result: seed.result,
    ...(seed.errorCode ? { errorCode: seed.errorCode } : {}),
    build: { ...build },
    evidence: "synthetic",
  }));
}

export function sanitizeDiagnosticEvent(value: unknown): DiagnosticEvent | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value).sort().join(",");
  const required = ["build", "elapsedMs", "evidence", "eventId", "layer", "module", "result", "scenarioId", "schemaVersion", "sequence", "step"];
  if (keys !== [...required].sort().join(",") && keys !== [...required, "errorCode"].sort().join(",")) return null;
  if (value.schemaVersion !== 1 || value.evidence !== "synthetic") return null;
  if (typeof value.eventId !== "string" || !/^synthetic-(783|785)-[1-9][0-9]{0,2}$/.test(value.eventId)) return null;
  if (!isOneOf(value.scenarioId, ["synthetic-783", "synthetic-785"])) return null;
  if (value.eventId.split("-").slice(0, 2).join("-") !== value.scenarioId) return null;
  if (!Number.isSafeInteger(value.sequence) || Number(value.sequence) < 1 || Number(value.sequence) > MAX_EVENTS) return null;
  if (!Number.isSafeInteger(value.elapsedMs) || Number(value.elapsedMs) < 0 || Number(value.elapsedMs) > 86_400_000) return null;
  if (!isOneOf(value.layer, ["frontend", "backend"]) || !isOneOf(value.module, MODULES)
    || !isOneOf(value.step, ALLOWED_STEPS) || !isOneOf(value.result, RESULTS)) return null;
  if (!safeBuild(value.build)) return null;
  if ("errorCode" in value && !isOneOf(value.errorCode, DIAGNOSTIC_ERROR_CODES)) return null;
  if (value.result === "rejected" && !("errorCode" in value)) return null;
  if (value.result === "observed" && "errorCode" in value) return null;
  const scenario = value.scenarioId === "synthetic-783" ? "783" : "785";
  const eventId = `synthetic-${scenario}-${value.sequence}`;
  if (value.eventId !== eventId) return null;
  const expectedSeed = SCENARIOS[scenario][Number(value.sequence) - 1];
  if (!expectedSeed
    || value.elapsedMs !== expectedSeed.elapsedMs
    || value.layer !== expectedSeed.layer
    || value.module !== expectedSeed.module
    || value.step !== expectedSeed.step
    || value.result !== expectedSeed.result
    || value.errorCode !== expectedSeed.errorCode) return null;
  return {
    schemaVersion: 1,
    eventId,
    scenarioId: `synthetic-${scenario}`,
    sequence: Number(value.sequence),
    elapsedMs: Number(value.elapsedMs),
    layer: value.layer,
    module: value.module,
    step: value.step,
    result: value.result,
    ...(typeof value.errorCode === "string" ? { errorCode: value.errorCode as DiagnosticErrorCode } : {}),
    build: { version: value.build.version, sha: value.build.sha },
    evidence: "synthetic",
  };
}

export function filterTimeline(events: readonly DiagnosticEvent[], filter: TimelineFilter): DiagnosticEvent[] {
  return events.filter((event) =>
    (filter.scenario === undefined || filter.scenario === "all" || event.scenarioId === `synthetic-${filter.scenario}`)
    && (filter.module === undefined || filter.module === "all" || event.module === filter.module)
    && (filter.errorCode === undefined || filter.errorCode === "all" || event.errorCode === filter.errorCode)
  );
}

export function serializeDiagnosticExport(events: readonly unknown[]): string {
  if (events.length === 0) throw new Error("No hay evidencia para exportar.");
  if (events.length > MAX_EVENTS) throw new Error("La exportación excede el límite de eventos.");
  const sanitized = events.map(sanitizeDiagnosticEvent);
  if (sanitized.some((event) => event === null)) throw new Error("La exportación contiene evidencia no permitida.");
  const valid = sanitized as DiagnosticEvent[];
  if (new Set(valid.map((event) => event.eventId)).size !== valid.length) {
    throw new Error("La exportación contiene eventos duplicados.");
  }
  const lastSequence = new Map<string, number>();
  for (const event of valid) {
    const previous = lastSequence.get(event.scenarioId) ?? 0;
    if (event.sequence <= previous) throw new Error("La secuencia de eventos no es válida.");
    lastSequence.set(event.scenarioId, event.sequence);
  }
  const json = JSON.stringify({ schemaVersion: 1, evidence: "synthetic", events: valid }, null, 2);
  if (new TextEncoder().encode(json).byteLength > MAX_EXPORT_BYTES) {
    throw new Error("La exportación excede el límite de tamaño.");
  }
  return json;
}
