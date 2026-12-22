import { useEffect, useRef, useState } from "react";
import type { Order, OrderDeliveryLine } from "../../types";
import { Badge, Button, Dialog, Money, Sheet, StatRow, TextField, useToast } from "../../design-system";
import { useStore } from "../../app/StoreProvider";
import { pendingDeliveries, pendingDeliveryPieces, deliveryValidationError } from "../../lib/deliveries";
import { stockDimensionKey } from "../../lib/inventory";
import { orderDebtCents, orderFolioLabel, orderItems, orderTotals } from "../../lib/orders";
import { variantHasSizes } from "../../lib/variants";
import { todayIso, formatDate } from "../../lib/dates";
import { uid } from "../../lib/ids";
import { sanitizeIntegerInput } from "../../lib/money";
import { DeliveryWithBalanceError } from "../../app/firebase/firestoreData";
import { formatMoneyExact } from "../../lib/money";
import { navigate } from "../../lib/router";

// #333: registering WHAT was handed to the clienta — one append-only event
// per entrega with its EFFECTIVE date (a late capture keeps the real date and
// its audit trail). Partial deliveries are first-class: the order only reads
// as Entregado when every piece has evidence, and completing with an
// uncovered saldo demands the operator's explicit confirmation (#165/#168).
export function DeliverySheet({ order, open, onClose }: { order: Order; open: boolean; onClose: () => void }) {
  const { registerDelivery, state } = useStore();
  const customerName = order.customerName || state.customers.find((customer) =>
    customer.id === order.customerId && customer.storeId === order.storeId
  )?.name || "Sin cliente";
  const toast = useToast();
  const pending = pendingDeliveries(order);
  const totals = orderTotals(order);
  // #333: only product lines track delivery evidence; free-text lines count
  // toward neither delivered nor pending (review P3).
  const orderedPieces = orderItems(order)
    .filter((item) => item.productId)
    .reduce((sum, item) => sum + item.quantity, 0);
  const pendingPieces = pendingDeliveryPieces(order);
  const [quantityText, setQuantityText] = useState<Record<string, string>>({});
  const [date, setDate] = useState(todayIso());
  const [saving, setSaving] = useState(false);
  const [balanceConfirmCents, setBalanceConfirmCents] = useState<number | null>(null);
  // Stable per attempt: a retry after an error reuses the id so the append is
  // idempotent — a resend can never duplicate the entrega.
  const attemptIdRef = useRef<string>(uid("dev"));
  // Every OPEN starts fresh: today's date (a card left open overnight must
  // not propose a stale "today"), empty capture and a new intent id.
  useEffect(() => {
    if (open) {
      setQuantityText({});
      setDate(todayIso());
      attemptIdRef.current = uid("dev");
    }
  }, [open]);
  const quantityFor = (key: string, remaining: number) => quantityText[key] ?? String(remaining);

  // #461: the piece exactly as sold — the line's own snapshots first (color
  // and talla stay readable even after the ficha changes), the catalog after.
  const snapshots = new Map(
    orderItems(order).map((item) => [stockDimensionKey(item.productId ?? "", item.variantId, item.variantSizeId), item])
  );
  const nameFor = (productId: string, variantId?: string, variantSizeId?: string): string => {
    const product = state.products.find((candidate) => candidate.id === productId);
    const variant = variantId ? product?.variants?.find((candidate) => candidate.id === variantId) : undefined;
    const snapshot = snapshots.get(stockDimensionKey(productId, variantId, variantSizeId));
    const color = snapshot?.variantColor ?? variant?.color;
    const size = variantSizeId
      ? snapshot?.variantSize ?? variant?.sizes?.find((candidate) => candidate.id === variantSizeId)?.size
      : undefined;
    const name = [product?.name ?? snapshot?.productName ?? "Pieza", color, size].filter(Boolean).join(" · ");
    // A piece sold without talla on a color that now sells by size is
    // delivered as it was sold — said out loud, never re-assigned here.
    return variant && variantHasSizes(variant) && !variantSizeId ? `${name} (vendida sin talla)` : name;
  };

  async function submit(confirmDeliveredWithBalance = false) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date > todayIso() || date < "2000-01-01") {
      toast.error("La fecha de entrega debe ser una fecha real de hoy o anterior.");
      return;
    }
    const lines: OrderDeliveryLine[] = pending
      .map((line) => ({
        productId: line.productId,
        ...(line.variantId ? { variantId: line.variantId } : {}),
        // #461: the exact talla — a partial delivery discounts ITS combination.
        ...(line.variantSizeId ? { variantSizeId: line.variantSizeId } : {}),
        quantity: Math.max(0, Math.round(Number(quantityFor(line.key, line.quantity)) || 0)),
      }))
      .filter((line) => line.quantity > 0);
    const validation = deliveryValidationError(order, { lines });
    if (validation) {
      toast.error(validation);
      return;
    }
    setSaving(true);
    try {
      await registerDelivery(order, { id: attemptIdRef.current, lines, deliveredAt: date }, { confirmDeliveredWithBalance });
      const entered = new Map(lines.map((line) => [stockDimensionKey(line.productId, line.variantId, line.variantSizeId), line.quantity]));
      const completes = pending.every((line) => entered.get(line.key) === line.quantity);
      toast.success(completes ? "Entrega registrada. Pedido entregado por completo." : "Entrega parcial registrada.");
      // A NEW attempt gets a NEW id: the next delivery from this card must be
      // its own event, never a silent no-op on the previous id (review P1).
      attemptIdRef.current = uid("dev");
      setQuantityText({});
      setDate(todayIso());
      onClose();
    } catch (error) {
      if (error instanceof DeliveryWithBalanceError) {
        setBalanceConfirmCents(error.balanceCents);
      } else {
        toast.error(error instanceof Error ? error.message : "No se pudo registrar la entrega.");
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={order.convertedToPointId ? "Historial de entregas" : `Entrega del pedido #${orderFolioLabel(order)} · ${customerName}`}
      className="md:!w-full md:!max-w-2xl"
    >
      <div className="space-y-4">
        <div className="grid grid-cols-3 gap-3">
          <StatRow label="Piezas del pedido">{orderedPieces}</StatRow>
          <StatRow label="Entregadas">{orderedPieces - pendingPieces}</StatRow>
          <StatRow
            label={order.convertedToPointId ? "Pendientes al convertir" : "Pendientes"}
            tone={order.convertedToPointId ? "default" : pendingPieces > 0 ? "danger" : "success"}
          >{pendingPieces}</StatRow>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <StatRow label={order.partner ? "Neto a cobrar" : "Total"}>{<Money exact amount={orderDebtCents(order) / 100} />}</StatRow>
          <StatRow label={order.convertedToPointId ? "Saldo histórico" : "Saldo"} tone={order.convertedToPointId ? "default" : totals.balance > 0 ? "danger" : "success"}>{<Money exact amount={Math.abs(totals.balance)} />}</StatRow>
        </div>
        {(order.deliveries ?? []).length > 0 && (
          <ul className="divide-y divide-edge" aria-label="Entregas registradas">
            {(order.deliveries ?? []).map((event) => (
              <li key={event.id} className="py-2 flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm text-on-surface">{formatDate(event.deliveredAt)}</p>
                  <p className="text-xs text-on-surface-soft">
                    {event.lines.map((line) => `${line.quantity} × ${nameFor(line.productId, line.variantId, line.variantSizeId)}`).join(", ")}
                  </p>
                </div>
                <Badge tone="neutral">registrada el {formatDate(event.recordedAt.slice(0, 10))}</Badge>
              </li>
            ))}
          </ul>
        )}
        {/* #563: a converted order's delivery evidence is history — the
            sheet consults; registering new deliveries belongs to the
            merchandise's real whereabouts (the point), not this pedido. */}
        {!order.convertedToPointId && pending.length > 0 && (
          <>
            <div className="space-y-3 rounded-xl bg-surface p-3 ring-1 ring-edge">
              {pending.map((line) => (
                <div key={line.key} className="flex items-end justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm text-on-surface wrap-break-word">{nameFor(line.productId, line.variantId, line.variantSizeId)}</p>
                    <p className="text-xs text-on-surface-soft">Pendientes: {line.quantity}</p>
                  </div>
                  <div className="w-28 shrink-0">
                    <TextField
                      label="Entregar"
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      value={quantityFor(line.key, line.quantity)}
                      onChange={(event) =>
                        setQuantityText((current) => ({ ...current, [line.key]: sanitizeIntegerInput(event.target.value) }))
                      }
                    />
                  </div>
                </div>
              ))}
              <div className="w-full max-w-xs">
                <TextField label="Fecha de entrega" type="date" value={date} onChange={(event) => setDate(event.target.value)} />
              </div>
              <p className="text-xs text-on-surface-soft">
                La fecha es la del día en que la clienta recibió las piezas; si registras tarde, escribe la fecha real.
              </p>
            </div>
            {/* #667: keep the comfortable mobile target and size the action to its
                label on desktop instead of stretching it across the sheet. */}
            <div className="flex justify-end">
              <Button full className="sm:w-auto" disabled={saving} onClick={() => void submit()}>
                {saving ? "Registrando…" : "Registrar entrega"}
              </Button>
            </div>
          </>
        )}
        {order.convertedToPointId && (
          <div className="space-y-2">
            <p className="text-sm text-on-surface-soft">
              Este conteo y el saldo son históricos del pedido al convertirse; las ventas y entregas posteriores de la mercancía se administran en Puntos de venta.
            </p>
            <Button full variant="ghost" onClick={() => { onClose(); navigate("/ventas/puntos"); }}>Ir a Puntos de venta</Button>
          </div>
        )}
        <Dialog
          open={balanceConfirmCents !== null}
          title="Entregar con saldo pendiente"
          onClose={() => setBalanceConfirmCents(null)}
          footer={
            <div className="flex w-full flex-col gap-2 sm:flex-row sm:justify-end">
              <Button full className="sm:w-auto" onClick={() => { setBalanceConfirmCents(null); void submit(true); }}>
                Entregar y registrar autorización
              </Button>
              <Button full className="sm:w-auto" variant="secondary" onClick={() => setBalanceConfirmCents(null)}>Cancelar</Button>
            </div>
          }
        >
          <p>
            Este pedido queda con un saldo de {formatMoneyExact((balanceConfirmCents ?? 0) / 100)} sin cobrar. Entregar
            requiere tu confirmación; queda registrada como autorización (quién, cuándo y cuánto).
          </p>
        </Dialog>
      </div>
    </Sheet>
  );
}

// Re-export for the card's compact progress line.
export function deliveryProgressLabel(order: Order): string | null {
  const ordered = orderItems(order)
    .filter((item) => item.productId)
    .reduce((sum, item) => sum + item.quantity, 0);
  const pending = pendingDeliveryPieces(order);
  if (ordered === 0 || (order.deliveries ?? []).length === 0) return null;
  if (order.convertedToPointId) return `Historial al convertir: ${ordered - pending} de ${ordered} piezas entregadas`;
  if (pending === 0) return "Entregado por completo";
  return `Entregadas ${ordered - pending} de ${ordered} piezas`;
}
