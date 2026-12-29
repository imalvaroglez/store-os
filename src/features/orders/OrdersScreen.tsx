import { moneyToCents } from "../../lib/money";
import { orderSegment, segmentOptions } from "../../lib/partner";
import { useEffect, useMemo } from "react";
import { useStore } from "../../app/StoreProvider";
import { Money, Button, EmptyState, Screen, ScreenHeader, FilterBar } from "../../design-system";
import { navigate } from "../../lib/router";
import { useListRestore } from "../../lib/listRestore";
import { orderBucket, orderFolioLabel, orderItems, orderTotals, type OrderBucket } from "../../lib/orders";
import { monthLabelOf } from "../../lib/dates";
import { cdmxMonthKey } from "../../lib/monthlyClose";
import { ordersForStore } from "../../lib/selectors";
import { OrderCard } from "./OrderCard";

type Filter = "all" | "active" | "pending" | "completed" | "cancelled";

const FILTER_LABELS: Record<Filter, string> = {
  all: "Todos",
  active: "Activos",
  pending: "Pendientes",
  completed: "Completados",
  cancelled: "Cancelados",
};

export function OrdersScreen() {
  const { state, activeStore } = useStore();
  // #233: leaving for an editor/detail and coming back (back button or after
  // saving) must land on the same filter, search and scroll position.
  const { filters, setFilters, restoreScroll } = useListRestore("orders", { filter: "all" as Filter, query: "", segment: "", customerId: "", month: "" });
  const filter = filters.filter as Filter;
  const query = filters.query;
  const setFilter = (next: Filter) => setFilters((previous) => ({ ...previous, filter: next }));
  const setQuery = (next: string) => setFilters((previous) => ({ ...previous, query: next }));
  useEffect(() => {
    restoreScroll();
  }, [restoreScroll]);

  const storeId = activeStore?.id ?? "";
  const orders = useMemo(() => [...ordersForStore(state.orders, storeId)].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), [storeId, state.orders]);
  const customers = new Map(state.customers.filter(c => c.storeId === storeId).map(c => [c.id, c]));
  const customerNames = new Map(orders.filter(o => o.customerId).map(o => [o.customerId,
    customers.get(o.customerId)?.name ?? o.customerName ?? "Sin nombre"]));
  // #979 ola 3: el selector de mes filtra por FECHA DE ENTREGA (la misma fecha
  // efectiva con la que el Cierre aparta ventas — cdmxMonthKey), y su etiqueta
  // lo nombra: nunca createdAt ni la fecha comercial declarada.
  const monthOptions = useMemo(() => {
    const months = new Set<string>();
    for (const order of orders) {
      for (const delivery of order.deliveries ?? []) {
        if (typeof delivery.deliveredAt === "string" && /^\d{4}-\d{2}-\d{2}/.test(delivery.deliveredAt)) months.add(cdmxMonthKey(delivery.deliveredAt));
      }
    }
    return [{ value: "", label: "Todos los meses" }, ...[...months].sort((a, b) => (a < b ? 1 : -1)).map((month) => ({ value: month, label: monthLabelOf(month) }))];
  }, [orders]);
  const orderInMonth = (order: (typeof orders)[number], month: string) =>
    (order.deliveries ?? []).some((delivery) => typeof delivery.deliveredAt === "string" && /^\d{4}-\d{2}-\d{2}/.test(delivery.deliveredAt) && cdmxMonthKey(delivery.deliveredAt) === month);
  const matching = orders.filter((order) => {
    if (filters.month && !orderInMonth(order, filters.month)) return false;
    if (filters.segment && orderSegment(order, customers.get(order.customerId)) !== filters.segment) return false;
    if (filters.customerId && order.customerId !== filters.customerId) return false;
    const customer = customers.get(order.customerId);
    if (!query.trim()) return true;
    const haystack = [
      orderFolioLabel(order), order.customerName, customer?.name, customer?.phone,
      ...orderItems(order).map((item) => item.productName),
    ].filter(Boolean).join(" ").toLocaleLowerCase("es-MX");
    return haystack.includes(query.trim().toLocaleLowerCase("es-MX"));
  });

  const counts = matching.reduce<Record<OrderBucket, number>>((acc, order) => {
    acc[orderBucket(order)]++;
    return acc;
  }, { pending: 0, active: 0, completed: 0, cancelled: 0, other: 0 });
  const activeDue = matching.filter(order => orderBucket(order) === "active")
    .reduce((sum, order) => sum + moneyToCents(orderTotals(order).balance), 0) / 100;
  const visibleOrders = matching.filter(order => filter === "all" || orderBucket(order) === filter);

  if (!activeStore) return null;

  return (
    <Screen>
      <ScreenHeader
        title="Pedidos"
        subtitle={`${matching.length !== orders.length ? matching.length + " de " : ""}${orders.length} ${orders.length === 1 ? "pedido" : "pedidos"}`}
        action={<Button onClick={() => navigate("/pedidos/nuevo")}>+ Nuevo</Button>}
      />

      <FilterBar
        chips={{
          value: filter,
          onChange: (next) => setFilter(next as Filter),
          options: (Object.keys(FILTER_LABELS) as Filter[]).map((key) => ({
            value: key,
            label: FILTER_LABELS[key],
            count: key === "all" ? matching.length : counts[key],
            hint: key === "active" && activeDue > 0 ? (
              <span className="block text-xs mt-1">Falta cobrar: <Money exact amount={activeDue} /></span>
            ) : undefined,
          })),
        }}
        controls={[
          { kind: "select", label: "Mes de entrega", value: filters.month ?? "",
            onChange: (month) => setFilters(previous => ({ ...previous, month })),
            options: monthOptions },
          { kind: "select", label: "Tipo de cliente", value: filters.segment ?? "",
            onChange: (segment) => setFilters(previous => ({ ...previous, segment })),
            options: [{ value: "", label: "Todos los tipos" }, ...segmentOptions] },
          { kind: "select", label: "Cliente", value: filters.customerId ?? "",
            onChange: (customerId) => setFilters(previous => ({ ...previous, customerId })),
            options: [{ value: "", label: "Todos los clientes" }, ...Array.from(customerNames, ([value, label]) => ({ value, label }))
              .sort((a, b) => a.label.localeCompare(b.label, "es-MX"))] },
          { kind: "search", label: "Buscar pedidos", placeholder: "Referencia, cliente o producto", value: query, onChange: setQuery },
        ]}
      />

      {visibleOrders.length === 0 ? (
        <EmptyState
          title={orders.length === 0 ? "Sin pedidos" : "No hay coincidencias"}
          subtitle={orders.length === 0 ? "Crea tu primer pedido para llevarlo de principio a fin." : "Prueba con otra búsqueda o filtro."}
          icon={<div className="text-6xl">🧾</div>}
        />
      ) : (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2 2xl:grid-cols-3">
          {visibleOrders.map((order) => <OrderCard key={order.id} order={order} onEdit={() => navigate(`/pedidos/${order.id}`)} />)}
        </div>
      )}
    </Screen>
  );
}
