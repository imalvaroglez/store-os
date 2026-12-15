import { useEffect, useState } from "react";
import { Button, Card, Dialog, Money, SelectField, StatRow, TextField, useToast } from "../../design-system";
import { useStore } from "../../app/StoreProvider";
import { loadOwnerLedgerEvents, saveOwnerLedgerEvent } from "../../app/firebase/firestoreData";
import { ownerEventsFromLedger, ownerReceivables, type OwnerEventKind } from "../../lib/ownerReceivables";
import { isValidCalendarDate, todayIso } from "../../lib/dates";
import { formatMoneyExact, moneyToCents, parseAmount } from "../../lib/money";
import { uid } from "../../lib/ids";
import type { OwnerLedgerEvent } from "../../types";

// #652 — cuentas por cobrar a propietarios y adelantos de terceros con
// trazabilidad. El adeudo nace SOLO de un hecho confirmado con contraparte
// explícita y autorizada; el reembolso real reduce el adeudo y sube la caja
// cuando se recibe; los derechos de cobro NUNCA son liquidez. Correcciones =
// eventos de reversión que conservan el original. Carga acotada a demanda.

const KIND_OPTIONS = [
  { value: "personal_charge_covered", label: "Cargo personal pagado por la tienda (por cobrar)" },
  { value: "personal_withdrawal", label: "Retiro personal por cobrar (confirmado)" },
  { value: "third_party_advance", label: "Adelanto de tercero ligado a una compra/gasto (obligación)" },
  { value: "reimbursement", label: "Reembolso real recibido (reduce el adeudo, sube la caja)" },
  { value: "advance_settlement", label: "Liquidación del adelanto de tercero" },
  { value: "reimbursement_reversal", label: "Corrección: un reembolso registrado no se recibió" },
] as const;

// #653 B2 (devolución Testing 13-dic): every kind needs a READABLE label, but
// KIND_OPTIONS also feeds the manual registration select — distribution_
// compensation is callable-only (rules reject client creation), so its label
// lives here and NOT among the manually creatable options.
const KIND_LABEL: Record<OwnerEventKind, string> = {
  ...Object.fromEntries(KIND_OPTIONS.map((option) => [option.value, option.label])),
  distribution_compensation: "Compensación contra reparto autorizado (sin efectivo)",
} as Record<OwnerEventKind, string>;

const hasSubCentFraction = (text: string): boolean => {
  const amount = parseAmount(text);
  return amount != null && Math.abs(amount - Math.round(amount * 100) / 100) > 1e-9;
};

type LedgerEvidence =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; storeId: string; events: OwnerLedgerEvent[] };

