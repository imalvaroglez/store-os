import { useMemo, useRef, useState } from "react";
import { Button, HelpTip, Sheet, TextArea, useToast } from "../../design-system";
import type { Order, PointEntry, PointOfSale, PointOperation } from "../../types";
import { buildPointStatement, pointStatementWhatsAppText } from "./pointStatement";
import { PointStatementReceipt } from "./PointStatementReceipt";

/**
 * #774 — the point administradora's inventory statement: one sheet with the
 * copyable WhatsApp text (left), the printable/PDF statement (right) and the
 * same three blocks the screen shows — one source, three renderings
 * (#405 sheet layout of the order ticket). No cost, no price: fin:F1.
 */
export function PointStatementSheet({
  open,
  onClose,
  point,
  storeId,
  entries,
  operations,
  orders,
  now,
}: {
  open: boolean;
  onClose: () => void;
  point: PointOfSale;
  storeId: string;
  entries: PointEntry[];
  operations: PointOperation[];
  orders: Order[];
  now: string;
}) {
  const toast = useToast();
  const [copyFailed, setCopyFailed] = useState(false);
  const printingRef = useRef(false);

  const statement = useMemo(
    () =>
      open
        ? buildPointStatement({ pointId: point.id, storeId, entries, operations, orders, now })
        : null,
    [open, point.id, storeId, entries, operations, orders, now],
  );
  const text = statement ? pointStatementWhatsAppText(statement, point.name) : "";

  async function copyStatement() {
    if (!text) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(text);
      setCopyFailed(false);
      toast.success("Extracto copiado");
    } catch {
      setCopyFailed(true);
    }
  }

  /** Contact-picker share (the catalog's #774-approved WhatsApp pattern):
   *  the administradora sends it to whoever she wants — no fixed destination. */
  function shareWhatsApp() {
    if (!text) return;
    window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, "_blank", "noopener,noreferrer");
  }

  /** #308 pattern: name the PDF via document.title while the dialog is open. */
  function printStatement() {
    if (printingRef.current) return;
    printingRef.current = true;
    const previous = document.title;
    document.title = `Extracto-${point.name.replace(/[^a-z0-9]+/gi, "-")}-${statement?.asOf ?? ""}`;
    let timer = 0;
    const restore = () => {
      window.clearTimeout(timer);
      window.removeEventListener("afterprint", restore);
      document.title = previous;
      printingRef.current = false;
    };
    window.addEventListener("afterprint", restore, { once: true });
    window.print();
    timer = window.setTimeout(restore, 1_500);
  }

  if (!statement) return null;

  return (
    <Sheet open={open} onClose={onClose} title="Extracto de inventario del punto">
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-3">
          <TextArea
            fill
            label="Mensaje para compartir"
            value={text}
            readOnly
            rows={Math.min(16, Math.max(6, text.split("\n").length))}
          />
          {copyFailed && <p className="text-danger">No se pudo copiar. Selecciona el texto y cópialo manualmente.</p>}
          <div className="mt-auto flex flex-col gap-2">
            <Button full onClick={() => void copyStatement()}>Copiar mensaje</Button>
            <Button full variant="secondary" onClick={shareWhatsApp}>Compartir por WhatsApp</Button>
          </div>
        </div>
        <div className="flex min-w-0 flex-col gap-3">
          <div className="flex min-h-0 flex-1 flex-col">
            <span className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-on-surface-soft">
              Extracto imprimible
            </span>
            <PointStatementReceipt statement={statement} pointName={point.name} />
          </div>
          <div className="mt-auto flex items-center gap-2">
            <Button className="min-w-0 flex-1" onClick={printStatement}>Imprimir / Guardar PDF</Button>
            <HelpTip label="Ayuda: imprimir y guardar PDF">
              En el diálogo de impresión, elige «Guardar como PDF» como destino para guardar el extracto como archivo.
            </HelpTip>
          </div>
        </div>
      </div>
    </Sheet>
  );
}
