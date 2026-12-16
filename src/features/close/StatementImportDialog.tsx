// #654 — optional statement import dialog in the monthly close. The dialog
// is presentational: parse/build/confirm all come from the statement-import
// model (`statementImportUi` → `statementImport`/`statementImportStore`).
// Contract (issue #654): a readable CSV shows its exact control totals and
// named coverage; an unreadable file stays unconfirmed with its errors
// visible (unknown ≠ 0); confirmation is a single owner action that stamps
// who/when on immutable lines.
import { useState } from "react";
import { Button, Dialog, SelectField, TextField } from "../../design-system";
import { FileButton } from "../../design-system/FileButton";
import { parseAmount, formatMoneyExact } from "../../lib/money";
import {
  statementClassificationText,
  statementImportDraftFromText,
  statementImportPreviewView,
  statementImportProposalsView,
  type StatementImportDraftState,
  type StatementProposalView,
} from "../../lib/statementImportUi";
import type { MatchCandidate } from "../../lib/statementMatching";
import type { LineClassificationLabel, StatementImportDoc } from "../../lib/statementImportStore";
import { classifyImportLine, confirmImport } from "../../lib/statementImportStore";

/** Accounts Fer reconciles today. A future store-config list can replace
 * this literal without changing the dialog's flow. */
const ACCOUNTS = [
  { id: "bank", label: "Cuenta bancaria" },
  { id: "card", label: "Tarjeta compartida" },
];

const PERIOD_RE = /^\d{4}-\d{2}$/;

