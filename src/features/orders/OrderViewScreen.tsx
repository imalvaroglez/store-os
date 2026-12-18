import { Button, EmptyState, Screen, ScreenHeader } from "../../design-system";
import { useStore } from "../../app/StoreProvider";
import { navigate } from "../../lib/router";
import { setReturnOrigin, useReturnOrigin } from "../../lib/returnOrigin";
import { OrderCard } from "./OrderCard";
import { CommercialDateCard } from "./CommercialDateCard";
import { orderFolioLabel, orderItems } from "../../lib/orders";

// #668 — the consultation view: touching an Inicio card OPENS the exact
// order without editing anything. Reading never writes: this screen renders
// the same card Pedidos uses and offers an EXPLICIT «Editar pedido» that
// reuses the existing editor, with the consultation recorded as the way back
// (so the round trip Inicio → consulta → editor returns whence it came).
export function OrderViewScreen({ orderId }: { orderId: string }) {
  const { state, activeStore } = useStore();
  const returnPath = useReturnOrigin(orderId);
  if (!activeStore) return null;
  const order = state.orders.find((item) => item.id === orderId && item.storeId === activeStore.id);

  if (!order) {
    return (
      <Screen>
        <EmptyState title="Pedido no encontrado" subtitle="Puede que ya no exista o pertenezca a otra tienda." />
        <Button full onClick={() => navigate("/")}>Volver a Inicio</Button>
      </Screen>
    );
  }

  const fromClose = returnPath === "/productos/cierre";
  const pendingSettlement = fromClose && window.history.state?.settlementPending === true;
  const lineId = fromClose && window.history.state?.closeLineId;
  const line = lineId && orderItems(order).find(item => item.lineId === lineId);

  function editOrder() {
    // The editor's back returns to THIS consultation, not the orders list.
    setReturnOrigin(orderId, returnPath ?? `/pedidos/${orderId}/ver`);
    if (line) navigate(`/pedidos/${orderId}`, { closeLineId: line.lineId });
    else navigate(`/pedidos/${orderId}`);
  }

  return (
    <Screen>
      <ScreenHeader
        title={`Pedido ${orderFolioLabel(order)}`}
        subtitle={pendingSettlement ? "Liquidación pendiente · verifica los cobros y su fecha real" : line ? `${line.productId ? "Costo pendiente" : "Concepto por verificar"} · ${line.productName} × ${line.quantity}` : "Consulta — el pedido se edita con Editar pedido; la fecha comercial, desde su tarjeta"}
        action={(
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button variant="ghost" onClick={() => navigate(returnPath ?? "/")}>
              {returnPath === "/productos/cierre" ? "← Cierre mensual" : "← Inicio"}
            </Button>
            <Button onClick={editOrder}>Editar pedido</Button>
          </div>
        )}
      />
      {/* Same card, same rules, same sheets as Pedidos: no duplicated form
          logic (the issue forbids re-implementing the editor). */}
      <div className="mx-auto max-w-5xl space-y-3">
        <OrderCard order={order} onEdit={editOrder} showEditAction={false} />
        {/* #773: the commercial date lives with its audit trail on the
            consultation view — edits are explicit, never part of the editor's
            ordinary save. */}
        {!pendingSettlement && <CommercialDateCard order={order} />}
      </div>
    </Screen>
  );
}
