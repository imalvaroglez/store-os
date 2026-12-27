import { useId, useState } from "react";
import { formatMoneyExact } from "../lib/money";
import { Button } from "./Button";
import "./FinancialFlow.css";

type Totals = {
  salesCents: number;
  costCents: number;
  grossMarginCents: number;
  expensesCents: number;
  operatingResultCents: number;
};
const keys = ["sales", "costs", "margin", "expenses", "result"] as const;
type Key = (typeof keys)[number];
type Props = {
  totals: Totals;
  channels?: readonly { label: string; totalCents: number }[];
  onOpen?: (key: Key) => void;
  salesLabel?: string;
  progress?: {
    cost: "partial" | "pending" | "known";
    expenses: "partial" | "pending" | "known";
    marginPending: boolean;
    reason: string;
    /** #903 (PO 21-dic): wording of the arithmetic subtotals — «aritmético»
     * for a concluded period, «parcial» while the month runs. #968: a safe
     * result is never hidden under «Sin determinar»; the result node shows
     * the registered-data arithmetic with its explicit label. */
    subtotal?: "aritmético" | "parcial";
    /** #968: explicit scope wording of the result node. */
    resultLabel?: string;
  };
};
export function supportsFinancialFlow(t: Totals) {
  const { salesCents: s, costCents: c, grossMarginCents: m, expensesCents: e, operatingResultCents: r } = t;
  return [s, c, m, e, r].every((x) => Number.isSafeInteger(x) && x >= 0) && s > 0 && s - c === m && m - e === r;
}
function amount(n: number) {
  return (n < 0 ? "−" : "") + formatMoneyExact(Math.abs(n) / 100);
}

