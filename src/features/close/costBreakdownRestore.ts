// #987 — session-scoped state of the cost breakdown panel, keyed by store
// and period. Same policy as listRestore/returnOrigin: in-memory only,
// nothing persisted; returning from «Ver detalle» reopens the panel with
// the same grouping, search, filters, order and scroll position.

export interface CostPanelState {
  mode: string;
  query: string;
  channel: string;
  sort: string;
  expanded: string;
  open: boolean;
  scrollTop: number;
  /** #990: which breakdown tab the unmodal had active (sales|costs|margin|expenses|result). */
  tab: string;
  /** #990: each tab's own BreakdownList search/kind — the tab keeps what is its own. */
  listState: Record<string, { query: string; kind: string }>;
}

const saved = new Map<string, CostPanelState>();

const EMPTY: CostPanelState = {
  mode: "product", query: "", channel: "all", sort: "amount", expanded: "",
  open: false, scrollTop: 0, tab: "costs", listState: {},
};

export function loadCostPanelState(key: string): CostPanelState {
  return { ...EMPTY, ...(saved.get(key) ?? {}) };
}

export function saveCostPanelState(key: string, patch: Partial<CostPanelState>): void {
  saved.set(key, { ...loadCostPanelState(key), ...patch });
}

/** Whether the panel was open when the screen last unmounted. */
export function peekCostPanelOpen(key: string): boolean {
  return saved.get(key)?.open ?? false;
}

// Set ONLY by the panel's «Ver detalle» navigation. A remount that was not a
// return from a visited pedido/corte (test rerenders, a fresh login in the
// same JS session) must NOT resurrect a phantom panel.
let navigatingFromPanel = false;

export function markNavigatingFromPanel(): void {
  navigatingFromPanel = true;
}

/** Non-destructive read. StrictMode double-invokes useState initializers,
 * so the initializer must only PEEK; the one-shot consume happens in a
 * mount effect, where React commits before discarding the dry run. */
export function peekNavigatingFromPanel(): boolean {
  return navigatingFromPanel;
}

export function consumeNavigatingFromPanel(): boolean {
  const value = navigatingFromPanel;
  navigatingFromPanel = false;
  return value;
}

/** Test seam. */
export function resetCostPanelForTests(): void {
  saved.clear();
  navigatingFromPanel = false;
}
