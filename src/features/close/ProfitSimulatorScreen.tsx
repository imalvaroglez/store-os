import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Card, CheckboxField, Screen, ScreenHeader, TextField } from "../../design-system";
import { moneyToCents, parseAmount } from "../../lib/money";
import { proposeDistribution } from "../../lib/profitDistribution";
import { cdmxMonthKey } from "../../lib/monthlyClose";
import { compensatedDistribution } from "../../lib/compensatedDistribution";
import { loadClosesForStore } from "../../app/firebase/firestoreData";
import { useStore } from "../../app/StoreProvider";
import { formatDate } from "../../lib/dates";

// #459/#867 — SIMULADOR de reparto: responder «¿cómo se repartiría si…?» sin
// recapturar datos conocidos. Parte de un periodo con su referencia (cierre
// autorizado cuando existe y hay permiso; «desconocido» en caso contrario y
// escenario manual inequívoco). SOLO LECTURA: no escribe dinero ni estado, no
// comparte controles de autorización, y lo declara siempre. La autorización
// real vive en Reparto de utilidades.

const cents = (text: string): number => {
  const parsed = parseAmount(text);
  return parsed == null ? 0 : moneyToCents(parsed);
};

type ReferenceClose = {
  period: string;
  version: number;
  authorizedAt: string;
  resultCents: number;
};

const MONTH_NAMES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

function shiftPeriod(key: string, offset: number): string {
  const [year, month] = key.split("-").map(Number);
  const zeroBased = year * 12 + (month - 1) + offset;
  return `${Math.floor(zeroBased / 12)}-${String((zeroBased % 12) + 1).padStart(2, "0")}`;
}

function periodLabel(key: string): string {
  const [year, month] = key.split("-").map(Number);
  return `${MONTH_NAMES[month - 1]} ${year}`;
}

