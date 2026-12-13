import { useState } from "react";
import { Button, Card, Dialog, TextField } from "../../design-system";
import { useStore } from "../../app/StoreProvider";
import { formatDate } from "../../lib/dates";
import type { Order } from "../../types";

// #773 — the order's COMMERCIAL date: declared at creation (OrderForm) or
// edited here with a mandatory motive. Independent from the technical
// creation date, the deliveries (#333) and the collections; the monthly close
// never reads it. The edit refuses fail-closed when either period (old or new
// date) already has an authorized close — corrections after a close go through
// the versioned adjustment path (#202), never this card.
export function CommercialDateCard({ order }: { order: Order }) {
  const { editCommercialDate, authUser } = useStore();
  const [open, setOpen] = useState(false);
  const [date, setDate] = useState(order.commercialDate ?? "");
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  function openDialog() {
    setDate(order.commercialDate ?? "");
    setReason("");
    setError(null);
    setOpen(true);
  }

  async function save() {
    if (saving) return;
    // Pre-check the operator context: a signed-out user would otherwise hit
    // a raw English permission error from the SDK — refuse in Spanish.
    if (!authUser) {
      setError("Inicia sesión para corregir la fecha comercial.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await editCommercialDate(order, date, reason);
      setOpen(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "No se pudo guardar la fecha comercial. Inténtalo de nuevo.");
    } finally {
      setSaving(false);
    }
  }

  const history = order.commercialDateEdits ?? [];

  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-sm font-medium">Fecha comercial</p>
          <p className="text-sm text-on-surface-soft">
            {order.commercialDate
              ? formatDate(order.commercialDate)
              : "Sin declarar (la creación técnica no se sustituye)"}
          </p>
        </div>
        <Button variant="ghost" onClick={openDialog}>
          {order.commercialDate ? "Corregir fecha" : "Declarar fecha"}
        </Button>
      </div>
      {history.length > 0 && (
        <div className="mt-3 border-t border-edge pt-3">
          <p className="text-xs font-medium text-on-surface-soft">Historial de correcciones</p>
          <ul className="mt-1 space-y-1">
            {history.map((edit, index) => (
              <li key={`${edit.at}-${index}`} className="text-xs text-on-surface-soft">
                {formatDate(edit.from ?? undefined) || "sin fecha"} → {formatDate(edit.to)} · {edit.reason} · {formatDate(edit.at)}
              </li>
            ))}
          </ul>
        </div>
      )}
      <Dialog
        open={open}
        title="Fecha comercial del pedido"
        onClose={() => setOpen(false)}
        footer={(
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setOpen(false)}>Cancelar</Button>
            <Button onClick={save} disabled={saving}>Guardar</Button>
          </div>
        )}
      >
        <div className="space-y-3">
          <p className="text-sm text-on-surface-soft">
            La fecha con la que operó la venta, distinta de la creación del pedido. No cambia el
            cierre mensual ni las fechas de entrega o cobro.
          </p>
          <TextField
            label="Fecha comercial"
            type="date"
            value={date}
            onChange={(event) => setDate(event.target.value)}
          />
          <TextField
            label="Motivo de la corrección (obligatorio)"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
          {error && <p className="text-sm text-danger" role="alert">{error}</p>}
        </div>
      </Dialog>
    </Card>
  );
}
