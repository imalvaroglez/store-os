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
  const cents = [
    s,
    progress?.cost === "pending" || invalidCost ? null : -c,
    progress?.marginPending || invalidSales || invalidCost ? null : m,
    progress?.expenses === "pending" || invalid[3] ? null : -e,
    progress ? null : r,
  ];
  const labels = [
    salesLabel,
    progress?.cost === "partial" ? "Costo acreditado · parcial" : "Costo de venta",
    "Margen bruto",
    progress?.expenses === "partial" ? "Gastos acreditados · parcial" : "Gastos operativos",
    onOpen ? "Resultado operativo" : "Resultado sellado",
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
      : value === null ? key === "result" ? "Sin determinar" : "Pendiente"
      : amount(value);
    const detailId = progress && onOpen ? id + "-" + key : undefined;
    const descriptions = detailId ? [
      basis !== null && detailId + "-percent",
      key === "result" && detailId + "-reason",
      ...(j === 0 ? origins.map((_, i) => detailId + "-origin-" + i) : []),
    ].filter(Boolean).join(" ") : undefined;
    const text = (
      <>
        <span>{labels[j]}</span>
        {onOpen && <b aria-hidden="true"> ›</b>}
        <strong className={value === null ? "serif-display text-ink!" : key === "result" && value > 0 ? "text-success" : undefined}>{formatted}</strong>
        {basis !== null && <small id={detailId && detailId + "-percent"}>{(Number(basis) / 100).toFixed(2)}%</small>}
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
  const margin = progress?.marginPending ? 0 : width(m),
    cost = progress?.cost === "pending" ? 0 : width(c),
    result = progress ? 0 : width(r),
    expenses = progress?.expenses === "pending" || (!progress?.marginPending && e > m) ? 0 : width(e);
  const expenseStart = progress ? margin - expenses : result;
  // Reserve space outside the monetary scale when expenses consume the entire margin.
  const offsetGuide = progress && !progress.marginPending && expenseStart < 20;
  const mobileViewBox = offsetGuide ? "-12 0 192 100" : "0 0 180 100";
  function ribbon(key: Key, start: number, end: number, size: number, vertical = false, left = 0) {
    if (!size || size < 0 || size > 160) return null;
    const axis = vertical ? "width" : "height";
    const pattern = id + key + axis;
    const out = key === "costs" || key === "expenses";
    // Leave a horizontal gap beyond the cost cap (x=505), even when
    // both deductions span the full sales scale. Keep the far endpoint fixed.
    const inset = progress?.marginPending && key === "expenses" && !vertical ? 20 : 0;
    const span = 500 - inset;
    const path = vertical
      ? `M${start} 0 C${start} 50 ${end} 50 ${end} 100 h${size} C${end + size} 50 ${start + size} 50 ${start + size} 0 Z`
      : `M${left + inset} ${start} c245 0 ${span - 245} ${end - start} ${span} ${end - start} v${size} c-245 0 -${span - 245} ${start - end} -${span} ${start - end} Z`;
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
        {progress?.marginPending && <path d="M4 0 Q4 80 12 100" className="flow-guide" />}
        {ribbon("margin", 10, 0, margin, true)}
        {ribbon("costs", 170 - cost, 180 - cost, cost, true)}
        <rect x="10" width="160" height="6" fill="var(--ink)" />
      </svg>
      {node(1)}
      {node(2)}
      <svg className="flow-wide" viewBox={offsetGuide ? "-6 -14 1012 258" : "-6 -2 1012 246"} preserveAspectRatio="none" aria-hidden="true">
        {progress && <path className="flow-guide" d={progress.marginPending ? "M0 30 C245 30 255 0 500 0 H1000" : offsetGuide ? "M500 -8 H1000" : "M500 0 H1000"} />}
        {ribbon("margin", 40, 0, margin)}
        {ribbon("costs", 200 - cost, 242 - cost, cost)}
        {ribbon("result", 0, 0, result, false, 500)}
        {ribbon("expenses", progress?.marginPending ? 12 : expenseStart, 242 - expenses, expenses, false, 500)}
        <rect x="-5" y="40" width="10" height="160" fill="var(--ink)" />
        <rect x="495" width="10" height={margin} fill="var(--ink)" />
      </svg>
      <svg className="flow-second" viewBox={mobileViewBox} preserveAspectRatio="none" aria-hidden="true">
        {progress && <path className="flow-guide" d={offsetGuide ? "M-8 0 V100" : "M12 0 V100"} />}
        {ribbon("result", 0, 0, result, true)}
        {ribbon(
          "expenses",
          progress?.marginPending ? 20 : expenseStart,
          Math.min(180 - expenses, Math.max(result + 20, 134 - expenses / 2)),
          expenses,
          true,
        )}
        <rect width={margin} height="6" fill="var(--flow-margin,var(--forest))" />
      </svg>
      {node(3)}
      {node(4)}
    </section>
  );
}
