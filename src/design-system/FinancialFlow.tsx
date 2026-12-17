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
export function FinancialFlow({ totals, channels = [], onOpen, salesLabel = "Ventas reconocidas" }: Props) {
  const id = useId().replace(/:/g, "");
  const [active, setActive] = useState<Key | null>(null);
  if (!supportsFinancialFlow(totals)) return null;
  const { salesCents: s, costCents: c, grossMarginCents: m, expensesCents: e, operatingResultCents: r } = totals;
  const cents = [s, -c, m, -e, r];
  const labels = [
    salesLabel,
    "Costo de venta",
    "Margen bruto",
    "Gastos operativos",
    onOpen ? "Resultado operativo" : "Resultado sellado",
  ];
  const origins =
    channels.every((x) => Number.isSafeInteger(x.totalCents) && x.totalCents >= 0) &&
    channels.reduce((sum, x) => sum + x.totalCents, 0) === s
      ? channels.filter((x) => x.totalCents > 0)
      : [];
  function node(j: number) {
    const key = keys[j],
      value = cents[j];
    // Round only the displayed percentage (nearest basis point, ties up).
    const basis = (BigInt(Math.abs(value)) * 10000n + BigInt(s) / 2n) / BigInt(s);
    const text = (
      <>
        <span>{labels[j]}</span>
        {onOpen && <b aria-hidden="true"> ›</b>}
        <strong className={key === "result" && value > 0 ? "text-success" : undefined}>{amount(value)}</strong>
        <small>{(Number(basis) / 100).toFixed(2)}%</small>
        {j === 0 &&
          origins.map((x) => (
            <span className="flow-origin" key={x.label}>
              {x.label}
              {origins.length > 1 ? " · " + amount(x.totalCents) : ""}
            </span>
          ))}
      </>
    );
    const className = "flow-node flow-" + key;
    return onOpen ? (
      <Button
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
  const width = (n: number) => (n / s) * 160;
  const margin = width(m),
    cost = width(c),
    result = width(r),
    expenses = width(e);
  function ribbon(key: Key, start: number, end: number, size: number, vertical = false, left = 0) {
    if (!size) return null;
    const axis = vertical ? "width" : "height";
    const pattern = id + key + axis;
    const out = key === "costs" || key === "expenses";
    const path = vertical
      ? `M${start} 0 C${start} 50 ${end} 50 ${end} 100 h${size} C${end + size} 50 ${start + size} 50 ${start + size} 0 Z`
      : `M${left} ${start} c245 0 255 ${end - start} 500 ${end - start} v${size} c-245 0 -255 ${start - end} -500 ${start - end} Z`;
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
      aria-label="Distribución de las ventas en pesos mexicanos"
      data-interactive={!!onOpen}
    >
      {node(0)}
      <svg className="flow-first" viewBox="0 0 180 100" preserveAspectRatio="none" aria-hidden="true">
        {ribbon("margin", 10, 0, margin, true)}
        {ribbon("costs", 10 + margin, 180 - cost, cost, true)}
        <rect x="10" width="160" height="6" fill="var(--ink)" />
      </svg>
      {node(1)}
      {node(2)}
      <svg className="flow-wide" viewBox="-6 -2 1012 246" preserveAspectRatio="none" aria-hidden="true">
        {ribbon("margin", 40, 0, margin)}
        {ribbon("costs", 40 + margin, 242 - cost, cost)}
        {ribbon("result", 0, 0, result, false, 500)}
        {ribbon("expenses", result, 242 - expenses, expenses, false, 500)}
        <rect x="-5" y="40" width="10" height="160" fill="var(--ink)" />
        <rect x="495" width="10" height={margin} fill="var(--ink)" />
      </svg>
      <svg className="flow-second" viewBox="0 0 180 100" preserveAspectRatio="none" aria-hidden="true">
        {ribbon("result", 0, 0, result, true)}
        {ribbon(
          "expenses",
          result,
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
