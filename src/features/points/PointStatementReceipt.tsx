import { useEffect } from "react";
import { createPortal } from "react-dom";
import type { PointStatement } from "./pointStatement";
import "../../design-system/receipt-print.css";

/**
 * #774 — printable point inventory statement: the operator (or the point's
 * administradora) prints or saves it as PDF with the browser dialog
 * (window.print — no libraries, no services, the #139 receipt pattern).
 * Quantities are IDENTICAL to the screen and the WhatsApp text by
 * construction: all three render the same PointStatement. The
 * #statement-print-root id is what the @media print scope isolates on paper;
 * on screen it previews inside the statement sheet.
 */
export function PointStatementReceipt({ statement, pointName }: { statement: PointStatement; pointName: string }) {
  // The print scope only applies while a statement is on screen — otherwise a
  // plain Ctrl+P elsewhere would print a blank page.
  useEffect(() => {
    document.body.classList.add("receipt-print-scope");
    return () => document.body.classList.remove("receipt-print-scope");
  }, []);

  return (
    <>
      <div data-testid="statement-preview" className="flex-1 min-w-0 rounded-card bg-surface ring-1 ring-edge p-6 [print-color-adjust:exact]">
        <StatementContents statement={statement} pointName={pointName} />
      </div>
      {createPortal(
        <div id="statement-print-root" className="receipt-print-document rounded-card bg-surface p-6 [print-color-adjust:exact]">
          <StatementContents statement={statement} pointName={pointName} />
        </div>,
        document.body,
      )}
    </>
  );
}

function StatementContents({ statement, pointName }: { statement: PointStatement; pointName: string }) {
  return (
    <>
      <header className="text-center space-y-1 border-b border-rule pb-3">
        <h2 className="text-lg font-semibold text-ink tracking-tight">{pointName}</h2>
        <p className="text-xs uppercase tracking-widest text-on-surface-soft">Extracto de inventario</p>
      </header>

      <p className="mt-3 text-sm text-on-surface-soft">
        Corte al <span className="text-ink font-semibold tabular-nums">{statement.asOf}</span>
      </p>

      <section className="mt-3" aria-label="Existencias">
        <h3 className="text-sm font-semibold text-ink">Existencias — {statement.onHandUnits} pieza(s)</h3>
        <ul className="receipt-lines mt-1.5 space-y-1.5">
          {statement.onHand.length === 0 ? (
            <li className="text-sm text-on-surface-soft">Sin piezas vigentes</li>
          ) : (
            statement.onHand.map((row) => (
              <li key={row.key} className="flex items-baseline justify-between gap-3 text-sm text-ink">
                <span className="min-w-0">{row.label}</span>
                <span className="tabular-nums shrink-0">{row.quantity}</span>
              </li>
            ))
          )}
        </ul>
      </section>

      <section className="mt-3" aria-label="Reservadas">
        <h3 className="text-sm font-semibold text-ink">Reservadas (vendidas por cobrar) — {statement.reservedUnits} pieza(s)</h3>
        <ul className="receipt-lines mt-1.5 space-y-1.5">
          {statement.reserved.length === 0 ? (
            <li className="text-sm text-on-surface-soft">Sin piezas reservadas</li>
          ) : (
            statement.reserved.map((row) => (
              <li key={row.key} className="flex items-baseline justify-between gap-3 text-sm text-ink">
                <span className="min-w-0">{row.label}</span>
                <span className="tabular-nums shrink-0">{row.quantity}</span>
              </li>
            ))
          )}
        </ul>
      </section>

      <section className="mt-3" aria-label="Por surtir">
        <h3 className="text-sm font-semibold text-ink">
          Por surtir — {statement.pendingSurtidoUnits} pieza(s) de {statement.pendingSurtido.length} pedido(s)
        </h3>
        <ul className="receipt-lines mt-1.5 space-y-1.5">
          {statement.pendingSurtido.length === 0 ? (
            <li className="text-sm text-on-surface-soft">Sin pedidos pendientes de surtido</li>
          ) : (
            statement.pendingSurtido.map((order) => (
              <li key={order.orderId} className="flex items-baseline justify-between gap-3 text-sm text-ink">
                <span className="min-w-0">
                  {order.reference}
                  {order.customerName ? <span className="text-on-surface-soft"> · {order.customerName}</span> : null}
                </span>
                <span className="tabular-nums shrink-0">{order.pieces}</span>
              </li>
            ))
          )}
        </ul>
      </section>

      {/* Sin costos ni precios: #774 es fin:F1 — sólo cantidades. */}
      <footer className="receipt-totals mt-3 border-t border-rule pt-2 text-xs text-on-surface-soft">
        Cantidades al corte declarado; sin costos ni precios.
      </footer>
    </>
  );
}
