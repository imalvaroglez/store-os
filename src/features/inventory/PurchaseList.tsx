import { Badge, EntityCard, Money, type EntityMoneyRow } from "../../design-system";
import { formatDate } from "../../lib/dates";
import { purchaseSaleExpenseTotalCents } from "../../lib/purchases";
import {
  effectivePurchaseStatus,
  purchaseRecordedTotal,
  purchaseSourcingExpenseTotal,
  purchaseConfirmedTotal,
  type Purchase,
  type PurchaseStatus,
} from "../../types";

// #979 ola 3 — renglón de compra sobre la anatomía EntityCard profile. La
// lista es presentacional: queries, filtros y orden viven en PurchasesScreen.
// El Badge de estado se queda en la columna de identidad (meta), nunca en la
// pila de dinero: el e2e purchase-ux2 lo localiza vía el padre del heading.
const STATUS_TONE: Record<PurchaseStatus, "success" | "warning" | "info" | "neutral"> = {
  received: "success",
  needs_review: "warning",
  ready: "info",
  draft: "neutral",
};
const STATUS_LABEL: Record<PurchaseStatus, string> = {
  received: "Recibida",
  needs_review: "Revisar",
  ready: "Lista",
  draft: "Borrador",
};

export function PurchaseList({
  purchases,
  suppliers,
  onOpen,
}: {
  purchases: Purchase[];
  suppliers: Array<{ id: string; name: string }>;
  onOpen: (p: Purchase) => void;
}) {
  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2 2xl:grid-cols-3">
      {purchases.map((p) => {
        const supplier = suppliers.find((s) => s.id === (p.tickets?.[0]?.supplierId ?? p.supplierId));
        const tickets = p.tickets ?? [];
        const references = tickets.length ? tickets.map((ticket) => ticket.folio).filter(Boolean) : [p.supplierOrder].filter(Boolean);
        const status = effectivePurchaseStatus(p);
        const pieces = p.lines.reduce((s, l) => s + l.quantity, 0);
        const sourcingExpenseTotal = purchaseSourcingExpenseTotal(p);
        // FER-02: sale-side expenses attributed per piece (delivery, packaging).
        const saleCents = purchaseSaleExpenseTotalCents(p);
        const title = p.name || (tickets.length > 1 ? "Compra de surtido" : supplier?.name ?? tickets[0]?.supplierName ?? p.supplierName ?? "Sin proveedor");
        const moneyRows: EntityMoneyRow[] = [
          { label: tickets.length > 1 ? "Proveedores" : "Proveedor", children: <Money exact amount={purchaseConfirmedTotal(p)} /> },
          ...(sourcingExpenseTotal > 0
            ? [
                { label: "Gastos", children: <Money exact amount={sourcingExpenseTotal} /> },
                { label: "Total", children: <Money exact amount={purchaseRecordedTotal(p)} /> },
              ]
            : []),
          ...(saleCents > 0 ? [{ label: "Gastos de venta", children: <Money exact amount={saleCents / 100} /> }] : []),
        ];
        return (
          <EntityCard
            key={p.id}
            variant="profile"
            title={title}
            subtitle={`${formatDate(p.date)} · ${p.lines.length} ${p.lines.length === 1 ? "renglón" : "renglones"} · ${pieces} ${pieces === 1 ? "pieza" : "piezas"}`}
            meta={(
              <>
                <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-ink-soft">
                  {references.map((reference, index) => <span key={`${reference}:${index}`}>#{reference}</span>)}
                  <Badge tone={STATUS_TONE[status]}>{STATUS_LABEL[status]}</Badge>
                </div>
                {tickets.length > 1 && (
                  <p className="mt-1 text-xs text-ink-soft">
                    {tickets.length} tickets · {tickets.map((ticket) => suppliers.find((item) => item.id === ticket.supplierId)?.name ?? ticket.supplierName ?? "Sin proveedor").join(" · ")}
                  </p>
                )}
                <p className="mt-1 truncate text-xs text-ink-soft">{p.lines.map((l) => `${l.quantity} ${l.name}`).join(", ")}</p>
              </>
            )}
            moneyRows={moneyRows}
            onOpen={() => onOpen(p)}
            keyboardActionLabel={`Abrir compra ${title}`}
          />
        );
      })}
    </div>
  );
}