export function ProfitSimulatorScreen() {
  const { activeStore, stateStatus } = useStore();
  // #867: period selector — same CDMX-month discipline as the close screen.
  const [offset, setOffset] = useState(0);
  const periodKey = useMemo(() => shiftPeriod(cdmxMonthKey(new Date().toISOString()), offset), [offset]);
  const [closes, setCloses] = useState<ReferenceClose[] | null>(null);
  // #867 QA P2: a FAILED reference read is a state, never "no close exists".
  const [referenceFailed, setReferenceFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    if (!activeStore?.id || stateStatus !== "ready") return;
    setCloses(null);
    setReferenceFailed(false);
    loadClosesForStore(activeStore.id)
      .then((docs) => {
        if (!alive) return;
        // Latest version per period — the sealed reference this simulator prefills.
        const latest = new Map<string, ReferenceClose>();
        for (const doc_ of docs) {
          if (typeof doc_.period !== "string" || typeof doc_.totals?.operatingResultCents !== "number") continue;
          const existing = latest.get(doc_.period);
          if (!existing || (doc_.version ?? 0) > existing.version) {
            latest.set(doc_.period, {
              period: doc_.period,
              version: doc_.version ?? 1,
              authorizedAt: doc_.authorizedAt ?? "",
              resultCents: doc_.totals.operatingResultCents,
            });
          }
        }
        setCloses([...latest.values()]);
      })
      .catch(() => {
        if (alive) { setCloses([]); setReferenceFailed(true); }
      });
    return () => { alive = false; };
  }, [activeStore?.id, stateStatus]);

  const reference = closes?.find((close) => close.period === periodKey) ?? null;
  const referenceResultText = reference ? String(reference.resultCents / 100) : "";

  // Editable SCENARIO fields — the reference only ever prefills them.
  const [resultText, setResultText] = useState("");
  const [lossText, setLossText] = useState("");
  const [proposedText, setProposedText] = useState("");
  // #653/#867: hypothetical confirmed debt per participant — an EXPLICIT
  // secondary option, never a permanent field, never read from the ledger.
  const [compensationOpen, setCompensationOpen] = useState(false);
  const [debtText, setDebtText] = useState("");

  // #867 QA: changing the period returns to that period's reference, but a
  // LATE async arrival must never clobber a capture the operator began —
  // prefill applies only while the field is virgin (untouched by her).
  const resultEdited = useRef(false);
  useEffect(() => {
    resultEdited.current = false;
    setResultText(referenceResultText);
    setLossText("");
    setProposedText("");
    setCompensationOpen(false);
    setDebtText("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [periodKey]);
  useEffect(() => {
    if (!resultEdited.current) setResultText(referenceResultText);
  }, [referenceResultText]);
  const editResult = (value: string) => {
    resultEdited.current = true;
    setResultText(value);
  };

  const reset = () => {
    setResultText(referenceResultText);
    setLossText("");
    setProposedText("");
    setCompensationOpen(false);
    setDebtText("");
  };

  const proposal = useMemo(
    () =>
      proposeDistribution({
        operatingResultCents: cents(resultText),
        accumulatedLossCents: cents(lossText),
        proposedAmountCents: cents(proposedText),
      }),
    [resultText, lossText, proposedText]
  );

  const money = (value: number) => `$${(value / 100).toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  // #653: the same canonical engine — the simulation shows what a confirmed
  // receivable would compensate against the eligible 50% titular's share.
  // Pure scenario, no writes; the debt value is hypothetical, never a real balance.
  const compensated = useMemo(
    () =>
      compensationOpen && cents(debtText) > 0
        ? compensatedDistribution({
            authorizedAmountCents: proposal.distributedCents,
            split: proposal.split,
            receivables: [{ counterpartyId: "titular", balanceCents: cents(debtText), state: "pendiente" }],
            elections: [{ shareKey: "ferCents", counterpartyId: "titular", amountCents: cents(debtText) }],
          })
        : null,
    [proposal, debtText, compensationOpen]
  );

  return (
    <Screen>
      <ScreenHeader
        title="Simulador de reparto"
        subtitle={`Simulación, sin efectos — no autoriza ni realiza pagos · ${periodLabel(periodKey)}`}
        action={
          <div role="group" className="flex items-center gap-1" aria-label="Cambio de mes">
            <Button variant="ghost" aria-label="Mes anterior" className="min-w-10" onClick={() => setOffset((v) => v - 1)}>‹</Button>
            <Button variant="ghost" aria-label="Mes siguiente" className="min-w-10" disabled={offset >= 0} onClick={() => setOffset((v) => Math.min(0, v + 1))}>›</Button>
          </div>
        }
      />
      <div className="mx-auto max-w-5xl space-y-4">
        <Card>
          <p className="text-xs text-on-surface-soft">
            {reference ? (
              <>Cierre autorizado · versión {reference.version} · {reference.period}{reference.authorizedAt ? ` · ${formatDate(reference.authorizedAt.slice(0, 10))}` : ""} — el resultado sellado precarga el escenario.</>
            ) : closes === null ? (
              "Cargando referencia del periodo…"
            ) : (
              referenceFailed
                ? "No se pudo consultar la referencia del periodo: reintenta más tarde; escenario manual."
                : "Sin cierre autorizado de este periodo: resultado desconocido — escenario manual."
            )}
          </p>
          <div className="mt-2 grid grid-cols-1 sm:grid-cols-3 gap-3">
            <TextField
              label="Resultado del periodo (escenario)"
              inputMode="decimal"
              value={resultText}
              onChange={(event) => editResult(event.target.value)}
              hint={reference ? "Precargado del cierre autorizado; edítalo solo para escenarios" : "Hipotético; no se lee de ningún cierre"}
            />
            <TextField
              label="Pérdida acumulada (escenario)"
              inputMode="decimal"
              value={lossText}
              onChange={(event) => setLossText(event.target.value)}
            />
            <TextField
              label="Monto hipotético a repartir"
              inputMode="decimal"
              value={proposedText}
              onChange={(event) => setProposedText(event.target.value)}
            />
          </div>
          {/* #867: compensation is a SECONDARY, explicit scenario option — no
              permanent debt field, no fixed counterparty name. */}
          <div className="mt-3">
            <CheckboxField
              label="Compensación de adeudo (escenario)"
              checked={compensationOpen}
              onChange={(checked) => setCompensationOpen(checked)}
            />
            {compensationOpen && (
              <div className="mt-2 max-w-xs">
                <TextField
                  label="Deuda confirmada del titular elegible (escenario)"
                  inputMode="decimal"
                  placeholder="0.00"
                  value={debtText}
                  onChange={(event) => setDebtText(event.target.value)}
                  hint="Hipotética; el saldo real se lee en Reparto de utilidades"
                />
              </div>
            )}
          </div>
        </Card>

        <Card>
          <div className="space-y-1">
            <div className="flex items-baseline justify-between text-sm">
              <span className="text-on-surface-soft">Base estimada tras pérdidas</span>
              <span className="tnum text-ink">{money(proposal.baseCents)}</span>
            </div>
            <div className="flex items-baseline justify-between text-sm border-t border-rule pt-1">
              <span className="text-ink">Fer (titular 50%)</span>
              <span className="tnum text-ink">{money(proposal.split.ferCents)}</span>
            </div>
            <div className="flex items-baseline justify-between text-sm">
              <span className="text-ink">Fondo Olivia 30%</span>
              <span className="tnum text-ink">{money(proposal.split.oliviaCents)}</span>
            </div>
            <div className="flex items-baseline justify-between text-sm">
              <span className="text-ink">Inversionista 20%</span>
              <span className="tnum text-ink">{money(proposal.split.investorCents)}</span>
            </div>
            <div className="flex items-baseline justify-between text-sm border-t border-rule pt-1">
              <span className="text-on-surface-soft">Remanente en el periodo</span>
              <span className="tnum text-ink">{money(proposal.remainderCents)}</span>
            </div>
            {compensated && compensated.totalCompensatedCents > 0 && (
              <>
                <div className="flex items-baseline justify-between text-sm border-t border-rule pt-1">
                  <span className="text-on-surface-soft">Fer (titular 50%): compensación contra deuda</span>
                  <span className="tnum text-ink">{money(compensated.shares.ferCents.compensatedCents)}</span>
                </div>
                <div className="flex items-baseline justify-between text-sm">
                  <span className="text-on-surface-soft">Fer (titular 50%): neto a transferir</span>
                  <span className="tnum text-ink">{money(compensated.shares.ferCents.netTransferCents)}</span>
                </div>
                <div className="flex items-baseline justify-between text-sm">
                  <span className="text-on-surface-soft">Saldo restante del titular (Fer)</span>
                  <span className="tnum text-ink">{money(compensated.shares.ferCents.receivableRemainingCents)}</span>
                </div>
                <p className="text-xs text-on-surface-soft">
                  La compensación no registra depósito ni cambia la utilidad; es un evento no monetario auditable.
                </p>
              </>
            )}
          </div>
          <div className="mt-3 flex items-center justify-between">
            <p className="text-xs text-on-surface-soft">Simulación, sin efectos · No autoriza ni realiza pagos.</p>
            <Button size="sm" variant="secondary" onClick={reset}>
              Restablecer
            </Button>
          </div>
        </Card>
      </div>
    </Screen>
  );
}