export function OwnerReceivablesCard() {
  const { activeStore, authUser } = useStore();
  const toast = useToast();
  const [evidence, setEvidence] = useState<LedgerEvidence>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<string>("personal_charge_covered");
  const [counterpartyId, setCounterpartyId] = useState("");
  const [amountText, setAmountText] = useState("");
  const [economicDate, setEconomicDate] = useState(todayIso());
  const [concept, setConcept] = useState("");
  const [originRef, setOriginRef] = useState("");
  const [reverses, setReverses] = useState("");
  const [saving, setSaving] = useState(false);

  const storeId = activeStore?.id ?? "";
  // Devolución Testing 12-dic (P1 n.º 2): the counterparty is CHOSEN from the
  // store's authorized list (owner, members, configured third parties) —
  // free text can no longer create debt against anyone.
  const counterparties = [
    ...(activeStore?.ownerUid ? [{ id: activeStore.ownerUid, label: "Dueña" }] : []),
    ...(activeStore?.memberUids ?? []).filter((uid_) => uid_ !== activeStore?.ownerUid).map((uid_) => ({ id: uid_, label: `Miembro ${uid_.slice(0, 8)}` })),
    ...(activeStore?.ownerLedgerCounterpartyIds ?? []).map((id) => ({ id, label: id })),
  ];

  useEffect(() => {
    let alive = true;
    if (!storeId) return;
    setEvidence({ status: "loading" });
    loadOwnerLedgerEvents(storeId)
      .then((events) => { if (alive) setEvidence({ status: "ready", storeId, events }); })
      .catch(() => { if (alive) setEvidence({ status: "error" }); });
    return () => { alive = false; };
  }, [storeId, attempt]);

  if (!activeStore) return null;

  const ready = evidence.status === "ready" && evidence.storeId === storeId;
  const events = ready ? evidence.events : [];
  const view = ownerReceivables({ storeId, events: ownerEventsFromLedger(events) });
  const byLabel = (id: string) => {
    const known = events.find((event) => event.counterpartyId === id);
    return known ? id : id;
  };

  async function saveEvent() {
    const amount = parseAmount(amountText);
    if (hasSubCentFraction(amountText)) { toast.error("Usa máximo dos decimales; no se redondean fracciones de centavo."); return; }
    if (amount == null || amount <= 0) { toast.error("El importe debe ser mayor que cero."); return; }
    if (!counterpartyId.trim()) { toast.error("Elige la contraparte autorizada."); return; }
    if (!isValidCalendarDate(economicDate)) { toast.error("La fecha económica no es una fecha de calendario válida."); return; }
    if (!concept.trim()) { toast.error("Agrega el concepto del hecho confirmado."); return; }
    const isReversal = kind === "reimbursement_reversal";
    // Devolución Testing 12-dic: a confirmed fact carries its linked source —
    // originRef is required (a reversal carries `reverses` instead).
    if (!isReversal && !originRef.trim()) { toast.error("Vincula el origen del hecho (cargo, ticket, movimiento, compra)."); return; }
    if (isReversal && !reverses.trim()) { toast.error("Una corrección debe señalar el evento que corrige (id)."); return; }
    // Bloqueo F3 12-dic: a reversal is bounded by its original BEFORE the
    // write (the rules enforce it server-side too): same counterparty, target
    // must be a reimbursement, amount within the original, one reversal per
    // original (deterministic id — a second collides with the existing doc).
    if (isReversal) {
      const target = events.find((event) => event.id === reverses.trim());
      if (!target) { toast.error("La corrección señala un evento que no existe en esta tienda."); return; }
      if (target.kind !== "reimbursement") { toast.error("Solo un reembolso puede corregirse con este tipo de evento."); return; }
      if (target.counterpartyId !== counterpartyId.trim()) { toast.error("La corrección conserva la contraparte del reembolso original."); return; }
      if (moneyToCents(amount) > target.amountCents) { toast.error("La corrección no puede exceder el importe del reembolso original."); return; }
      if (events.some((event) => event.id === `${reverses.trim()}_rev`)) { toast.error("Ese reembolso ya tiene una corrección registrada."); return; }
    }
    setSaving(true);
    try {
      await saveOwnerLedgerEvent({
        id: isReversal ? `${reverses.trim()}_rev` : uid("ownev"),
        storeId,
        kind: kind as OwnerLedgerEvent["kind"],
        // The counterparty id is STABLE and private: display name rides in
        // the concept evidence, never a second identity (FINANCIAL-INTEGRITY).
        counterpartyId: counterpartyId.trim(),
        amountCents: moneyToCents(amount),
        economicDate,
        concept: concept.trim(),
        ...(originRef.trim() ? { originRef: originRef.trim() } : {}),
        ...(isReversal ? { reverses: reverses.trim() } : {}),
        createdAt: new Date().toISOString(),
        createdBy: authUser?.uid ?? "",
      });
      toast.success("Evento registrado.");
      setOpen(false);
      setAmountText(""); setConcept(""); setOriginRef(""); setReverses("");
      setEvidence({ status: "loading" });
      const events_ = await loadOwnerLedgerEvents(storeId);
      setEvidence({ status: "ready", storeId, events: events_ });
      setAttempt((n) => n + 1);
    } catch (error) {
      console.error("[Financial] Error al registrar el evento:", error);
      toast.error("No se pudo registrar el evento. Revisa tu conexión e inténtalo de nuevo.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card className="mb-5">
      <div className="flex items-baseline justify-between gap-2 flex-wrap">
        <h3 className="font-semibold text-ink text-sm">Cuentas por cobrar y adelantos</h3>
        <Button variant="ghost" size="sm" onClick={() => setOpen(true)}>Registrar evento</Button>
      </div>
      {evidence.status === "loading" && <p role="status" className="mt-2 text-xs text-on-surface-soft">Cargando saldos…</p>}
      {evidence.status === "error" && (
        <div role="alert" className="mt-2 flex items-center gap-2">
          <p className="text-xs text-danger">No se pudo cargar las cuentas por cobrar.</p>
          <Button variant="ghost" size="sm" onClick={() => setAttempt((n) => n + 1)}>Reintentar</Button>
        </div>
      )}
      {ready && (
        <>
          <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 min-w-0">
            <StatRow label="Por cobrar a propietarios" tone={view.totalReceivableCents > 0 ? "default" : "default"}>
              <Money exact amount={view.totalReceivableCents / 100} />
            </StatRow>
            <StatRow label="Adelantos de terceros pendientes" tone={view.totalStoreObligationCents > 0 ? "danger" : "default"}>
              <Money exact amount={view.totalStoreObligationCents / 100} />
            </StatRow>
          </div>
          {!view.hasAnyEvidence ? (
            <p className="mt-2 text-xs text-on-surface-soft">
              Sin evidencia registrada: desconocido, no cero. El adeudo nace solo de un hecho confirmado con contraparte autorizada.
            </p>
          ) : view.counterparties.length > 0 ? (
            <div className="mt-2 space-y-1">
              {view.counterparties.map((party) => (
                <div key={party.counterpartyId} className="flex flex-wrap items-baseline justify-between gap-2 text-xs border-b border-rule/60 pb-1 last:border-0">
                  <span className="text-on-surface-soft">
                    {byLabel(party.counterpartyId)} · {party.state}
                    {party.isStoreObligation ? " · obligación de la tienda" : " · por cobrar"}
                    {party.overpaymentCents > 0 ? ` · exceso ${formatMoneyExact(party.overpaymentCents / 100)}` : ""}
                  </span>
                  <span className="tnum text-on-surface-soft">
                    cargado {formatMoneyExact(party.chargedCents / 100)} · reembolsado {formatMoneyExact(party.reimbursedCents / 100)} ·{" "}
                    <span className={party.balanceCents > 0 ? "text-danger" : ""}>saldo {formatMoneyExact(party.balanceCents / 100)}</span>
                  </span>
                </div>
              ))}
            </div>
          ) : null}
          <ul className="mt-1 space-y-0.5">
            {view.notes.map((note) => (
              <li key={note} className="text-[11px] text-on-surface-soft">{note}</li>
            ))}
          </ul>
          {view.rejectedEventIds.length > 0 && (
            <p role="alert" className="mt-1 text-xs text-danger">
              Eventos con el mismo id y contenido distinto fueron rechazados ({view.rejectedEventIds.join(", ")}): revisa el registro.
            </p>
          )}
          {events.length > 0 && (
            <details className="mt-2">
              <summary className="text-xs text-on-surface-soft cursor-pointer">Movimientos ({events.length})</summary>
              <div className="mt-1 space-y-0.5">
                {events.map((event) => (
                  <p key={event.id} className="text-[11px] text-on-surface-soft">
                    {event.economicDate} · {KIND_LABEL[event.kind]} · {event.counterpartyId} · {formatMoneyExact(event.amountCents / 100)} · {event.concept}
                    {event.reverses ? ` · corrige ${event.reverses}` : ""}
                  </p>
                ))}
              </div>
            </details>
          )}
        </>
      )}
      {open && (
        <Dialog open onClose={() => setOpen(false)} title="Registrar evento de cuenta por cobrar">
          <div className="space-y-3">
            <p className="text-sm text-on-surface-soft">
              El adeudo nace solo de un hecho confirmado. Toda edición queda como corrección vinculada; el original nunca se borra.
            </p>
            <SelectField label="Tipo de evento" value={kind} onChange={setKind} options={KIND_OPTIONS.map((o) => ({ value: o.value, label: o.label }))} />
            <div className="grid grid-cols-2 gap-2">
              <SelectField
                label="Contraparte autorizada"
                value={counterpartyId}
                onChange={setCounterpartyId}
                options={counterparties.map((c) => ({ value: c.id, label: c.label }))}
              />
              <TextField label="Importe" inputMode="decimal" placeholder="0.00" value={amountText} onChange={(e) => setAmountText(e.target.value)} />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <TextField label="Fecha económica" type="date" value={economicDate} onChange={(e) => setEconomicDate(e.target.value)} />
              <TextField label="Concepto" placeholder="p. ej. cargo personal nov" value={concept} onChange={(e) => setConcept(e.target.value)} />
            </div>
            <TextField label="Origen vinculado" placeholder="p. ej. recon:store__2026-11" value={originRef} onChange={(e) => setOriginRef(e.target.value)} />
            {kind === "reimbursement_reversal" && (
              <TextField label="Id del evento corregido" placeholder="p. ej. ownev_xxx" value={reverses} onChange={(e) => setReverses(e.target.value)} />
            )}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setOpen(false)}>Cancelar</Button>
              <Button disabled={saving} onClick={() => void saveEvent()}>{saving ? "Guardando…" : "Registrar"}</Button>
            </div>
          </div>
        </Dialog>
      )}
    </Card>
  );
}