export function StatementImportDialog({
  period,
  storeId,
  uidValue,
  candidates,
  open,
  onClose,
  onConfirmed,
}: {
  period: string;
  storeId: string;
  /** Current user id — stamped as the confirming actor. */
  uidValue: string;
  /** Existing records of the period eligible for matching (review-only). */
  candidates: MatchCandidate[];
  open: boolean;
  onClose: () => void;
  onConfirmed: (doc: StatementImportDoc) => Promise<void>;
}) {
  const [accountId, setAccountId] = useState(ACCOUNTS[0].id);
  const [state, setState] = useState<StatementImportDraftState | null>(null);
  const [fileName, setFileName] = useState("");
  const [openingText, setOpeningText] = useState("");
  const [closingText, setClosingText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const balances = (() => {
    const openingCents = parseAmount(openingText);
    const closingCents = parseAmount(closingText);
    if (openingCents === undefined || closingCents === undefined) return undefined;
    return { openingCents, closingCents };
  })();

  const preview = state?.kind === "borrador" ? statementImportPreviewView(state.draft, balances) : undefined;
  const proposals = state?.kind === "borrador" ? statementImportProposalsView(state.draft, candidates) : undefined;
  const canConfirm = state?.kind === "borrador" && state.canConfirm && !busy;

  const reset = () => {
    setState(null);
    setFileName("");
    setError(null);
  };

  const onSelect = async (file: File) => {
    setError(null);
    const text = await file.text();
    if (!PERIOD_RE.test(period)) {
      setError("El periodo del cierre no es válido (YYYY-MM).");
      return;
    }
    setFileName(file.name);
    setState(statementImportDraftFromText({
      storeId, uid: uidValue, now: new Date().toISOString(), fileName: file.name, csvText: text,
      scope: { accountId, period },
    }));
  };

  const onClassify = (lineFingerprint: string, label: LineClassificationLabel) => {
    if (state?.kind !== "borrador") return;
    setState({
      ...state,
      draft: classifyImportLine(state.draft, lineFingerprint, label, uidValue, new Date().toISOString()),
    });
  };

  const onConfirm = async () => {
    if (state?.kind !== "borrador" || !state.canConfirm) return;
    setBusy(true);
    setError(null);
    try {
      const confirmed = confirmImport(state.draft, uidValue, new Date().toISOString());
      await onConfirmed(confirmed);
      reset();
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "No se pudo confirmar la importación.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      title="Importar estado de cuenta (opcional)"
      onClose={() => { if (!busy) { reset(); onClose(); } }}
      footer={(
        <div className="flex justify-end gap-2">
          <Button variant="secondary" disabled={busy} onClick={() => { reset(); onClose(); }}>Cerrar</Button>
          {state?.kind === "borrador" && (
            <Button disabled={!canConfirm} onClick={() => void onConfirm()}>
              {busy ? "Confirmando…" : "Confirmar importación"}
            </Button>
          )}
        </div>
      )}
    >
      <p className="text-sm text-on-surface">
        La importación es opcional: la conciliación manual sigue disponible con o sin archivo.
        El material queda en un área temporal privada de esta tienda.
      </p>
      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        <SelectField label="Cuenta" value={accountId} onChange={setAccountId} options={ACCOUNTS.map((a) => ({ value: a.id, label: a.label }))} />
        <TextField label="Periodo" value={period} disabled onChange={() => undefined} />
      </div>
      <div className="mt-3 flex items-center gap-2">
        <FileButton accept=".csv,text/csv" label="Elegir archivo CSV" onSelect={(file) => void onSelect(file)} />
        {fileName && <span className="text-xs text-on-surface-soft">{fileName}</span>}
      </div>

      {state?.kind === "no-leido" && (
        <div role="alert" className="mt-3 rounded-md bg-surface-muted p-3 text-xs text-danger">
          <p className="font-semibold">El archivo no se pudo leer completo; queda sin confirmar:</p>
          <ul className="mt-1 list-disc pl-4">
            {state.parseErrors.slice(0, 5).map((e) => <li key={e}>{e}</li>)}
            {state.parseErrors.length > 5 && <li>… y {state.parseErrors.length - 5} más</li>}
          </ul>
        </div>
      )}

      {state?.kind === "borrador" && preview && (
        <div className="mt-3 space-y-1 text-sm text-on-surface">
          <p className="font-semibold text-ink">Vista previa</p>
          <TotalsRow label="Cargos" value={preview.chargesText} />
          <TotalsRow label="Abonos" value={preview.depositsText} />
          <TotalsRow label="Neto del periodo" value={preview.netText} />
          <p className="text-xs text-on-surface-soft">
            {preview.coverage === "sin-cotejar"
              ? "Sin saldos declarados: la lectura no se coteja con saldo inicial/final."
              : preview.coverage === "completa"
                ? "Cobertura completa: apertura + neto = cierre al centavo."
                : `Cobertura incompleta: diferencia exacta de ${preview.differenceText}.`}
          </p>
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            <TextField label="Saldo inicial (opcional)" inputMode="decimal" placeholder="0.00" value={openingText} onChange={(e) => setOpeningText(e.target.value)} />
            <TextField label="Saldo final (opcional)" inputMode="decimal" placeholder="0.00" value={closingText} onChange={(e) => setClosingText(e.target.value)} />
          </div>
          <p className="text-xs text-on-surface-soft">
            {state.draft.lines.length} movimientos leídos. Confirmar sella quién y cuándo; los importes quedan como evidencia inmutable.
          </p>
          {proposals && proposals.proposals.length > 0 && (
            <ProposalsReview
              proposals={proposals.proposals}
              lines={state.draft.lines}
              classificationText={(f) => statementClassificationText(state.draft, f)}
              onClassify={onClassify}
            />
          )}
        </div>
      )}
      {error && <p role="alert" className="mt-2 text-sm text-danger">{error}</p>}
    </Dialog>
  );
}

const STATUS_LABEL: Record<StatementProposalView["status"], string> = {
  propuesta: "Coincidencia propuesta",
  revisar: "Revisar (varias coincidencias exactas)",
  desconocido: "Sin coincidencia",
};

/** #654 — review-only match proposals. Nothing is applied or classified
 * here: every group is a suggestion the owner confirms elsewhere, and a
 * «desconocido» line stays visible, never auto-classified. */
function ProposalsReview({ proposals, lines, classificationText, onClassify }: {
  proposals: StatementProposalView[];
  lines: StatementImportDoc["lines"];
  classificationText: (fingerprint: string) => "Personal" | "Negocio" | undefined;
  onClassify: (fingerprint: string, label: LineClassificationLabel) => void;
}) {
  const byFingerprint = new Map(lines.map((l) => [l.fingerprint, l]));
  const counts = {
    propuesta: proposals.filter((p) => p.status === "propuesta").length,
    revisar: proposals.filter((p) => p.status === "revisar").length,
    desconocido: proposals.filter((p) => p.status === "desconocido").length,
  };
  return (
    <div className="mt-2 rounded-md bg-surface-muted p-3">
      <p className="text-sm font-semibold text-ink">Coincidencias con tus registros</p>
      <p className="text-xs text-on-surface-soft">
        {counts.propuesta} propuesta{counts.propuesta === 1 ? "" : "s"} · {counts.revisar} por revisar · {counts.desconocido} sin coincidencia.
        Las propuestas son sólo una sugerencia: no se aplican ni clasifican solas.
      </p>
      <ul className="mt-2 space-y-1">
        {proposals.map((p) => (
          <li key={p.lineFingerprints.join("|")} className="border-b border-rule/60 pb-1 last:border-0 text-xs">
            <p className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="text-on-surface">{STATUS_LABEL[p.status]}</span>
              <span className="tnum">{p.totalText}</span>
            </p>
            {p.lineFingerprints.map((f) => byFingerprint.get(f)).filter(Boolean).map((l) => (
              <p key={l!.fingerprint} className="flex flex-wrap items-baseline gap-2 text-on-surface-soft">
                <span>
                  {l!.date} · {l!.description || l!.reference || "movimiento"} · <span className="tnum">{formatMoneyExact(Math.abs(l!.amountCents) / 100)}</span>
                </span>
                {classificationText(l!.fingerprint) ? (
                  <span className="rounded bg-surface px-1.5 py-0.5 text-[11px] text-ink">{classificationText(l!.fingerprint)}</span>
                ) : p.status === "desconocido" && (
                  <span className="flex gap-1">
                    <Button variant="secondary" className="!px-2 !py-0.5 !text-[11px]" onClick={() => onClassify(l!.fingerprint, "personal")}>Marcar personal</Button>
                    <Button variant="secondary" className="!px-2 !py-0.5 !text-[11px]" onClick={() => onClassify(l!.fingerprint, "negocio")}>Marcar negocio</Button>
                  </span>
                )}
              </p>
            ))}
            {p.candidateLabels.length > 0 && (
              <p className="text-on-surface-soft">
                Registros: {p.candidateLabels.join(", ")}
              </p>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function TotalsRow({ label, value }: { label: string; value: string }) {
  return (
    <p className="flex justify-between gap-2">
      <span>{label}</span>
      <span className="tnum">{value}</span>
    </p>
  );
}