// The same five text nodes serve both orientations. Decorative ribbons are
// redundant pointer targets. An archived snapshot has no live detail links.
export function FinancialFlow({ totals, progress, channels = [], onOpen, salesLabel = "Ventas reconocidas" }: Props) {
  const id = useId().replace(/:/g, "");
  const [active, setActive] = useState<Key | null>(null);
  if (!progress && !supportsFinancialFlow(totals)) return null;
  const { salesCents: s, costCents: c, grossMarginCents: m, expensesCents: e, operatingResultCents: r } = totals;
  if (progress && Number.isSafeInteger(s) && s <= 0) return null;
  const invalidSales = !Number.isSafeInteger(s);
  const invalidCost = progress?.cost !== "pending" && !Number.isSafeInteger(c);
  const invalid = [
    invalidSales,
    invalidCost,
    !progress?.marginPending && !Number.isSafeInteger(m),
    progress?.expenses !== "pending" && !Number.isSafeInteger(e),
    false,
  ];
  const hasInvalidAmount = invalid.some(Boolean);
  // #903 (PO 21-dic): with accredited sales AND accredited costs the margin
  // is legible arithmetic (sales − cost). It renders as a clearly-labelled
  // SUBTOTAL — never an affirmed margin — and only when the cost side is
  // pending-with-no-amount does it degrade to «Pendiente».
  const marginCents = progress
    ? !Number.isSafeInteger(s) || !Number.isSafeInteger(c) || progress.cost === "pending" ? null
      : progress.marginPending ? s - c
      : Number.isSafeInteger(m) ? m : null
    : m;
  const subtotalWord = progress?.subtotal ?? "aritmético";
  const marginAsSubtotal = !!progress?.marginPending && marginCents !== null;
  const cents = [
    s,
    progress?.cost === "pending" || invalidCost ? null : -c,
    marginCents,
    progress?.expenses === "pending" || invalid[3] ? null : -e,
    progress ? null : r,
  ];
  // The residual is arithmetic over accredited components only — shown as a
  // secondary subtotal under the INDETERMINATE result, never as the result.
  const residualCents = progress && marginCents !== null && cents[3] !== null ? marginCents - e : null;
  // #968 (PO 27-dic): a safe-integer result is ALWAYS the protagonist — even
  // mid-period, even with evidence gaps («con datos registrados»). Only a
  // genuinely unreadable component can leave the result without a figure.
  const resultKnown = Number.isSafeInteger(r)
    && Number.isSafeInteger(s)
    && Number.isSafeInteger(m)
    && (progress?.cost === "pending" ? false : Number.isSafeInteger(c))
    && (progress?.expenses === "pending" ? false : Number.isSafeInteger(e));
  cents[4] = resultKnown ? r : null;
  const labels = [
    salesLabel,
    progress?.cost === "partial" ? "Costo acreditado · parcial" : "Costo de venta",
    "Margen bruto",
    progress?.expenses === "partial" ? "Gastos acreditados · parcial" : "Gastos operativos",
    progress?.resultLabel ?? (onOpen ? "Resultado operativo" : "Resultado sellado"),
  ];
  const origins =
    !invalidSales && channels.every((x) => Number.isSafeInteger(x.totalCents) && x.totalCents >= 0) &&
    channels.reduce((sum, x) => sum + x.totalCents, 0) === s
      ? channels.filter((x) => x.totalCents > 0)
      : [];
  function node(j: number) {
    const key = keys[j],
      value = cents[j];
    // Round only the displayed percentage (nearest basis point, ties up).
    const basis = hasInvalidAmount || value === null ? null : (BigInt(Math.abs(value)) * 10000n + BigInt(s) / 2n) / BigInt(s);
    const formatted = invalid[j] ? "Importe inválido"
      : value === null ? "Pendiente"
      : amount(value);
    const detailId = progress && onOpen ? id + "-" + key : undefined;
    const descriptions = detailId ? [
      basis !== null && detailId + "-percent",
      key === "margin" && marginAsSubtotal && detailId + "-subtotal",
      key === "result" && residualCents !== null && detailId + "-residual",
      key === "result" && detailId + "-reason",
      ...(j === 0 ? origins.map((_, i) => detailId + "-origin-" + i) : []),
    ].filter(Boolean).join(" ") : undefined;
    const text = (
      <>
        <span>{labels[j]}</span>
        {onOpen && <b aria-hidden="true"> ›</b>}
        <strong className={value === null ? "serif-display text-ink!" : key === "result" && value > 0 ? "text-success" : undefined}>{formatted}</strong>
        {basis !== null && <small id={detailId && detailId + "-percent"}>{(Number(basis) / 100).toFixed(2)}%</small>}
        {key === "margin" && marginAsSubtotal && (
          <small id={detailId && detailId + "-subtotal"} className="flow-subtotal">
            {subtotalWord === "parcial" ? "Parcial" : "Subtotal aritmético"}
          </small>
        )}
        {key === "result" && residualCents !== null && (
          <small id={detailId && detailId + "-residual"} className="flow-residual">
            Residual {subtotalWord} · {amount(residualCents)}
          </small>
        )}
        {progress && key === "result" && <small id={detailId && detailId + "-reason"}>{progress.reason}</small>}
        {j === 0 &&
          origins.map((x, i) => (
            <span id={detailId && detailId + "-origin-" + i} className="flow-origin" key={x.label}>
              {x.label}
              {origins.length > 1 ? " · " + amount(x.totalCents) : ""}
            </span>
          ))}
      </>
    );
    const className = "flow-node flow-" + key;
    return onOpen ? (
      <Button
        aria-label={progress ? labels[j] + " · " + formatted : undefined}
        aria-describedby={descriptions || undefined}
        variant="ghost"
        className={className}
        onFocus={() => setActive(key)}
        onBlur={() => setActive(null)}
        onClick={() => onOpen(key)}
      >
        {text}
      </Button>
    ) : (
      <div className={className}>{text}</div>
    );
  }
  if (hasInvalidAmount) {
    return (
      <section className="financial-flow" aria-label="Origen de ventas acreditadas" data-interactive={!!onOpen}>
        {node(0)}{node(1)}{node(2)}{node(3)}{node(4)}
      </section>
    );
  }
  const width = (n: number) => (n / s) * 160;
  // #903 (PO 21-dic): the margin band draws from accredited arithmetic (the
  // labelled subtotal) or from the fully-known margin. An illegible cost
  // leaves NO band — only the magnitude-free guide — so the gastos never hang
  // from a zero-height node: without a margin band there is no ribbon at all.
  const margin = marginCents === null ? 0 : width(marginCents),
    cost = progress?.cost === "pending" ? 0 : width(c),
    result = progress ? 0 : width(r),
    expenses = progress?.expenses === "pending" || margin <= 0 || e > (marginCents ?? 0) ? 0 : width(e);
  const expenseStart = progress ? margin - expenses : result;
  // Reserve space outside the monetary scale when expenses consume the entire margin.
  const offsetGuide = progress && expenseStart < 20 && expenses > 0;
  const mobileViewBox = offsetGuide ? "-12 0 192 100" : "0 0 180 100";
  function ribbon(key: Key, start: number, end: number, size: number, vertical = false, left = 0) {
    if (!size || size < 0 || size > 160) return null;
    const axis = vertical ? "width" : "height";
    const pattern = id + key + axis;
    const out = key === "costs" || key === "expenses";
    const span = 500;
    const path = vertical
      ? `M${start} 0 C${start} 50 ${end} 50 ${end} 100 h${size} C${end + size} 50 ${start + size} 50 ${start + size} 0 Z`
      : `M${left} ${start} c245 0 ${span - 245} ${end - start} ${span} ${end - start} v${size} c-245 0 -${span - 245} ${start - end} -${span} ${start - end} Z`;
    return (
      <g className={"flow-" + key} onClick={() => onOpen?.(key)}>
        <path
          d={path}
          fill="currentColor"
          opacity={active === key ? 0.97 : key === "result" ? 0.89 : out ? 0.49 : 0.68}
        />
        {out && (
          <>
            <defs>
              <pattern
                id={pattern}
                width="8"
                height="8"
                patternUnits="userSpaceOnUse"
                patternTransform={key === "costs" ? "rotate(32)" : "rotate(-45)"}
              >
                <rect width={key === "costs" ? 2 : 3} height="8" fill="currentColor" opacity=".9" />
              </pattern>
            </defs>
            <path d={path} fill={`url(#${pattern})`} />
          </>
        )}
        <rect
          data-axis={axis}
          x={vertical ? end : left + 495}
          y={vertical ? 94 : end}
          width={vertical ? size : 10}
          height={vertical ? 6 : size}
          fill="currentColor"
        />
      </g>
    );
  }
  return (
    <section
      className="financial-flow"
      aria-label={progress ? "Origen de ventas acreditadas" : "Distribución de las ventas en pesos mexicanos"}
      data-interactive={!!onOpen}
    >
      {node(0)}
      <svg className="flow-first" viewBox={mobileViewBox} preserveAspectRatio="none" aria-hidden="true">
        {progress?.marginPending && margin <= 0 && <path d="M4 0 Q4 80 12 100" className="flow-guide" />}
        {ribbon("margin", 10, 0, margin, true)}
        {ribbon("costs", 170 - cost, 180 - cost, cost, true)}
        <rect x="10" width="160" height="6" fill="var(--ink)" />
      </svg>
      {node(1)}
      {node(2)}
      <svg className="flow-wide" viewBox={offsetGuide ? "-6 -14 1012 258" : "-6 -2 1012 246"} preserveAspectRatio="none" aria-hidden="true">
        {progress && (
          <path className="flow-guide" d={margin > 0
            ? offsetGuide ? "M500 -8 H1000" : "M500 0 H1000"
            : "M0 30 C245 30 255 0 500 0 H1000"} />
        )}
        {ribbon("margin", 40, 0, margin)}
        {ribbon("costs", 200 - cost, 242 - cost, cost)}
        {ribbon("result", 0, 0, result, false, 500)}
        {ribbon("expenses", expenseStart, 242 - expenses, expenses, false, 500)}
        <rect x="-5" y="40" width="10" height="160" fill="var(--ink)" />
        {margin > 0.7 && <rect x="495" width="10" height={margin} fill="var(--ink)" />}
      </svg>
      <svg className="flow-second" viewBox={mobileViewBox} preserveAspectRatio="none" aria-hidden="true">
        {progress && margin > 0 && (
          <path className="flow-guide" d={offsetGuide ? "M-8 0 V100" : `M${Math.min(12, Math.max(2, margin / 2))} 0 V100`} />
        )}
        {progress && margin <= 0 && <path className="flow-guide" d={offsetGuide ? "M-8 0 V100" : "M12 0 V100"} />}
        {ribbon("result", 0, 0, result, true)}
        {ribbon(
          "expenses",
          expenseStart,
          Math.min(180 - expenses, Math.max(result + 20, 134 - expenses / 2)),
          expenses,
          true,
        )}
        {margin > 0.7 && <rect width={margin} height="6" fill="var(--flow-margin,var(--forest))" />}
      </svg>
      {node(3)}
      {node(4)}
    </section>
  );
}
