import { useEffect, useMemo, useRef, useState } from "react";
import { Badge, Button, Card, CheckboxField, Dialog, Money, Screen, ScreenHeader, SelectField, TextField } from "../../design-system";
import { moneyToCents, parseAmount } from "../../lib/money";
import { formatDate } from "../../lib/dates";
import { uid } from "../../lib/ids";
import {
  accumulatedLossBefore,
  latestClosePerPeriod,
  buildProfitDistributionDoc,
  pendingDistributionCents,
  proposeDistribution,
  type ProfitDistributionDoc,
} from "../../lib/profitDistribution";
import type { CloseSnapshotDoc } from "../../lib/closeAuthorization";
import { cardObligations, distributionAvailability, nextCardDue, purchaseCardCharges } from "../../lib/cardCycles";
import { compensatedDistribution, effectiveDistributionLiquidity, type CompensationElection, type ShareKey } from "../../lib/compensatedDistribution";
import { ownerReceivables, ownerEventsFromLedger, type CounterpartyBalance } from "../../lib/ownerReceivables";
import { loadOwnerLedgerEvents } from "../../app/firebase/firestoreData";
import { positionOfStore } from "../financial/position";
import {
  authorizeProfitDistribution,
  loadCloseReconciliations,
  loadClosesForStore,
  loadProfitDistributions,
  loadStoreProfitDistributions,
} from "../../app/firebase/firestoreData";
import { useStore } from "../../app/StoreProvider";
import type { CloseReconciliationDoc } from "../../lib/collectionReconciliation";

// #459 — REPARTO DE UTILIDADES (real): sobre un periodo CERRADO (#458).
// Resumen disponible por resultados, autorización exclusiva de la dueña del
// monto que ella decida (≤ máximo), motor canónico 50/30/20 de #128 sobre lo
// AUTORIZADO, historial del periodo. La liquidez desconocida nunca se afirma
// como cero ni como efectivo disponible. La simulación pura vive aparte
// (Simulador de reparto): aquí NO hay escenarios hipotéticos ni pagos.

const cents = (text: string): number => {
  const parsed = parseAmount(text);
  return parsed == null ? 0 : moneyToCents(parsed);
};

// #219 (Cierre/Reparto audit): a REAL money authorization never rounds a
// sub-cent fraction silently — the operator must see the rejection. Compare
// in PESOS after canonical rounding (same contract as Cobros/Compras).
const hasSubCentFraction = (text: string): boolean => {
  const parsed = parseAmount(text);
  return parsed != null && Math.abs(parsed - moneyToCents(parsed) / 100) > 1e-9;
};

