// #184 — Gastos sueltos: register a real outlay in seconds ($15 without
// choosing a purchase), classify it, and associate it later — explicitly,
// with a preview before confirming. Supplies show their stash and consume
// in one tap. Mobile-first; every step explains itself in Spanish.
import { useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "../../app/StoreProvider";
import {
  Badge,
  Button,
  Card,
  CheckboxField,
  Dialog,
  EmptyState,
  EntityCard,
  Money,
  FormRow,
  Screen,
  ScreenHeader,
  SelectField,
  FileButton,
  Sheet,
  TextField,
  useToast,
} from "../../design-system";
import { formatDate } from "../../lib/dates";
import { navigate } from "../../lib/router";
import { uid } from "../../lib/ids";
import { moneyToCents, sanitizeMoneyInput, formatMoneyExact } from "../../lib/money";
import { lastPaymentMethodUsed, PURCHASE_PAYMENT_METHOD_LABEL } from "../financial/position";
import type { PurchasePaymentMethod } from "../../types";
import { orderAmountCents } from "../../lib/orderMoney";
import { effectivePurchaseStatus } from "../../types";
import {
  LOOSE_EXPENSE_CATEGORY_LABEL,
  type ExpenseAssignment,
  type LooseExpense,
  type LooseExpenseCategory,
  type Order,
  type Purchase,
} from "../../types";
import {
  pendingAssignmentCents,
  supplyChargeCents,
  planAllocation,
  supplyAvailableQuantity,
  supplyAverageUnitCostCents,
} from "../../lib/expenses";
import { pendingMethodQueue, type PendingMethodKind, type PendingMethodRow } from "../../lib/financialMethodQueue";
import { possibleDuplicates, type DuplicateCandidate } from "../../lib/expenseDuplicates";
import { expenseCaptureEffect } from "../../lib/expenseCaptureEffect";
import { saveExpenseDraft, loadExpenseDraft, clearExpenseDraft, expenseDraftHasContent } from "../../lib/expenseDraft";
import { useListRestore } from "../../lib/listRestore";
import { expenseFolios, expenseInMonth, expenseMonthKeyOf, expenseMonthOptions } from "../../lib/expenseFilters";
import { monthLabelOf } from "../../lib/dates";
import { cdmxToday } from "../../lib/monthlyClose";
import {
  uploadExpenseReceipt,
  openExpenseReceipt,
  deleteExpenseReceipt,
} from "../../app/firebase/expenseReceipt";

export function ExpensesScreen() {
  const { state, activeStore, saveExpense, financial } = useStore();
  // #279: the payment method is captured ONCE with the expense; the default
  // is contextual (the store's most recent classified record).
  const defaultMethod = lastPaymentMethodUsed({ purchases: state.purchases, expenses: state.expenses });
  const [paymentMethod, setPaymentMethod] = useState<PurchasePaymentMethod | "">("");
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<LooseExpense | null>(null);
  const [busy, setBusy] = useState(false);
  const [amountText, setAmountText] = useState("");
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState<LooseExpenseCategory>("operation");
  const [quantityText, setQuantityText] = useState("");
  const [simplified, setSimplified] = useState(false);
  // #655: the confirmation behind the possible-duplicate alert (never saves
  // by itself), the restored-draft notice, and the double-submit lock.
  const [dupCandidates, setDupCandidates] = useState<DuplicateCandidate[] | null>(null);
  const [draftRestored, setDraftRestored] = useState(false);
  const [receiptBusy, setReceiptBusy] = useState(false);
  const submitLock = useRef(false);
  // #655 M2: the temporary object URL of the receipt currently being viewed.
  const receiptUrl = useRef<string | null>(null);
  useEffect(() => () => {
    if (receiptUrl.current) URL.revokeObjectURL(receiptUrl.current);
  }, []);

  const expenses = useMemo(
    () => state.expenses.filter((expense) => expense.storeId === activeStore?.id).sort((a, b) => b.date.localeCompare(a.date)),
    [state.expenses, activeStore?.id]
  );

  // #868: the Productos toolbar pattern over the ALREADY-loaded source —
  // search + filters + count + clear, session-scoped context via
  // useListRestore. Nothing here re-queries per keystroke; totals distinguish
  // the filtered view from the unfiltered total (never from the period's).
  // #980: `month` is the WORKING period — "" means the current CDMX month;
  // "todos" keeps the whole history one tap away and «Sin fecha válida»
  // keeps malformed-date records reachable, never hidden.
  type ExpenseToolbarFilters = { search: string; category: string; method: string; sort: "date" | "amount"; desc: boolean; month: string };
  const { filters, setFilters } = useListRestore<ExpenseToolbarFilters>(`expenses:${activeStore?.id ?? ""}`, {
    search: "", category: "", method: "", sort: "date", desc: true, month: "",
  });
  const setFilter = <K extends keyof typeof filters>(key: K, value: (typeof filters)[K]) =>
    setFilters((prev) => ({ ...prev, [key]: value }));
  const filterActive = !!filters.search.trim() || !!filters.category || !!filters.method;
  const todayKey = expenseMonthKeyOf(cdmxToday());
  const effectiveMonth = filters.month || todayKey || "todos";
  const monthOptions = useMemo(() => expenseMonthOptions(expenses, cdmxToday()), [expenses]);
  const monthActive = effectiveMonth !== "todos";
  const monthRows = useMemo(() => expenses.filter((expense) => expenseInMonth(expense, effectiveMonth)), [expenses, effectiveMonth]);
  const monthLabelText = monthOptions.find((option) => option.value === effectiveMonth)?.label ?? monthLabelOf(effectiveMonth);
  // #980 r2 (F3): folios depend only on the id set — computed once per list,
  // not per keystroke.
  const folioById = useMemo(() => expenseFolios(expenses.map((expense) => expense.id)), [expenses]);
  const filteredExpenses = useMemo(() => {
    const needle = filters.search.trim().toLowerCase();
    const rows = expenses.filter((expense) => {
      if (!expenseInMonth(expense, effectiveMonth)) return false;
      if (filters.category && expense.category !== filters.category) return false;
      // #868 QA: the "__none" sentinel means unclassified — unassigned methods
      // are stored as undefined/empty, not as the sentinel itself.
      const methodNeedle = filters.method === "__none" ? "" : filters.method;
      if (filters.method && (expense.paymentMethod ?? "") !== methodNeedle) return false;
      if (!needle) return true;
      // #868 QA: the SAME derivation the close shows (monthlyClose.ts + the
      // drilldown's display rule) — one visible identifier, one canonical function.
      const haystack = `${expense.description ?? ""} ${LOOSE_EXPENSE_CATEGORY_LABEL[expense.category] ?? ""} ${expense.paymentMethod ? PURCHASE_PAYMENT_METHOD_LABEL[expense.paymentMethod] ?? "" : ""} ${folioById[expense.id] ?? ""} ${expense.date}`.toLowerCase();
      return haystack.includes(needle);
    });
    const direction = filters.desc ? -1 : 1;
    return rows.sort((a, b) => filters.sort === "amount"
      ? direction * (a.amount - b.amount)
      : direction * a.date.localeCompare(b.date) || direction * a.id.localeCompare(b.id));
  }, [expenses, filters, effectiveMonth, folioById]);
  // #868 QA P3: canonical per-row cent rounding (Σ round(row) ≠ round(Σ)).
  const sumCents = (rows: typeof expenses) => rows.reduce((total, expense) => total + orderAmountCents(expense.amount), 0);
  const filteredSumCents = sumCents(filteredExpenses);
  const totalSumCents = sumCents(expenses);
  const money = (cents: number) => `$${(cents / 100).toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  // #980: opened from a close's «Ver gasto», the close's period is INHERITED
  // (?mes=YYYY-MM) and the exact record opens for review (?gasto=<id>) —
  // traceability with context preserved, no re-search.
  const queryMonthApplied = useRef(false);
  useEffect(() => {
    if (queryMonthApplied.current) return;
    const mes = new URLSearchParams(window.location.search).get("mes");
    if (mes && /^\d{4}-\d{2}$/.test(mes)) {
      queryMonthApplied.current = true;
      setFilters((prev) => ({ ...prev, month: mes }));
    }
  }, [setFilters]);
  const gastoFromQuery = useRef<string | null>(null);
  useEffect(() => {
    const gastoId = new URLSearchParams(window.location.search).get("gasto");
    if (!gastoId || gastoFromQuery.current === gastoId || !activeStore) return;
    const expense = state.expenses.find((item) => item.id === gastoId && item.storeId === activeStore.id);
    if (!expense) return;
    gastoFromQuery.current = gastoId;
    openEdit(expense);
  }, [activeStore, state.expenses]); // eslint-disable-line react-hooks/exhaustive-deps

  // #655: tickets/expenses captured without a payment method are a PENDING
  // state — derived from synced data, no extra reads. The queue shows the
  // exact original figures and the direct action; a pending method is never
  // silently counted as cash or zero.
  const methodQueue = useMemo(
    () => (activeStore ? pendingMethodQueue({ storeId: activeStore.id, purchases: state.purchases, expenses: state.expenses }) : { rows: [], totalCents: 0 }),
    [activeStore, state.purchases, state.expenses]
  );

  function openCreate() {
    setEditing(null);
    setDupCandidates(null);
    // #655 (AC "borrador y navegación recuperables"): an in-progress capture
    // survives navigation. The draft holds RAW capture strings — never money
    // math — and an untouched form is not a draft worth announcing.
    const saved = activeStore ? loadExpenseDraft(activeStore.id) : null;
    if (saved && expenseDraftHasContent(saved)) {
      setAmountText(saved.amountText);
      setDate(saved.date);
      setDescription(saved.description);
      setCategory(saved.category);
      setQuantityText(saved.quantityText);
      setSimplified(saved.simplified);
      setPaymentMethod((saved.paymentMethod as PurchasePaymentMethod | "") || "");
      setDraftRestored(true);
    } else {
      setAmountText(""); setDescription(""); setQuantityText(""); setSimplified(false);
      setCategory("operation");
      setDate(new Date().toISOString().slice(0, 10));
      setDraftRestored(false);
      // #279 QA (MAYOR-2): the contextual default is SELECTED, not suggested
      // by a label — an untouched form saves the classification it displays.
      setPaymentMethod(defaultMethod ?? "");
    }
    setOpen(true);
  }

  function discardDraft() {
    if (activeStore) clearExpenseDraft(activeStore.id);
    setAmountText(""); setDescription(""); setQuantityText(""); setSimplified(false);
    setCategory("operation");
    setDate(new Date().toISOString().slice(0, 10));
    setPaymentMethod(defaultMethod ?? "");
    setDraftRestored(false);
  }

  // #655: while a NEW capture is open, every keystroke persists the raw
  // draft (approved localStorage draft slot). An EDIT of an existing expense
  // is evidence — never drafted, never overwritten by this effect.
  useEffect(() => {
    if (!open || editing || !activeStore) return;
    saveExpenseDraft(activeStore.id, { amountText, date, description, category, quantityText, simplified, paymentMethod });
  }, [open, editing, activeStore, amountText, date, description, category, quantityText, simplified, paymentMethod]);

  function openEdit(expense: LooseExpense) {
    setEditing(expense);
    setAmountText(String(expense.amount));
    setDate(expense.date);
    setDescription(expense.description ?? "");
    setCategory(expense.category);
    setQuantityText(expense.supply ? String(expense.supply.quantityInitial) : "");
    setSimplified(!!expense.simplifiedOperation);
    // #279 QA (MAYOR-3): the payment method is the classification an
    // unclassified expense can still receive — editable while unlocked.
    setPaymentMethod(expense.paymentMethod ?? "");
    setOpen(true);
  }

  // #257: with assignments, consumptions or an existing stash the
  // classification is locked evidence — the controls reflect it instead of
  // accepting changes the save silently discards (adversarial finding C).
  const locked = !!editing && (
    (editing.assignments ?? []).length > 0 ||
    (editing.supply?.consumptions ?? []).length > 0 ||
    !!editing.supply
  );

  // #655: private receipt evidence attached to the SAME record (the origin
  // correction) — never a second expense. The upload lands first; the field
  // save keeps amount/date immutable (provider contract), so attaching
  // evidence can never rewrite figures. Available while editing regardless
  // of the classification lock: evidence does not change classifications.
  async function attachReceipt(file: File) {
    if (!editing || !activeStore) return;
    setReceiptBusy(true);
    let uploadedPath: string | undefined;
    try {
      const upload = await uploadExpenseReceipt({ storeId: activeStore.id, expenseId: editing.id, file });
      uploadedPath = upload.path;
      const withReceipt = { ...editing, receiptPath: upload.path, receiptName: upload.name };
      await saveExpense(withReceipt);
      setEditing(withReceipt);
      toast.success("Comprobante adjuntado al gasto.");
    } catch (error) {
      // qa-20261218-01 M1: the record save failed AFTER a successful upload —
      // best-effort cleanup of the just-uploaded object so no orphan evidence
      // survives a record that never referenced it. Rules allow delete only
      // for the owner: a member's cleanup may itself fail, and staying silent
      // keeps the operator's real error front and center.
      if (uploadedPath) {
        try { await deleteExpenseReceipt(uploadedPath); } catch { /* best-effort */ }
      }
      toast.error(error instanceof Error && error.message ? error.message : "No se pudo adjuntar el comprobante.");
    } finally {
      setReceiptBusy(false);
    }
  }

  async function viewReceipt() {
    if (!editing?.receiptPath) return;
    try {
      const url = await openExpenseReceipt(editing.receiptPath);
      // qa-20261218-01 M2: object URLs are temporary — revoke the previous
      // one when a new receipt opens, and the last one on unmount.
      if (receiptUrl.current) URL.revokeObjectURL(receiptUrl.current);
      receiptUrl.current = url;
      window.open(url, "_blank");
    } catch {
      toast.error("No se pudo abrir el comprobante.");
    }
  }

  async function removeReceipt() {
    if (!editing?.receiptPath) return;
    setReceiptBusy(true);
    try {
      await deleteExpenseReceipt(editing.receiptPath);
      const withoutReceipt = { ...editing, receiptPath: undefined, receiptName: undefined };
      await saveExpense(withoutReceipt);
      setEditing(withoutReceipt);
      toast.success("Comprobante quitado.");
    } catch {
      // Rules: delete is owner-only. The operator gets the reason, not silence.
      toast.error("Solo la dueña puede quitar un comprobante; puede reemplazarlo subiendo otro.");
    } finally {
      setReceiptBusy(false);
    }
  }

  // #655: the summarized effect BEFORE saving — destination and money per the
  // SAME classification the position and the close use. Hidden while empty.
  // M4: the position only counts outflows from its activation (onOrAfter);
  // when that activation is already loaded, the annotation says so.
  const effect = useMemo(
    () => expenseCaptureEffect({
      amount: Number(amountText),
      category,
      simplified,
      quantity: quantityText ? Math.round(Number(quantityText)) : undefined,
      paymentMethod,
      expenseDate: date,
      activatedAt: financial?.status === "ready" ? financial.activatedAt : undefined,
    }),
    [amountText, category, simplified, quantityText, paymentMethod, date, financial]
  );

  async function submit(options: { forceSave?: boolean } = {}) {
    // AC "doble envío de una misma intención no duplica": the state flag
    // alone is too late for two clicks in the same tick — a ref lock is.
    if (submitLock.current) return;
    submitLock.current = true;
    try {
      await runSubmit(options);
    } finally {
      submitLock.current = false;
    }
  }

  async function runSubmit({ forceSave }: { forceSave?: boolean }) {
    const amount = Number(amountText);
    if (!Number.isFinite(amount) || amount <= 0) {
      toast.error("Captura un importe mayor que cero.");
      return;
    }
    // Adversarial finding B: a huge amount survives validation and later
    // breaks the list render (cents overflow) on every load — reject it here.
    if (amount > 10_000_000) {
      toast.error("El importe es demasiado grande para registrarlo.");
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      toast.error("La fecha del gasto no es válida.");
      return;
    }
    // #255/#257: units are only demanded when a consumable supply stash is
    // being decided here — simplified supplies skip them, an existing supply
    // keeps its original units (evidence), and a locked expense cannot
    // reclassify so it never decides a stash.
    const editingExistingSupply = !!(editing && editing.supply);
    if (category === "supplies" && !simplified && !editingExistingSupply && !locked) {
      const quantity = Math.round(Number(quantityText));
      if (!Number.isSafeInteger(quantity) || quantity < 1) {
        toast.error("Captura cuántas unidades compraste (p. ej. 100 bolsas).");
        return;
      }
    }
    if (editing) {
      setDupCandidates(null);
      // Classification edit: amount/date are evidence (immutable); category
      // changes only while nothing has been assigned or consumed (locked).
      setBusy(true);
      try {
        await saveExpense({
          ...editing,
          description: description.trim() || undefined,
          category: locked ? editing.category : category,
          // #279 QA (MAYOR-3): the method edit IS the classification path.
          paymentMethod: paymentMethod || undefined,
          // R1: the simplified treatment IS editable while nothing has been
          // assigned/consumed and there is no stash (locked otherwise).
          ...(locked ? {} : { simplifiedOperation: simplified ? true : undefined }),
          // #257: reclassifying into a consumable supply creates its stash
          // exactly once, with the units captured in this edit.
          ...(!locked && category === "supplies" && !simplified
            ? { supply: { quantityInitial: Math.round(Number(quantityText)), consumptions: [] } }
            : {}),
        });
        toast.success("Gasto actualizado.");
        setOpen(false);
        setEditing(null);
      } catch (error) {
        toast.error(error instanceof Error && error.message ? error.message : "No se pudo actualizar el gasto.");
      } finally {
        setBusy(false);
      }
      return;
    }
    // #655: possible duplicate by comercio/fecha/importe (exact cents). The
    // alert PAUSES the save: nothing is discarded or stored automatically —
    // the operator confirms («Guardar como nuevo» forces once).
    if (!forceSave) {
      const candidates = possibleDuplicates({
        storeId: activeStore!.id,
        description: description.trim(),
        date,
        amount,
        expenses: state.expenses,
        purchases: state.purchases,
      });
      if (candidates.length > 0) {
        setDupCandidates(candidates);
        return;
      }
    }
    setBusy(true);
    try {
      await saveExpense({
        id: uid("exp"),
        storeId: activeStore!.id,
        amount,
        date,
        ...(paymentMethod ? { paymentMethod } : {}),
        description: description.trim() || undefined,
        category,
        ...(category === "supplies" && !simplified
          ? { supply: { quantityInitial: Math.round(Number(quantityText)), consumptions: [] } }
          : {}),
        ...(simplified ? { simplifiedOperation: true } : {}),
        createdAt: "",
        updatedAt: "",
      });
      toast.success("Gasto registrado.");
      setOpen(false);
      // The capture concluded: its recoverable draft has no reason to exist.
      if (activeStore) clearExpenseDraft(activeStore.id);
      setDraftRestored(false);
      setAmountText(""); setDescription(""); setQuantityText(""); setSimplified(false);
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : "No se pudo registrar el gasto.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen>
      <ScreenHeader
        title="Gastos"
        subtitle={`${expenses.length} ${expenses.length === 1 ? "gasto suelto" : "gastos sueltos"}`}
        action={
          <div className="flex flex-wrap items-center justify-end gap-2">
            {/* #132 r3 (UX): at ~390px four inline actions overflow (553px) —
                wrap onto lines instead of horizontal scroll; primary stays last. */}
            {/* #454 r2 (revisión): Cierre, Reparto y Top emprendedoras viven en
                sus ÁREAS (Administración / Ventas) — «Gastos NUNCA aloja
                cierre, reparto ni ranking» es contrato literal de la issue. */}
            <Button onClick={openCreate}>+ Agregar</Button>
          </div>
        }
      />
      {methodQueue.rows.length > 0 ? (
        <PendingMethodQueueCard rows={methodQueue.rows} totalCents={methodQueue.totalCents} onClassifyExpense={(expense) => openEdit(expense)} />
      ) : null}
      {expenses.length > 0 && (
        <div className="mb-5 space-y-2">
          <TextField
            label="Buscar gastos"
            type="search"
            value={filters.search}
            onChange={(event) => setFilter("search", event.target.value)}
            placeholder="Concepto, descripción o folio"
            autoComplete="off"
          />
          <div className="flex flex-wrap items-end gap-2">
            <div className="w-[calc(50%-0.25rem)] min-w-36 sm:w-48 sm:min-w-0 sm:flex-1">
              <SelectField
                label="Periodo"
                value={effectiveMonth}
                onChange={(value) => setFilter("month", value)}
                options={monthOptions}
              />
            </div>
            <div className="w-[calc(50%-0.25rem)] min-w-36 sm:w-48 sm:min-w-0 sm:flex-1">
              <SelectField
                label="Filtrar por categoría"
                value={filters.category}
                onChange={(value) => setFilter("category", value)}
                options={[{ value: "", label: "Todas" }, ...(Object.keys(LOOSE_EXPENSE_CATEGORY_LABEL) as LooseExpenseCategory[]).map((value) => ({ value, label: LOOSE_EXPENSE_CATEGORY_LABEL[value] }))]}
              />
            </div>
            <div className="w-[calc(50%-0.25rem)] min-w-36 sm:w-48 sm:min-w-0 sm:flex-1">
              <SelectField
                label="Filtrar por forma de pago"
                value={filters.method}
                onChange={(value) => setFilter("method", value)}
                options={[{ value: "", label: "Todas" }, { value: "__none", label: "Sin clasificar" }, ...PAYMENT_METHOD_OPTIONS.map((option) => ({ value: option.value, label: option.label }))]}
              />
            </div>
            <div className="w-[calc(50%-0.25rem)] min-w-36 sm:w-48 sm:min-w-0 sm:flex-1">
              <SelectField
                label="Ordenar por"
                value={filters.sort}
                onChange={(value) => setFilter("sort", value)}
                options={[{ value: "date", label: "Fecha" }, { value: "amount", label: "Importe" }]}
              />
            </div>
            <Button
              variant="secondary" size="sm"
              aria-pressed={filters.desc}
              aria-label={`Orden: ${filters.desc ? "descendente" : "ascendente"}. Cambiar dirección`}
              onClick={() => setFilters((prev) => ({ ...prev, desc: !prev.desc }))}
            >
              {filters.desc ? "Descendente" : "Ascendente"}
            </Button>
            {filterActive && (
              <Button variant="ghost" size="sm" aria-label="Limpiar filtros" onClick={() => setFilters({ ...filters, search: "", category: "", method: "" })}>
                Limpiar
              </Button>
            )}
          </div>
          {/* #980: the period scope is ALWAYS explicit — the month's subtotal
              and the all-records total share one line, never conflated. */}
          <p className="text-sm text-on-surface-soft" aria-live="polite">
            {monthActive ? (
              <>
                {filterActive ? `${filteredExpenses.length} de ${monthRows.length} gastos de ${monthLabelText}` : `${monthRows.length} ${monthRows.length === 1 ? "gasto" : "gastos"}${effectiveMonth === "unknown" ? " sin fecha válida" : ` de ${monthLabelText}`}`}
                {" · "}{money(filteredSumCents)} · {money(totalSumCents)} en todos los registros
              </>
            ) : filterActive ? (
              <>
                {filteredExpenses.length} de {expenses.length} gastos · {money(filteredSumCents)} de {money(totalSumCents)} sin filtros
              </>
            ) : (
              <>
                {expenses.length} {expenses.length === 1 ? "gasto" : "gastos"} · {money(totalSumCents)} en total
              </>
            )}
          </p>
        </div>
      )}
      {expenses.length === 0 ? (
        <EmptyState
          title="Sin gastos sueltos"
          subtitle="Registra un desembolso real aunque aún no sepas a qué compra o pedido corresponde: lo clasificas y lo asignas después."
          icon={<div className="text-6xl">💸</div>}
        />
      ) : filteredExpenses.length === 0 ? (
        <EmptyState
          title={filterActive ? "Sin gastos con esos filtros" : `Sin gastos en ${effectiveMonth === "unknown" ? "la vista sin fecha válida" : monthLabelText}`}
          subtitle={filterActive ? "Prueba otra palabra o cambia los filtros." : "Consulta «Todos los registros» para revisar el histórico completo."}
          icon={<div className="text-6xl">🔍</div>}
        />
      ) : (
        <ul aria-label="Lista de gastos" className="grid grid-cols-1 gap-4 md:grid-cols-2 2xl:grid-cols-3 list-none! m-0! p-0!">
          {filteredExpenses.map((expense) => (
            <li key={expense.id}>
              <ExpenseCard expense={expense} purchases={state.purchases} orders={state.orders} onEdit={openEdit} />
            </li>
          ))}
        </ul>
      )}

      <Sheet open={open} onClose={() => setOpen(false)} title={editing ? "Editar gasto" : "Agregar gasto"}>
        <div className="space-y-4">
          {!editing && draftRestored && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-surface-muted p-2 text-xs text-ink ring-1 ring-edge">
              <span>Borrador recuperado de tu captura no guardada.</span>
              <Button size="sm" variant="ghost" onClick={discardDraft}>Descartar borrador</Button>
            </div>
          )}
          <FormRow cols={3}>
            <TextField label="Importe" inputMode="decimal" placeholder="0.00" disabled={!!editing} value={amountText} onChange={(e) => setAmountText(sanitizeMoneyInput(e.target.value))} />
            {/* #655: the ECONOMIC date — when the outlay happened (a late
                capture keeps its own registration instant in createdAt, so a
                ticket captured today for yesterday is not evidence that it
                happened today). Immutable once saved: it is evidence. */}
            <TextField label="Fecha del gasto (económica)" type="date" disabled={!!editing} value={date} onChange={(e) => setDate(e.target.value)} />
            {!locked && (
            <SelectField
              label="Forma de pago"
              value={paymentMethod}
              onChange={(value) => setPaymentMethod(value as PurchasePaymentMethod)}
              options={[
                { value: "", label: "Sin clasificar" },
                ...PAYMENT_METHOD_OPTIONS.map((option) => (
                  option.value === defaultMethod && !editing
                    ? { ...option, label: `${option.label} (última)` }
                    : option
                )),
              ]}
            />
            )}
          </FormRow>
          <TextField label="Descripción (opcional)" placeholder="p. ej. gasolina del viaje" value={description} onChange={(e) => setDescription(e.target.value)} />
          <SelectField
            label="Categoría"
            value={category}
            onChange={(next) => setCategory(next as LooseExpenseCategory)}
            disabled={locked}
            hint={locked ? "Con asignaciones, consumos o un stash activo la clasificación queda fija: es evidencia." : undefined}
            options={(Object.keys(LOOSE_EXPENSE_CATEGORY_LABEL) as LooseExpenseCategory[]).map((value) => ({ value, label: LOOSE_EXPENSE_CATEGORY_LABEL[value] }))}
          />
          {category === "supplies" && !simplified && (
            <TextField
              label="Unidades compradas"
              inputMode="numeric"
              disabled={!!editing && (!!editing.supply || locked)}
              placeholder="p. ej. 100 bolsas"
              value={quantityText}
              onChange={(e) => setQuantityText(e.target.value.replace(/[^0-9]/g, ""))}
              hint={amountText && Number(quantityText) > 0
                  ? (() => {
                      const total = moneyToCents(Number(amountText));
                      const units = Math.round(Number(quantityText));
                      if (units <= 0) return undefined;
                      const unitCost = Math.floor(total / units);
                      const remainder = total - unitCost * units;
                      return remainder > 0
                        ? `Costo por unidad: $${(unitCost / 100).toFixed(2)}–$${((unitCost + 1) / 100).toFixed(2)} (las primeras ${remainder} cargan un centavo más; el total siempre suma exacto)`
                        : `Costo por unidad: $${(unitCost / 100).toFixed(2)}`;
                    })()
                  : undefined}
            />
          )}
          <CheckboxField
            label="Tratamiento simplificado (gasto del periodo)"
            caption="Reconocer el importe en su periodo sin asociarlo a nada: no vuelve a contarse al vender."
            checked={simplified}
            onChange={setSimplified}
            disabled={locked}
          />
          {/* #655: evidence attach at the origin — the correction happens on
              THIS record; the receipt never becomes a second capture. */}
          {editing && (
            <div className="rounded-xl bg-surface-muted p-3 space-y-2 ring-1 ring-edge">
              <p className="text-xs font-semibold text-on-surface-soft">Comprobante privado (foto o PDF)</p>
              {editing.receiptPath ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs text-ink truncate max-w-45">{editing.receiptName ?? "Comprobante"}</span>
                  <Button size="sm" variant="secondary" disabled={receiptBusy} onClick={() => void viewReceipt()}>Ver comprobante</Button>
                  <Button size="sm" variant="ghost" disabled={receiptBusy} onClick={() => void removeReceipt()}>Quitar comprobante</Button>
                </div>
              ) : (
                <FileButton
                  accept="image/jpeg,image/png,image/webp,application/pdf"
                  size="sm"
                  variant="secondary"
                  disabled={receiptBusy}
                  busyLabel="Adjuntando…"
                  label="Adjuntar comprobante"
                  onSelect={(file) => void attachReceipt(file)}
                />
              )}
              <p className="text-xs text-on-surface-soft">
                Se guarda privado para la tienda y queda adjunto a ESTE gasto: nunca crea un segundo registro.
              </p>
            </div>
          )}
          {/* #655: the summarized effect before saving — plain Spanish, exact
              figures, derived live from the classification on screen. */}
          {effect && (
            <div aria-label="Efecto al guardar" aria-live="polite" className="rounded-xl bg-surface-muted p-3 text-sm space-y-1 ring-1 ring-edge">
              <p className="text-xs font-semibold text-on-surface-soft">Efecto al guardar</p>
              <p className="text-ink">{effect.destination}</p>
              <p className="text-ink">{effect.money}</p>
              {effect.details.map((detail) => (
                <p key={detail} className="text-xs text-on-surface-soft">{detail}</p>
              ))}
            </div>
          )}
          <Button full disabled={busy} onClick={() => void submit()}>
            {busy ? "Guardando…" : "Guardar gasto"}
          </Button>
          {/* #655: the duplicate alert pauses the save — the operator decides;
              nothing is discarded and the capture above stays intact. */}
          <Dialog
            open={dupCandidates !== null}
            title="¿Posible duplicado?"
            onClose={() => setDupCandidates(null)}
            footer={
              <>
                <Button variant="ghost" onClick={() => setDupCandidates(null)}>Revisar captura</Button>
                <Button onClick={() => { setDupCandidates(null); void submit({ forceSave: true }); }}>Guardar como nuevo</Button>
              </>
            }
          >
            <p className="text-sm">
              Ya existe {dupCandidates?.length === 1 ? "un registro" : `${dupCandidates?.length ?? 0} registros`} con el mismo comercio, fecha cercana (±3 días) e importe exacto:
            </p>
            <ul className="mt-2 space-y-1 text-sm">
              {(dupCandidates ?? []).map((candidate) => (
                <li key={`${candidate.kind}:${candidate.id}`} className="flex justify-between gap-2">
                  <span className="truncate">{candidate.label}</span>
                  <span className="font-mono">{formatMoneyExact(candidate.amountCents / 100)}</span>
                </li>
              ))}
            </ul>
            <p className="mt-2 text-xs text-on-surface-soft">
              Dos tickets parecidos pueden ser legítimos: nada se descarta ni se guarda solo. «Guardar como nuevo» registra el gasto aparte con lo capturado.
            </p>
          </Dialog>
          <p className="text-xs text-on-surface-soft">
            Guardar no asigna nada: el saldo queda pendiente hasta que lo asocies explícitamente a una compra o pedido.
          </p>
        </div>
      </Sheet>
    </Screen>
  );
}

function ExpenseCard({ expense, purchases, orders, onEdit }: { expense: LooseExpense; purchases: Purchase[]; orders: Order[]; onEdit: (expense: LooseExpense) => void }) {
  const { assignExpense, consumeSupply, deleteExpense } = useStore();
  const toast = useToast();
  const [assignOpen, setAssignOpen] = useState(false);
  const [consumeOpen, setConsumeOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = pendingAssignmentCents(expense);
  const isSupply = !!expense.supply && !expense.simplifiedOperation;

  async function run(action: () => Promise<void>, success: string) {
    setBusy(true);
    try {
      await action();
      toast.success(success);
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : "No se pudo registrar. Intenta de nuevo.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <EntityCard
      variant="document"
      title={expense.description ?? LOOSE_EXPENSE_CATEGORY_LABEL[expense.category]}
      subtitle={`${formatDate(expense.date)} · ${LOOSE_EXPENSE_CATEGORY_LABEL[expense.category]}`}
      badges={(
        <Badge tone={pending > 0 ? "warning" : "success"}>
          {expense.simplifiedOperation
            ? "Reconocido"
            : pending > 0
              ? `${isSupply ? "Por consumir" : "Pendiente"} ${formatMoneyExact(pending / 100)}`
              : isSupply ? "Consumido" : "Asignado"}
        </Badge>
      )}
      money={[{
        columns: "2",
        rows: [
          { label: "Importe", children: <Money exact amount={expense.amount} /> },
          ...(isSupply ? [{
            label: "Disponible",
            children: <>{supplyAvailableQuantity(expense)} × {formatMoneyExact(supplyAverageUnitCostCents(expense) / 100)}</>,
          }] : []),
        ],
      }]}
      notes={(expense.assignments ?? []).length > 0 && (
        <ul className="text-xs text-ink-soft space-y-1">
          {(expense.assignments ?? []).map((assignment) => (
            <li key={assignment.id}>
              {formatMoneyExact(assignment.amountCents / 100)} → {assignment.target.kind === "purchase" ? "Compra" : "Pedido"} · {formatDate(assignment.at.slice(0, 10))}
            </li>
          ))}
        </ul>
      )}
      actions={<>
        {pending > 0 && !isSupply && (
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => setAssignOpen(true)}>Asignar</Button>
        )}
        {isSupply && supplyAvailableQuantity(expense) > 0 && (
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => setConsumeOpen(true)}>Consumir</Button>
        )}
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => onEdit(expense)}>Editar</Button>
        {(expense.assignments ?? []).length === 0 && (expense.supply?.consumptions ?? []).length === 0 && (
          <Button
            size="sm" variant="ghost" disabled={busy}
            onClick={() => void run(async () => {
              // #655: the private receipt is deleted WITH its expense — a
              // failed evidence cleanup aborts the deletion (retryable), never
              // leaves an orphan behind a gone record.
              if (expense.receiptPath) {
                try {
                  await deleteExpenseReceipt(expense.receiptPath);
                } catch {
                  throw new Error("No se pudo quitar el comprobante privado; intenta de nuevo.");
                }
              }
              await deleteExpense(expense.id);
            }, "Gasto eliminado.")}
          >Eliminar</Button>
        )}
      </>}
      afterActions={(
        <>
          {assignOpen && (
            <AssignSheet
              expense={expense}
              purchases={purchases}
              orders={orders}
              onClose={() => setAssignOpen(false)}
              onAssign={(assignment, purchaseExpense) =>
                run(() => assignExpense(expense, assignment, purchaseExpense).then(() => setAssignOpen(false)), "Asignación registrada.")
              }
            />
          )}
          {consumeOpen && (
            <ConsumeSheet
              expense={expense}
              orders={orders}
              onClose={() => setConsumeOpen(false)}
              onConsume={(consumption, description) =>
                run(() => consumeSupply(expense, consumption, description).then(() => setConsumeOpen(false)), "Consumo registrado.")
              }
            />
          )}
        </>
      )}
    />
  );
}

function AssignSheet({ expense, purchases, orders, onClose, onAssign }: {
  expense: LooseExpense;
  purchases: Purchase[];
  orders: Order[];
  onClose: () => void;
  onAssign: (assignment: Omit<ExpenseAssignment, "at" | "by">, purchaseExpense?: { id: string; category: "sourcing_transport" | "other"; amount: number; description?: string }) => Promise<void>;
}) {
  const pending = pendingAssignmentCents(expense);
  // F8: legacy purchases without status are RECEIVED — the effective status
  // keeps only truly assignable purchases in the list.
  const openPurchases = purchases.filter(
    (purchase) => purchase.storeId === expense.storeId && effectivePurchaseStatus(purchase) !== "received"
  );
  // F7: newest orders first — the likely assignment targets.
  const storeOrders = orders
    .filter((order) => order.storeId === expense.storeId && order.orderStatus !== "cancelled")
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const [kind, setKind] = useState<"purchase" | "order">(openPurchases.length > 0 ? "purchase" : "order");
  const [purchaseId, setPurchaseId] = useState(openPurchases[0]?.id ?? "");
  const [orderId, setOrderId] = useState(storeOrders[0]?.id ?? "");
  const [amountText, setAmountText] = useState((pending / 100).toString());
  const [mode, setMode] = useState<"units" | "value">("units");
  const [confirming, setConfirming] = useState(false);

  const targetLines = useMemo(() => {
    if (kind === "purchase") {
      const purchase = openPurchases.find((candidate) => candidate.id === purchaseId);
      return (purchase?.lines ?? []).map((line) => ({ lineId: line.lineId ?? "", name: line.name, quantity: line.quantity, unitPriceCents: orderAmountCents(line.unitCost ?? 0) }));
    }
    const order = storeOrders.find((candidate) => candidate.id === orderId);
    return (order?.items ?? []).map((item) => ({ lineId: item.lineId ?? "", name: item.productName, quantity: item.quantity, unitPriceCents: orderAmountCents(item.unitPrice) }));
  }, [kind, purchaseId, orderId, openPurchases, storeOrders]);

  const amountCents = moneyToCents(Number(amountText));
  const plan = mode === "units" || mode === "value" ? planAllocation(amountCents, targetLines, mode) : [];

  const valid = Number.isFinite(amountCents) && amountCents > 0 && amountCents <= pending
    && (kind === "purchase" ? !!purchaseId : !!orderId);

  return (
    <Sheet open onClose={onClose} title="Asignar gasto">
      <div className="space-y-4">
        <SelectField
          label="Destino"
          value={kind}
          onChange={(next) => setKind(next as "purchase" | "order")}
          options={[
            ...(openPurchases.length > 0 ? [{ value: "purchase", label: "Compra abierta (costo de inventario)" }] : []),
            { value: "order", label: "Pedido (gasto de venta)" },
          ]}
        />
        {kind === "purchase" ? (
          <SelectField
            label="Compra"
            value={purchaseId}
            onChange={setPurchaseId}
            options={openPurchases.map((purchase) => ({ value: purchase.id, label: purchase.name ?? purchase.id }))}
          />
        ) : (
          <SelectField
            label="Pedido"
            value={orderId}
            onChange={setOrderId}
            options={storeOrders.slice(0, 30).map((order) => ({
              value: order.id,
              label: `${order.customerName ?? "Pedido"} · ${formatDate(order.createdAt.slice(0, 10))}`,
            }))}
          />
        )}
        <div className="grid grid-cols-2 gap-3">
          <TextField label="Importe a asignar" inputMode="decimal" value={amountText} onChange={(e) => setAmountText(sanitizeMoneyInput(e.target.value))} />
          {kind === "order" ? (
            <SelectField
              label="Reparto"
              value={mode}
              onChange={(next) => setMode(next as "units" | "value")}
              options={[
                { value: "units", label: "Por unidades" },
                { value: "value", label: "Por valor" },
              ]}
            />
          ) : (
            <p className="text-xs text-on-surface-soft">El costo se integra por piezas al recibir la mercancía.</p>
          )}
        </div>
        <p className="text-xs text-on-surface-soft">Pendiente de este gasto: <Money exact amount={pending / 100} /></p>
        {plan.length > 0 && (
          <div className="rounded-xl bg-surface p-3 ring-1 ring-edge text-xs space-y-1">
            <p className="font-semibold text-ink">Vista previa del reparto</p>
            {plan.map((row, index) => (
              <p key={row.lineId || `line-${index}`} className="flex justify-between gap-2">
                <span className="text-ink-soft truncate">{targetLines.find((line) => line.lineId === row.lineId)?.name ?? "Pieza"}</span>
                <span className="font-mono">{formatMoneyExact(row.amountCents / 100)}</span>
              </p>
            ))}
            <p className="text-ink-soft pt-1 border-t border-edge">Σ {formatMoneyExact(plan.reduce((sum, row) => sum + row.amountCents, 0) / 100)} — exacto al centavo.</p>
          </div>
        )}
        <Button full disabled={!valid || confirming} onClick={() => setConfirming(true)}>Asignar</Button>
      </div>
      <Dialog
        open={confirming}
        title="Confirmar asignación"
        onClose={() => setConfirming(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirming(false)}>Cancelar</Button>
            <Button onClick={() => {
              setConfirming(false);
              const target = kind === "purchase" ? { kind: "purchase" as const, purchaseId } : { kind: "order" as const, orderId };
              const purchaseExpense = kind === "purchase"
                ? { id: uid("pexp"), category: "sourcing_transport" as const, amount: amountCents / 100, description: expense.description }
                : undefined;
              void onAssign({ id: uid("asg"), target, mode, amountCents, allocations: plan.length ? plan : undefined }, purchaseExpense);
            }}>Confirmar</Button>
          </>
        }
      >
        <p className="text-sm text-on-surface-soft">
          Se asignan <Money exact amount={amountCents / 100} /> a {kind === "purchase" ? "la compra (costo de inventario)" : "el pedido (gasto de venta)"}.
          {kind === "purchase" ? " El reparto se integra al costo por pieza cuando recibas la mercancía." : " El pedido reduce su ganancia estimada; su venta y el saldo de la clienta no cambian."}
        </p>
      </Dialog>
    </Sheet>
  );
}

function ConsumeSheet({ expense, orders, onClose, onConsume }: {
  expense: LooseExpense;
  orders: Order[];
  onClose: () => void;
  onConsume: (consumption: { id: string; quantity: number; orderId?: string }, description?: string) => Promise<void>;
}) {
  const available = supplyAvailableQuantity(expense);
  const unit = supplyAverageUnitCostCents(expense);
  // Estimate uses the SAME cumulative math as the transaction (the charge is
  // recomputed against the fresh document on save).
  const estimateCharge = (q: number) => supplyChargeCents({ id: "__estimate__", at: "", by: "", quantity: q }, expense);
  const storeOrders = orders.filter((order) => order.storeId === expense.storeId && order.orderStatus !== "cancelled");
  const [quantityText, setQuantityText] = useState("1");
  const [orderId, setOrderId] = useState("");
  const [confirming, setConfirming] = useState(false);
  const quantity = Math.round(Number(quantityText));
  const charge = quantity > 0 ? estimateCharge(quantity) : 0;
  const valid = Number.isSafeInteger(quantity) && quantity > 0 && quantity <= available;

  return (
    <Sheet open onClose={onClose} title="Consumir suministro">
      <div className="space-y-4">
        <p className="text-sm">Disponibles: <strong>{available}</strong> × {formatMoneyExact(unit / 100)}</p>
        <TextField
          label="Cantidad a consumir"
          inputMode="numeric"
          value={quantityText}
          onChange={(e) => setQuantityText(e.target.value.replace(/[^\d]/g, ""))}
          hint={quantity > 0 ? `Carga ${formatMoneyExact(estimateCharge(quantity) / 100)} al pedido que elijas.` : undefined}
        />
        <SelectField
          label="Pedido (opcional)"
          value={orderId}
          onChange={setOrderId}
          options={[{ value: "", label: "Sin pedido (uso interno)" }, ...storeOrders.slice(0, 30).map((order) => ({
            value: order.id,
            label: `${order.customerName ?? "Pedido"} · ${formatDate(order.createdAt.slice(0, 10))}`,
          }))]}
        />
        <Button full disabled={!valid || confirming} onClick={() => setConfirming(true)}>Consumir</Button>
      </div>
      <Dialog
        open={confirming}
        title="Confirmar consumo"
        onClose={() => setConfirming(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirming(false)}>Cancelar</Button>
            <Button onClick={() => {
              setConfirming(false);
              void onConsume({ id: uid("sup"), quantity, ...(orderId ? { orderId } : {}) }, expense.description);
            }}>Confirmar</Button>
          </>
        }
      >
        <p className="text-sm text-on-surface-soft">
          Salen <strong>{quantity}</strong> del suministro{orderId ? ` y el pedido carga ${formatMoneyExact(charge / 100)} como gasto de venta` : " (sin cargo a ningún pedido)"}.
        </p>
      </Dialog>
    </Sheet>
  );
}

const PAYMENT_METHOD_OPTIONS = (Object.keys(PURCHASE_PAYMENT_METHOD_LABEL) as PurchasePaymentMethod[])
  .map((method) => ({ value: method, label: PURCHASE_PAYMENT_METHOD_LABEL[method] }));

// #655 — the pending-payment-method queue. Pure presentation over derived
// rows: exact original figures, chronological order, and the SAME record's
// classification path (never a second capture of the same outlay).
// Entrega 2: review filters by record kind. Integrity note: the header keeps
// showing the FULL pending total — a filtered view adds its own exact
// subtotal, it never replaces or hides the whole.
function PendingMethodQueueCard({ rows, totalCents, onClassifyExpense }: {
  rows: PendingMethodRow[];
  totalCents: number;
  onClassifyExpense: (expense: LooseExpense) => void;
}) {
  const { state } = useStore();
  const [kindFilter, setKindFilter] = useState<"all" | PendingMethodKind>("all");
  const expenseCount = rows.filter((row) => row.kind === "expense").length;
  const ticketCount = rows.length - expenseCount;
  const visible = kindFilter === "all" ? rows : rows.filter((row) => row.kind === kindFilter);
  const visibleCents = visible.reduce((sum, row) => sum + moneyToCents(row.amount), 0);
  const filtered = kindFilter !== "all" && visible.length < rows.length;
  return (
    <Card className="mb-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-ink">Pendientes de forma de pago</h2>
          <p className="text-xs text-on-surface-soft mt-1">
            {rows.length} {rows.length === 1 ? "registro" : "registros"} · {formatMoneyExact(totalCents / 100)} capturados sin forma de pago
            {filtered ? ` · viendo ${visible.length} (${formatMoneyExact(visibleCents / 100)})` : ""}
          </p>
        </div>
        {rows.length > 1 && (
          <div role="group" aria-label="Filtrar pendientes por tipo" className="flex flex-wrap gap-1">
            <QueueChip active={kindFilter === "all"} onClick={() => setKindFilter("all")} label={`Todos (${rows.length})`} />
            {expenseCount > 0 && <QueueChip active={kindFilter === "expense"} onClick={() => setKindFilter("expense")} label={`Gastos sueltos (${expenseCount})`} />}
            {ticketCount > 0 && <QueueChip active={kindFilter === "purchase_ticket"} onClick={() => setKindFilter("purchase_ticket")} label={`Tickets de compra (${ticketCount})`} />}
          </div>
        )}
      </div>
      <ul aria-label="Lista de pendientes de forma de pago" className="mt-3 space-y-2">
        {visible.map((row) => (
          <li key={`${row.kind}:${row.id}`} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-surface-muted px-3 py-2">
            <div className="min-w-0">
              <p className="truncate text-sm font-medium text-ink">{row.label}</p>
              <p className="text-xs text-on-surface-soft">
                {formatDate(row.date)} · {formatMoneyExact(row.amount)} · {row.kind === "expense" ? "Gasto suelto" : "Ticket de compra"}
              </p>
            </div>
            {row.kind === "expense" ? (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  // Open the SAME record (origin update — no duplicate expense).
                  const expense = state.expenses.find((candidate) => candidate.id === row.id);
                  if (expense) onClassifyExpense(expense);
                }}
              >
                Clasificar
              </Button>
            ) : (
              <Button size="sm" variant="secondary" onClick={() => navigate(row.linkPath)}>
                Ir a la compra
              </Button>
            )}
          </li>
        ))}
      </ul>
      <p className="mt-3 text-xs text-on-surface-soft">
        Un registro sin forma de pago queda pendiente: no se cuenta como efectivo ni como cero hasta que lo clasifiques.
      </p>
    </Card>
  );
}

function QueueChip({ active, onClick, label }: { active: boolean; onClick: () => void; label: string }) {
  return (
    <Button
      size="sm"
      variant={active ? "primary" : "ghost"}
      aria-pressed={active}
      className="rounded-full! px-3! py-1.5! text-xs!"
      onClick={onClick}
    >
      {label}
    </Button>
  );
}
