import { useEffect, useMemo, useRef, useState } from "react";
import { useStore, newPurchase } from "../../app/StoreProvider";
import { Button, EmptyState, FilterBar, Screen, ScreenHeader } from "../../design-system";
import { navigate } from "../../lib/router";
import { purchasesForStore, suppliersForStore } from "../../lib/selectors";
import { normalizeCatalogText } from "../../lib/catalogText";
import { PurchaseForm } from "./PurchaseForm";
import { useListRestore } from "../../lib/listRestore";
import { PurchaseList } from "./PurchaseList";
import { SaleExpenseSummary } from "./SaleExpenseSummary";
import { effectivePurchaseStatus, type Purchase, type PurchaseStatus } from "../../types";

// #979 ola 3 — contrato propio de filtros de Compras (especificado antes de
// implementar): chips de estado con conteos por effectivePurchaseStatus (las
// compras legacy cuentan como recibidas) y una búsqueda sin acentos sobre
// nombre de la compra, proveedores (tickets resueltos primero, luego raíz),
// folios (ticket.folio / supplierOrder) y nombres de renglón. El estado vive
// en useListRestore bajo el scope "purchases" existente, así el restore de
// scroll de #233 sigue funcionando.
type StatusFilter = "all" | PurchaseStatus;

export function PurchasesScreen() {
  const { activeStore, state } = useStore();
  const [editing, setEditing] = useState<Purchase | null>(null);
  const openedFromQuery = useRef<string | null>(null);
  // #233: return from a purchase review to the same scroll position.
  const { filters, setFilters, restoreScroll } = useListRestore("purchases", { status: "all" as StatusFilter, q: "" });
  useEffect(() => {
    restoreScroll();
  }, [restoreScroll]);

  useEffect(() => {
    const purchaseId = new URLSearchParams(window.location.search).get("abrir");
    if (!purchaseId || openedFromQuery.current === purchaseId || !activeStore) return;
    const purchase = state.purchases.find((item) => item.id === purchaseId && item.storeId === activeStore.id);
    if (!purchase) return;
    openedFromQuery.current = purchaseId;
    setEditing(purchase);
  }, [activeStore, state.purchases]);

  const storeId = activeStore?.id ?? "";
  const suppliers = useMemo(() => suppliersForStore(state.suppliers, storeId), [state.suppliers, storeId]);
  const purchases = useMemo(
    () => purchasesForStore(state.purchases, storeId).sort((a, b) => (b.date ?? "").localeCompare(a.date ?? "")),
    [state.purchases, storeId]
  );

  const statusCounts = useMemo(() => {
    const counts: Record<PurchaseStatus, number> = { received: 0, needs_review: 0, ready: 0, draft: 0 };
    for (const p of purchases) counts[effectivePurchaseStatus(p)] += 1;
    return counts;
  }, [purchases]);

  const visible = useMemo(() => {
    const needle = normalizeCatalogText(filters.q.trim());
    return purchases.filter((p) => {
      if (filters.status !== "all" && effectivePurchaseStatus(p) !== filters.status) return false;
      if (!needle) return true;
      const tickets = p.tickets ?? [];
      const haystack = [
        p.name ?? "",
        ...(tickets.length
          ? tickets.map((ticket) => suppliers.find((s) => s.id === ticket.supplierId)?.name ?? ticket.supplierName ?? "")
          : [suppliers.find((s) => s.id === p.supplierId)?.name ?? p.supplierName ?? ""]),
        ...(tickets.length ? tickets.map((ticket) => ticket.folio ?? "") : [p.supplierOrder ?? ""]),
        ...p.lines.map((line) => line.name),
      ]
        .filter(Boolean)
        .join(" ");
      return normalizeCatalogText(haystack).includes(needle);
    });
  }, [purchases, suppliers, filters.status, filters.q]);

  if (!activeStore) return null;

  if (editing) {
    const closePurchase = () => {
      setEditing(null);
      if (new URLSearchParams(window.location.search).has("abrir")) navigate("/productos/compras", {}, true);
    };
    return (
      <Screen>
        <ScreenHeader
          title={effectivePurchaseStatus(editing) === "received" ? "Compra recibida" : editing.status === undefined ? "Compra" : "Editar compra"}
          subtitle="Revisa, vincula la mercancía y recibe el inventario"
          action={
            <Button size="sm" variant="secondary" onClick={closePurchase}>
              ← Compras
            </Button>
          }
        />
        <PurchaseForm purchase={editing} onDone={closePurchase} />
      </Screen>
    );
  }

  return (
    <Screen>
      <ScreenHeader
        title="Compras"
        subtitle={`${visible.length !== purchases.length ? `${visible.length} de ` : ""}${purchases.length} ${purchases.length === 1 ? "compra" : "compras"}`}
        action={
          <Button size="sm" onClick={() => setEditing(newPurchase(activeStore.id))}>
            + Nueva compra
          </Button>
        }
      />
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="sm" onClick={() => navigate("/productos")}>
            ← Productos
          </Button>
        </div>
        {/* #184 (corte ejecutable): visibilidad de gastos de venta del periodo. */}
        <SaleExpenseSummary />
        {purchases.length > 0 && (
          <FilterBar
            chips={{
              value: filters.status,
              onChange: (next) => setFilters((previous) => ({ ...previous, status: next as StatusFilter })),
              options: [
                { value: "all", label: "Todas", count: purchases.length },
                { value: "received", label: "Recibidas", count: statusCounts.received },
                { value: "needs_review", label: "Por revisar", count: statusCounts.needs_review },
                { value: "ready", label: "Listas", count: statusCounts.ready },
                { value: "draft", label: "Borradores", count: statusCounts.draft },
              ],
            }}
            controls={[
              {
                kind: "search",
                label: "Buscar compras",
                placeholder: "Proveedor, folio o producto",
                value: filters.q,
                onChange: (q) => setFilters((previous) => ({ ...previous, q })),
              },
            ]}
          />
        )}
        {purchases.length === 0 ? (
          <EmptyState
            title="Registra tus compras a proveedores"
            subtitle="Captura los tickets para registrar el costo y la entrada de mercancía al inventario."
          />
        ) : visible.length === 0 ? (
          <EmptyState title="No hay coincidencias" subtitle="Prueba con otra búsqueda o cambia el filtro de estado." />
        ) : (
          <PurchaseList purchases={visible} suppliers={suppliers} onOpen={setEditing} />
        )}
      </div>
    </Screen>
  );
}