const money = (value: number | null | undefined) =>
  value == null || !Number.isFinite(value)
    ? "No disponible"
    : `${value < 0 ? "−" : ""}$${(Math.abs(value) / 100).toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

type StoreLiquidityEvidence =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; storeId: string; reconciliations: CloseReconciliationDoc[]; distributions: Array<ProfitDistributionDoc & { id: string }> };

const MONTH_NAMES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

function periodLabel(period: string): string {
  const [year, month] = period.split("-").map(Number);
  return `${MONTH_NAMES[month - 1]} ${year}`;
}

export function ProfitDistributionScreen() {
  const { state, payments, financial, loadFinancialPosition, activeStore, draftOwnerId, stateStatus, retryStateLoad } = useStore();
  const [closes, setCloses] = useState<Array<CloseSnapshotDoc & { id: string }>>([]);
  const [distributions, setDistributions] = useState<Array<ProfitDistributionDoc & { id: string }>>([]);
  const [distributionLoad, setDistributionLoad] = useState<{ key: string; status: "loading" | "loaded" | "error" }>({ key: "", status: "loading" });
  const [distributionRetry, setDistributionRetry] = useState(0);
  const [period, setPeriod] = useState<string>("");
  const [amountText, setAmountText] = useState("");
  const [authorizing, setAuthorizing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [liquidityEvidence, setLiquidityEvidence] = useState<StoreLiquidityEvidence>({ status: "loading" });
  const [liquidityAttempt, setLiquidityAttempt] = useState(0);
  // #459 r5: authorizing money is a two-step action — the button only opens
  // the review; nothing writes without the explicit «Autorizar» confirmation
  // (AGENTS: seguridad antes que velocidad).
  const [review, setReview] = useState<{ amountCents: number; split: { ferCents: number; oliviaCents: number; investorCents: number } } | null>(null);
  // #459 r6: one STABLE intent id per attempt — a retry after a lost response
  // replays it (idempotent); a NEW authorization mints a fresh one, so two
  // legitimate authorizations of the same amount never collapse.
  const intentIdRef = useRef<string | null>(null);
  // #653: confirmed receivables (#652) feed the compensation elections. No
  // evidence read = no elections (unknown ≠ zero, never silently compensable).
  const [receivableParties, setReceivableParties] = useState<Array<Pick<CounterpartyBalance, "counterpartyId" | "balanceCents" | "state">> | null>(null);
  const [compensationParty, setCompensationParty] = useState<Partial<Record<ShareKey, string>>>({});
  const [provisionQuarterly, setProvisionQuarterly] = useState(false);

  useEffect(() => {
    let alive = true;
    if (!activeStore) return;
    loadClosesForStore(activeStore.id)
      .then((allLoaded) => {
        if (!alive) return;
        // v2 supersedes v1 (#202): the picker and the loss history see ONE
        // version per period — never double-counted.
        const latest = latestClosePerPeriod(allLoaded);
        setCloses(latest);
        setPeriod((current) => current || latest[latest.length - 1]?.period || "");
        setLoaded(true);
      })
      .catch(() => { if (alive) setLoaded(true); });
    return () => { alive = false; };
  }, [activeStore?.id]);

  useEffect(() => {
    let alive = true;
    if (!activeStore || !period) return;
    const key = `${activeStore.id}:${period}`;
    setDistributionLoad({ key, status: "loading" });
    loadProfitDistributions(activeStore.id, period)
      .then((list) => {
        if (!alive) return;
        setDistributions(list);
        setDistributionLoad({ key, status: "loaded" });
      })
      .catch(() => {
        if (!alive) return;
        setDistributionLoad({ key, status: "error" });
        setReview(null);
        intentIdRef.current = null;
      });
    return () => { alive = false; };
  }, [activeStore?.id, period, distributionRetry]);

  // #632 r2: the SAME liquidity view Inicio shows — committed funds and card
  // obligations must be visible HERE, where the money is authorized, not only
  // on the position card. Read-once loads; no listeners.
  useEffect(() => {
    if (activeStore && financial.status === "idle") void loadFinancialPosition();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeStore?.id, financial.status]);
  useEffect(() => {
    let alive = true;
    if (!activeStore) return;
    const storeId = activeStore.id;
    setLiquidityEvidence({ status: "loading" });
    Promise.all([loadStoreProfitDistributions(storeId), loadCloseReconciliations(storeId), loadOwnerLedgerEvents(storeId).catch(() => null)])
      .then(([distributions, reconciliations, ownerEvents]) => {
        if (!alive) return;
        setLiquidityEvidence({ status: "ready", storeId, distributions, reconciliations });
        // #653: only CONFIRMED receivable-class balances (never store
        // obligations) are offered for compensation; a failed read leaves
        // null = unknown, which offers no elections.
        setReceivableParties(ownerEvents === null ? null : ownerReceivables({ storeId, events: ownerEventsFromLedger(ownerEvents) })
          .counterparties
          .filter((c) => !c.isStoreObligation && c.balanceCents > 0)
          .map(({ counterpartyId, balanceCents, state }) => ({ counterpartyId, balanceCents, state })));
      })
      .catch(() => { if (alive) { setLiquidityEvidence({ status: "error" }); setReceivableParties(null); } });
    return () => { alive = false; };
  }, [activeStore?.id, liquidityAttempt]);
  const close = useMemo(() => closes.find((c) => c.period === period) ?? null, [closes, period]);
  const isOwner = !!activeStore?.ownerUid && activeStore.ownerUid === draftOwnerId;
  // #653 BLQ-3: never expose raw Firebase UIDs where the app already has a
  // readable convention — «Tú» for the current user, «Miembro …» for other
  // UIDs; treasury counterparty ids are short and stay as-is (DESIGN.md:50).
  const holderLabel = (id: string) =>
    id === draftOwnerId ? "Tú" : id.length >= 20 ? `Miembro ${id.slice(0, 8)}` : id;

  const lossBefore = useMemo(() => accumulatedLossBefore(closes, period || "~"), [closes, period]);
  const missingResultPeriods = useMemo(() => closes
    .filter((candidate) => candidate.period <= period && !Number.isFinite(candidate.totals.operatingResultCents))
    .map((candidate) => candidate.period), [closes, period]);
  const resultSourcesComplete = !!close && missingResultPeriods.length === 0;
  const distributionKey = activeStore && period ? `${activeStore.id}:${period}` : "";
  const distributionHistoryReady = distributionLoad.key === distributionKey && distributionLoad.status === "loaded";
  const distributionHistoryError = distributionLoad.key === distributionKey && distributionLoad.status === "error";
  const periodDistributionsReady = distributionHistoryReady;
  const alreadyAuthorized = useMemo(
    () => distributionHistoryReady ? distributions.reduce((sum, d) => sum + d.authorizedAmountCents, 0) : null,
    [distributions, distributionHistoryReady]
  );

  const proposal = useMemo(() => {
    if (!close || !resultSourcesComplete) return null;
    return proposeDistribution({
      operatingResultCents: close.totals.operatingResultCents,
      accumulatedLossCents: lossBefore,
      proposedAmountCents: cents(amountText),
    });
  }, [close, lossBefore, amountText, resultSourcesComplete]);

  // #632 r2: liquidity/obligations derived from the SAME evidence as Inicio.
  function calculateLiquidity(
    storeDistributions: Array<ProfitDistributionDoc & { id: string }>,
    reconciliations: CloseReconciliationDoc[]
  ) {
    if (!activeStore || financial.status !== "ready" || !financial.activatedAt || stateStatus !== "ready") return null;
    const storePurchases = state.purchases.filter((purchase) => purchase.storeId === activeStore.id);
    const storeExpenses = state.expenses.filter((expense) => expense.storeId === activeStore.id);
    const position = positionOfStore({
      activatedAt: financial.activatedAt,
      storeId: activeStore.id,
      payments,
      purchases: storePurchases,
      expenses: storeExpenses,
      cardPayments: financial.cardPayments,
      pointOperations: state.pointOperations ?? [],
    });
    const activatedDay = financial.activatedAt.slice(0, 10);
    const onOrAfterActivation = (date: string) => date.slice(0, 10) >= activatedDay;
    const cycles = cardObligations({
      charges: [
        // #632 r3 (dictamen M1): mixed-ticket purchases (#558) classify PER
        // TICKET through the shared helper — same source positionOfStore uses.
        ...storePurchases.filter((purchase) => onOrAfterActivation(purchase.date)).flatMap(purchaseCardCharges),
        ...storeExpenses.filter((expense) => onOrAfterActivation(expense.date)).map((expense) => ({ date: expense.date, cents: Math.round(expense.amount * 100), kind: "expense" as const, paymentMethod: expense.paymentMethod })),
      ],
      cardPayments: financial.cardPayments.filter((payment) => onOrAfterActivation(payment.date)).map((payment) => ({ date: payment.date, cents: payment.amountCents, cyclePeriod: payment.cyclePeriod, cycleEvidence: payment.cycleEvidence })),
      personalCharges: reconciliations.flatMap((doc_) => (doc_.personalCardCharges ?? []).filter((charge) => onOrAfterActivation(charge.date)).map((charge) => ({ date: charge.date, cents: charge.amountCents }))),
      statementConfirmations: reconciliations
      .filter((doc_) => typeof doc_.cardStatement?.businessCents === "number" || typeof doc_.cardStatement?.sharedCents === "number" || !!doc_.cardStatement?.dueDate)
        .map((doc_) => ({
          period: doc_.period,
          ...(typeof doc_.cardStatement?.businessCents === "number" ? { businessCents: doc_.cardStatement.businessCents } : {}),
          ...(typeof doc_.cardStatement?.sharedCents === "number" ? { sharedCents: doc_.cardStatement.sharedCents } : {}),
        ...(doc_.cardStatement?.dueDate ? { dueDate: doc_.cardStatement.dueDate } : {}),
        })),
    });
    const paidCentsByDistribution: Record<string, number> = {};
    for (const doc_ of reconciliations) {
      for (const transfer of doc_.priorDistributionTransfers ?? []) {
        if (!transfer.distributionId) continue;
        paidCentsByDistribution[transfer.distributionId] = (paidCentsByDistribution[transfer.distributionId] ?? 0) + transfer.amountCents;
      }
    }
    const committedCents = pendingDistributionCents(storeDistributions, paidCentsByDistribution);
    return {
      registeredCashCents: position.registeredCashCents,
      pendingCardObligationCents: cycles.pendingObligationCents,
      committedCents,
      cycles: cycles.cycles,
      view: distributionAvailability({
        registeredCashCents: position.registeredCashCents,
        pendingCardObligationCents: cycles.pendingObligationCents,
        pendingDistributionCents: committedCents,
      }),
    };
  }
  const liquidity = useMemo(() => {
    if (liquidityEvidence.status !== "ready" || liquidityEvidence.storeId !== activeStore?.id) return null;
    return calculateLiquidity(liquidityEvidence.distributions, liquidityEvidence.reconciliations);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeStore?.id, financial.status, financial.activatedAt, financial.cardPayments, stateStatus, state.purchases, state.expenses, state.pointOperations, payments, liquidityEvidence]);
  const availabilityReady = liquidity !== null;
  const availabilityFailed = liquidityEvidence.status === "error" || financial.status === "error" || stateStatus === "error";
  // #980: the ONE next-due figure — the reserve's nearest commitment, by
  // evidence (confirmed date first, nominal period otherwise).
  const nextDue = useMemo(() => (liquidity ? nextCardDue(liquidity.cycles) : null), [liquidity]);

  // #653 (devolución Testing 13-dic, B1) — mismo titular de extremo a extremo:
  // the store records which authorized counterparty holds each share; only
  // that party is offered (and accepted) for the share's compensation. A share
  // without a recorded holder is NEVER compensable — unknown is not "anyone".
  const holderByShare = activeStore?.distributionHolders;
  const holderOf = (shareKey: ShareKey) => holderByShare?.[shareKey];
  const elections: CompensationElection[] = useMemo(() => {
    if (!review || receivableParties === null) return [];
    const keys: ShareKey[] = ["ferCents", "oliviaCents", "investorCents"];
    return keys.flatMap((shareKey) => {
      const partyId = compensationParty[shareKey];
      if (!partyId) return [];
      if (holderOf(shareKey) !== partyId) return [];
      const party = receivableParties.find((candidate) => candidate.counterpartyId === partyId);
      if (!party) return [];
      const amount = Math.min(review.split[shareKey], party.balanceCents);
      return amount > 0 ? [{ shareKey, counterpartyId: partyId, amountCents: amount }] : [];
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [review, receivableParties, compensationParty, holderByShare]);
  const compensated = useMemo(() => {
    if (!review) return null;
    return compensatedDistribution({
      authorizedAmountCents: review.amountCents,
      split: review.split,
      receivables: receivableParties ?? [],
      elections,
      receivablesEvidenceStatus: receivableParties === null ? "unknown" : "confirmed",
      holderByShare,
    });
  }, [review, receivableParties, elections, holderByShare]);
  const effective = useMemo(() => {
    if (!liquidity || !compensated) return null;
    return effectiveDistributionLiquidity({
      registeredCashCents: liquidity.registeredCashCents,
      pendingCardObligationCents: liquidity.pendingCardObligationCents,
      pendingDistributionCents: liquidity.committedCents,
      netTransferCents: compensated.totalNetTransferCents,
      newReserveCents: provisionQuarterly ? review?.split.investorCents ?? 0 : 0,
    });
  }, [liquidity, compensated, provisionQuarterly, review]);
  // The strict #653 effective-capacity block applies to the COMPENSATED flow
  // it introduces (elections or explicit provisioning). Without them, the
  // approved #459/#632 contract stands: exceeding the suggested maximum warns
  // but remains the dueña's decision.
  const compensationActive = elections.length > 0 || provisionQuarterly;
  const compensationBlocked = compensationActive && compensated !== null && (compensated.blockers.length > 0 || effective === null || effective.status !== "ok");

  function retryAvailability() {
    setError(null);
    setLiquidityAttempt((attempt) => attempt + 1);
    setDistributionRetry((attempt) => attempt + 1);
    if (financial.status !== "ready") void loadFinancialPosition();
    if (stateStatus !== "ready") retryStateLoad();
  }

  async function confirmReview() {
    if (!activeStore || !close || !review || !availabilityReady || !periodDistributionsReady || !resultSourcesComplete || maxPending === null) return;
    // #653: a blocked compensation desglose (over-balance election, unknown
    // receivables evidence, or insufficient EFFECTIVE liquidity) never
    // authorizes — the callable revalidates the balances server-side anyway.
    if (compensationBlocked) return;
    setAuthorizing(true);
    setError(null);
    try {
      const [freshStoreDistributions, freshReconciliations] = await Promise.all([
        loadStoreProfitDistributions(activeStore.id),
        loadCloseReconciliations(activeStore.id),
      ]);
      let freshPeriodDistributions: Array<ProfitDistributionDoc & { id: string }>;
      try {
        freshPeriodDistributions = await loadProfitDistributions(activeStore.id, close.period);
      } catch {
        setDistributionLoad({ key: `${activeStore.id}:${close.period}`, status: "error" });
        setReview(null);
        intentIdRef.current = null;
        setError("No se autorizó el reparto. Reintenta la consulta del historial.");
        return;
      }
      const freshLiquidity = calculateLiquidity(freshStoreDistributions, freshReconciliations);
      if (!freshLiquidity) throw new Error("La evidencia financiera no está disponible.");
      const freshPending = Math.max(0, (proposal?.baseCents ?? 0) - freshPeriodDistributions.reduce((sum, item) => sum + item.authorizedAmountCents, 0));
      const evidenceChanged =
        JSON.stringify(freshStoreDistributions) !== JSON.stringify(liquidityEvidence.status === "ready" ? liquidityEvidence.distributions : []) ||
        JSON.stringify(freshReconciliations) !== JSON.stringify(liquidityEvidence.status === "ready" ? liquidityEvidence.reconciliations : []) ||
        JSON.stringify(freshPeriodDistributions) !== JSON.stringify(distributions) ||
        freshLiquidity.view.suggestedMaxDistributionCents !== liquidity?.view.suggestedMaxDistributionCents ||
        freshPending !== maxPending;
      setLiquidityEvidence({ status: "ready", storeId: activeStore.id, distributions: freshStoreDistributions, reconciliations: freshReconciliations });
      setDistributions(freshPeriodDistributions);
      setDistributionLoad({ key: `${activeStore.id}:${close.period}`, status: "loaded" });
      if (evidenceChanged) {
        setReview(null);
        intentIdRef.current = null;
        setError("La evidencia financiera cambió. Revisa nuevamente la disponibilidad antes de autorizar.");
        return;
      }
      const doc = buildProfitDistributionDoc({
        storeId: activeStore.id, period: close.period, closeId: close.id,
        authorizedAmountCents: review.amountCents, split: review.split,
        uid: draftOwnerId, now: new Date().toISOString(),
        intentId: intentIdRef.current ?? uid("dist"),
      });
      // #653 BLQ-2 (devolución Testing 13-dic): a callable REJECTION (wrong
      // holder, insufficient balance, used intent…) is the server's own
      // verdict — surfacing it as a generic "availability" error hides the
      // real cause. It gets its own surface with the faithful message; the
      // review stays so the operator can correct and retry.
      try {
        await authorizeProfitDistribution({ ...doc, compensations: elections });
      } catch (error) {
        setError(error instanceof Error ? error.message : "No se pudo autorizar el reparto. Inténtalo de nuevo.");
        return;
      }
      const updatedPeriodDistributions = await loadProfitDistributions(activeStore.id, close.period);
      setDistributions(updatedPeriodDistributions);
      setAmountText("");
      setReview(null);
      intentIdRef.current = null;
    } catch {
      setLiquidityEvidence({ status: "error" });
      setError("No se pudo verificar la disponibilidad; no se autorizó el reparto. Reintenta la lectura antes de revisar de nuevo.");
    } finally {
      setAuthorizing(false);
    }
  }
  const suggestedMax = liquidity?.view.suggestedMaxDistributionCents ?? null;
  const excessOverSuggested = review && suggestedMax !== null && review.amountCents > suggestedMax ? review.amountCents - suggestedMax : 0;

  if (!activeStore) return null;

  if (loaded && closes.length === 0) {
    return (
      <Screen>
        <ScreenHeader title="Reparto de utilidades" subtitle="Sobre periodos cerrados" />
        <div className="mx-auto max-w-5xl">
          <Card>
            <p className="text-sm text-on-surface-soft">
              Todavía no hay periodos con cierre oficial. El reparto real requiere un cierre autorizado por la dueña
              (Administración → Cierre mensual); para explorar escenarios usa el Simulador de reparto.
            </p>
          </Card>
        </div>
      </Screen>
    );
  }

  const baseCents = proposal?.baseCents ?? 0;
  const maxPending = proposal && alreadyAuthorized !== null ? Math.max(0, baseCents - alreadyAuthorized) : null;
  const proposalSplit = proposal?.split;


  return (
    <Screen>
      <ScreenHeader
        title="Reparto de utilidades"
        subtitle={close ? `Periodo: ${periodLabel(close.period)}` : "Cargando periodo…"}
        badge={close ? <Badge tone="success">Cerrado · v{close.version}</Badge> : undefined}
        action={
          <div className="w-56 max-w-full">
            <SelectField
              label="Periodo cerrado"
              value={period}
              onChange={(value) => { setPeriod(value); setAmountText(""); }}
              options={[...closes].reverse().map((c) => ({
                value: c.period,
                label: `${periodLabel(c.period)} · v${c.version}`,
              }))}
            />
          </div>
        }
      />
      <div className="mx-auto max-w-5xl space-y-4">
        <Card>
          <h3 className="text-sm font-semibold text-ink">Resumen disponible por resultados</h3>
          <div className="mt-2 space-y-1">
            <div className="flex items-baseline justify-between text-sm">
              <span className="text-on-surface-soft">Utilidad operativa del periodo</span>
              <span className="tnum">{money(close?.totals.operatingResultCents)}</span>
            </div>
            <div className="flex items-baseline justify-between text-sm">
              <span className="text-on-surface-soft">Pérdidas previas compensadas</span>
              <span className="tnum">{resultSourcesComplete ? money(-lossBefore) : "No disponible"}</span>
            </div>
            {distributionHistoryReady ? (
              <>
                <div className="flex items-baseline justify-between text-sm">
                  <span className="text-on-surface-soft">Utilidad ya autorizada</span>
                  <span className="tnum">{money(-alreadyAuthorized!)}</span>
                </div>
                <div className="flex items-baseline justify-between text-sm border-t border-rule pt-1 font-semibold">
                  <span className="text-ink">Máximo por resultados pendiente</span>
                  <span className="tnum">{money(maxPending!)}</span>
                </div>
              </>
            ) : (
              <div className="mt-2 rounded-md border border-warning/30 bg-warning/5 p-3 text-sm" role={distributionHistoryError ? "alert" : "status"}>
                {distributionHistoryError ? (
                  <>
                    <p className="font-semibold text-ink">No se pudo consultar el historial de repartos de este periodo.</p>
                    <p className="mt-1 text-xs text-on-surface-soft">El importe ya autorizado y el máximo disponible son desconocidos. La autorización permanece bloqueada hasta completar la consulta.</p>
                    <Button className="mt-2" variant="secondary" onClick={() => setDistributionRetry((retry) => retry + 1)}>Reintentar consulta del historial</Button>
                  </>
                ) : <p className="text-on-surface-soft">Consultando historial de repartos…</p>}
              </div>
            )}
          </div>
          {close && !resultSourcesComplete && (
            <p role="alert" className="mt-2 text-xs text-danger">
              Falta el resultado del periodo en el cierre de {missingResultPeriods.map(periodLabel).join(", ")}. Revisa esos cierres y solicita una versión corregida antes de autorizar.
            </p>
          )}
          {liquidity ? (
            <div className="mt-3 border-t border-rule pt-2 space-y-1">
              <p className="text-xs font-semibold text-ink">Disponibilidad para reparto</p>
              <p className="text-xs text-on-surface-soft">
                La reserva de tarjeta toma el mayor entre cargos registrados y el importe de negocio confirmado en el estado de cuenta; resta los pagos registrados.
              </p>
              <div className="flex items-baseline justify-between text-xs">
                <span className="text-on-surface-soft">Caja registrada</span>
                <span className="tnum">{money(liquidity.registeredCashCents)}</span>
              </div>
              <div className="flex items-baseline justify-between text-xs">
                <span className="text-on-surface-soft">Obligación pendiente por ciclos de tarjeta</span>
                <span className="tnum">{money(liquidity.pendingCardObligationCents)}</span>
              </div>
              {nextDue?.period && (
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-xs">
                  <span className="text-on-surface-soft">Próximo vencimiento</span>
                  <span className="tnum">
                    {nextDue.dueDate
                      ? `${formatDate(nextDue.dueDate)} (confirmada)`
                      : `corte ${nextDue.period} · fecha por confirmar`}
                    {" · "}{money(nextDue.pendingCents)}
                  </span>
                </div>
              )}
              <div className="flex items-baseline justify-between text-xs">
                <span className="text-on-surface-soft">Repartos comprometidos sin pagar</span>
                <span className="tnum">{money(liquidity.committedCents)}</span>
              </div>
              <div className="flex items-baseline justify-between text-xs border-t border-rule/60 pt-1 font-semibold">
                <span className="text-ink">Para repartir se sugiere hasta</span>
                <span className="tnum">{money(liquidity.view.suggestedMaxDistributionCents)}</span>
              </div>
              {liquidity.view.restrictions.length > 0 && (
                <ul className="space-y-0.5">
                  {liquidity.view.restrictions.map((restriction) => (
                    <li key={restriction} className="text-xs text-on-surface-soft">· {restriction}</li>
                  ))}
                </ul>
              )}
              {liquidity.cycles.length > 0 && (
                <ul className="space-y-0.5 border-t border-rule/60 pt-1">
                  {liquidity.cycles.map((cycle) => (
                    <li key={cycle.period} className="flex flex-wrap justify-between gap-x-3 text-xs text-on-surface-soft">
                      <span>Corte nominal {cycle.period} (estimada) · Fecha límite {cycle.dueDate ?? "desconocida"}</span>
                      <span>Pago efectivo {cycle.paymentDates.length ? cycle.paymentDates.join(", ") : "sin pagos registrados"} · pendiente {money(cycle.pendingCents)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : availabilityFailed ? (
            <div role="alert" className="mt-2 flex flex-wrap items-center gap-2">
              <p className="text-xs text-danger">No se pudo verificar la disponibilidad para repartir.</p>
              <Button variant="ghost" size="sm" onClick={retryAvailability}>Reintentar</Button>
            </div>
          ) : liquidityEvidence.status === "loading" || financial.status === "loading" || stateStatus === "loading" ? (
            <p role="status" className="mt-2 text-xs text-on-surface-soft">Cargando obligaciones y repartos comprometidos…</p>
          ) : (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <p className="text-xs text-on-surface-soft">
                Liquidez y obligaciones: no confirmadas — no se puede autorizar hasta verificar caja, obligaciones y compromisos (#279).
              </p>
              <Button variant="ghost" size="sm" onClick={retryAvailability}>Reintentar verificación</Button>
            </div>
          )}
        </Card>

        <Card>
          <h3 className="text-sm font-semibold text-ink">¿Cuánto desea autorizar?</h3>
          {isOwner ? (
            <>
              <div className="mt-2 max-w-xs">
                <TextField
                  label="Importe a autorizar"
                  inputMode="decimal"
                  value={amountText}
                  onChange={(event) => setAmountText(event.target.value)}
                  disabled={!periodDistributionsReady || !resultSourcesComplete}
                  hint={maxPending === null ? "Máximo no disponible hasta consultar el historial" : "Hasta " + money(maxPending) + " por resultados"}
                />
              </div>
              {!periodDistributionsReady && (
                <div role={distributionHistoryError ? "alert" : "status"} className="mt-2 flex flex-wrap items-center gap-2">
                  <p className={distributionHistoryError ? "text-xs text-danger" : "text-xs text-on-surface-soft"}>
                    {distributionHistoryError ? "No se pudo cargar el historial de repartos; no se puede calcular lo que sigue pendiente." : "Cargando el historial de repartos…"}
                  </p>
                  {distributionHistoryError && (
                    <Button variant="ghost" size="sm" onClick={() => setDistributionRetry((attempt) => attempt + 1)}>Reintentar</Button>
                  )}
                </div>
              )}
              {proposalSplit && maxPending !== null && cents(amountText) > 0 && (
                <div className="mt-3 space-y-1">
                  <p className="text-xs font-semibold text-on-surface-soft">Distribución propuesta sobre lo autorizado</p>
                  <div className="flex items-baseline justify-between text-sm">
                    <span className="text-ink">Fer 50%</span><span className="tnum">{money(proposalSplit.ferCents)}</span>
                  </div>
                  <div className="flex items-baseline justify-between text-sm">
                    <span className="text-ink">Fondo Olivia 30%</span><span className="tnum">{money(proposalSplit.oliviaCents)}</span>
                  </div>
                  <div className="flex items-baseline justify-between text-sm">
                    <span className="text-ink">Inversionista 20%</span><span className="tnum">{money(proposalSplit.investorCents)}</span>
                  </div>
                  <div className="flex items-baseline justify-between text-sm border-t border-rule pt-1">
                    <span className="text-on-surface-soft">Remanente sin autorizar</span>
                    <span className="tnum">{money(Math.max(0, (maxPending ?? 0) - cents(amountText)))}</span>
                  </div>
                </div>
              )}
              {maxPending !== null && cents(amountText) > maxPending && !hasSubCentFraction(amountText) && (
                <p className="mt-2 text-xs text-danger">El importe supera el máximo por resultados pendiente.</p>
              )}
              {hasSubCentFraction(amountText) && (
                <p className="mt-2 text-xs text-danger">Escribe el importe en pesos con centavos (máximo dos decimales).</p>
              )}
              <Button
                className="mt-3"
                disabled={!periodDistributionsReady || maxPending === null || !resultSourcesComplete || authorizing || !availabilityReady || hasSubCentFraction(amountText) || cents(amountText) <= 0 || cents(amountText) > maxPending || !close}
                onClick={() => {
                  if (!close || !distributionHistoryReady || !resultSourcesComplete || maxPending === null) return;
                  const amount = cents(amountText);
                  const split = proposeDistribution({
                    operatingResultCents: close.totals.operatingResultCents,
                    accumulatedLossCents: lossBefore,
                    proposedAmountCents: amount,
                  }).split;
                  // The intent is born WITH the review: a cancelled/failed
                  // attempt never lends its identity to a different amount
                  // later (review r6 minor 2).
                  intentIdRef.current = uid("dist");
                  // #653: each fresh review starts without elections — a
                  // cancelled attempt never lends its choices to another.
                  setCompensationParty({});
                  setProvisionQuarterly(false);
                  setReview({ amountCents: amount, split });
                }}
              >
                Revisar y autorizar reparto
              </Button>
              {error && <p className="mt-2 text-xs text-danger">{error}</p>}

              <Dialog
                open={review !== null}
                title="Autorizar reparto"
                onClose={() => { if (!authorizing) setReview(null); }}
                footer={
                  <>
                    <Button variant="ghost" disabled={authorizing} onClick={() => setReview(null)}>Cancelar</Button>
                    <Button
                      disabled={authorizing || !availabilityReady || !periodDistributionsReady || !resultSourcesComplete || maxPending === null || compensationBlocked}
                      onClick={() => void confirmReview()}
                    >                      {authorizing ? "Autorizando…" : "Autorizar"}
                    </Button>
                  </>
                }
              >
                <p className="text-sm text-on-surface-soft">
                  Se autoriza repartir <strong><Money exact amount={(review?.amountCents ?? 0) / 100} /></strong> de
                  la utilidad de {periodLabel(close?.period ?? "")} con el reparto propuesto:
                </p>
                {availabilityFailed && (
                  <div role="alert" className="mt-2 flex flex-wrap items-center gap-2">
                    <p className="text-sm text-danger">No se pudo verificar la disponibilidad. No se autorizó el reparto.</p>
                    <Button variant="ghost" size="sm" disabled={authorizing} onClick={retryAvailability}>Reintentar verificación</Button>
                  </div>
                )}
                {error && !availabilityFailed && <p role="alert" className="mt-2 text-sm text-danger">{error}</p>}
                <ul className="mt-2 space-y-1 text-sm">
                  <li className="flex items-baseline justify-between"><span>Fer 50%</span><span className="tnum"><Money exact amount={(review?.split.ferCents ?? 0) / 100} /></span></li>
                  <li className="flex items-baseline justify-between"><span>Fondo Olivia 30%</span><span className="tnum"><Money exact amount={(review?.split.oliviaCents ?? 0) / 100} /></span></li>
                  <li className="flex items-baseline justify-between"><span>Inversionista 20%</span><span className="tnum"><Money exact amount={(review?.split.investorCents ?? 0) / 100} /></span></li>
                </ul>

                {review && (
                  <div className="mt-3 space-y-2 border-t border-rule pt-2">
                    <p className="text-xs font-semibold text-ink">Compensación contra saldos por cobrar confirmados</p>
                    {receivableParties === null ? (
                      <p className="text-xs text-on-surface-soft">
                        No se pudo leer el historial de cuentas por cobrar: desconocido, no cero. Sin compensación; reintenta la verificación si deseas compensar.
                      </p>
                    ) : receivableParties.length === 0 ? (
                      <p className="text-xs text-on-surface-soft">Ninguna contraparte tiene saldo por cobrar confirmado pendiente.</p>
                    ) : (
                      <div className="space-y-1">
                        {(["ferCents", "oliviaCents", "investorCents"] as const).map((shareKey) => {
                          const label = shareKey === "ferCents" ? "Fer 50%" : shareKey === "oliviaCents" ? "Fondo Olivia 30%" : "Inversionista 20%";
                          // B1: only the share's RECORDED holder is offered —
                          // a cross-holder choice is impossible in the UI, not
                          // merely warned about.
                          const holder = holderByShare?.[shareKey];
                          const holderParty = holder ? receivableParties.find((party) => party.counterpartyId === holder) : undefined;
                          return (
                            <div key={shareKey} className="flex flex-wrap items-center justify-between gap-2">
                              <span className="text-xs text-on-surface-soft">{label}</span>
                              <div className="w-56 max-w-full">
                                {!holder ? (
                                  <p className="text-xs text-on-surface-soft">
                                    Titular no registrado: registra quién recibe esta participación en Tienda → Administrar tienda → «Reparto — titulares de participación» para poder compensarla.
                                  </p>
                                ) : !holderParty || holderParty.balanceCents <= 0 ? (
                                  <p className="text-xs text-on-surface-soft">Sin deuda por cobrar confirmada del titular {holderLabel(holder)}.</p>
                                ) : (
                                  <SelectField
                                    label="Compensar deuda de"
                                    value={compensationParty[shareKey] ?? ""}
                                    onChange={(value) => setCompensationParty((current) => ({ ...current, [shareKey]: value }))}
                                    options={[
                                      { value: "", label: "Sin compensación" },
                                      { value: holderParty.counterpartyId, label: `${holderLabel(holderParty.counterpartyId)} · debe ${money(holderParty.balanceCents)}` },
                                    ]}
                                  />
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                    {compensated && compensated.totalCompensatedCents > 0 && (
                      <div className="space-y-1 rounded-md border border-rule/60 p-2 text-xs">
                        <p className="font-semibold text-ink">Desglose con compensación</p>
                        {(["ferCents", "oliviaCents", "investorCents"] as const).map((shareKey) => {
                          const share = compensated.shares[shareKey];
                          if (share.compensatedCents === 0 && share.eligibleDebtCents === 0) return null;
                          const label = shareKey === "ferCents" ? "Fer" : shareKey === "oliviaCents" ? "Fondo Olivia" : "Inversionista";
                          return (
                            <p key={shareKey} className="text-on-surface-soft">
                              {label}: bruto {money(share.grossCents)} − compensado {money(share.compensatedCents)} = neto a transferir {money(share.netTransferCents)} · saldo por cobrar restante {money(share.receivableRemainingCents)}
                            </p>
                          );
                        })}
                        <p className="font-semibold text-ink">
                          Total compensado {money(compensated.totalCompensatedCents)} · total neto a transferir {money(compensated.totalNetTransferCents)}
                        </p>
                        <p className="text-on-surface-soft">
                          La compensación no registra depósito ni cambia la utilidad; queda como evento auditable vinculado a esta autorización.
                        </p>
                      </div>
                    )}
                    <div className="max-w-md">
                      <CheckboxField
                        label="Provisionar el pago trimestral del inversionista"
                        caption="Cuenta la reserva nueva al validar la capacidad de esta autorización."
                        checked={provisionQuarterly}
                        onChange={setProvisionQuarterly}
                      />
                    </div>
                    {effective && (
                      <p className={effective.status === "ok" ? "text-xs text-on-surface-soft" : "text-xs text-danger"} role={effective.status === "ok" ? undefined : "alert"}>
                        Capacidad: salidas y reservas nuevas {money(effective.requiredCents)} de fondos utilizables {money(effective.availableCents)}
                        {effective.status !== "ok" && " — bloqueado."}
                      </p>
                    )}
                    {compensated?.blockers.map((blocker) => (
                      <p key={blocker} role="alert" className="text-xs text-danger">{blocker}</p>
                    ))}
                  </div>
                )}
                {excessOverSuggested > 0 && (
                  <p role="alert" className="mt-2 text-sm text-warning">
                    Supera el efectivo libre sugerido por {money(excessOverSuggested)} (sugerido: {money(suggestedMax ?? 0)} tras obligaciones
                    de tarjeta y repartos comprometidos). La decisión sigue siendo tuya: confirma que hay caja más allá de la registrada.
                  </p>
                )}
                <p className="mt-2 text-xs text-on-surface-soft">
                  Solo la dueña puede autorizar; la operación queda firmada a su nombre en el historial del periodo.
                </p>
              </Dialog>
            </>
          ) : (
            <p className="mt-1 text-xs text-on-surface-soft">Solo la dueña de la tienda puede autorizar un reparto.</p>
          )}
        </Card>

        {distributionHistoryReady && distributions.length > 0 && (
          <Card>
            <h3 className="text-sm font-semibold text-ink">Historial del periodo</h3>
            <div className="mt-2 space-y-1">
              {distributions.map((d) => (
                <div key={d.id} className="flex items-baseline justify-between text-sm border-b border-rule/60 py-1">
                  <span className="text-on-surface-soft">
                    Autorizado {d.authorizedAt.slice(0, 10)} · Fer {money(d.split.ferCents)} · Olivia {money(d.split.oliviaCents)} · Inversionista {money(d.split.investorCents)}
                  </span>
                  <span className="tnum">{money(d.authorizedAmountCents)}</span>
                </div>
              ))}
            </div>
            <p className="mt-2 text-xs text-on-surface-soft">
              Reservas y pagos reales se registran sobre estas autorizaciones; el histórico es inmutable.
            </p>
          </Card>
        )}
      </div>
    </Screen>
  );
}
