import type { MouseEvent, ReactNode } from "react";
import { Card } from "./Card";
import { StatRow } from "./Money";
import { ProductImage } from "./ProductImage";

// #979 — the single anatomy for entity cards. Two variants only:
//
// document — identity top, money grid below, then notes / specialized
//   content / inline flag badges / action row / primary action band.
//   Pedidos is the reference consumer.
// profile — identity left, money as a right-aligned stack, actions menu
//   beside it (the menu's stopPropagation is owned here). Clientes is the
//   reference consumer.
//
// Screens pass data and slots; the grid/flex scaffolding lives ONLY here.
// Building this anatomy by hand in src/features/** is a DESIGN.md violation.

export interface EntityMoneyRow {
  label: string;
  children: ReactNode;
  tone?: "default" | "danger" | "success";
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
  interactiveTitle?: string;
  nowrapLabel?: boolean;
  /** A derivation note that belongs to THIS stat cell (e.g. posventa:
   * "total efectivo $Y"), rendered under the figure — never as its own row. */
  footnote?: ReactNode;
}

const MONEY_COLUMNS: Record<string, string> = {
  "2": "grid-cols-2",
  "3": "grid-cols-3",
  "2 md:4": "grid-cols-2 md:grid-cols-4",
  "2 md:3": "grid-cols-2 md:grid-cols-3",
};

export interface EntityMoneyGroup {
  rows: EntityMoneyRow[];
  /** Canonical column token; default "3". */
  columns?: keyof typeof MONEY_COLUMNS & string;
}

export interface EntityCardProps {
  variant?: "document" | "profile";
  title: ReactNode;
  subtitle?: ReactNode;
  /** document: gallery thumb beside the identity (product cards). */
  image?: { src?: string; alt: string };
  /** document: corner menu (⋯); its stopPropagation is owned here, like the
   * profile actions slot — a card with onOpen never opens through its menu. */
  menu?: ReactNode;
  /** document: the right-hand badge stack. */
  badges?: ReactNode;
  /** document: canonical wrap row (xs, soft). profile: bare fragment placed
   * under the subtitle in the identity column. */
  meta?: ReactNode;
  /** document: money groups, top to bottom. */
  money?: EntityMoneyGroup[];
  /** profile: right-aligned money stack. */
  moneyRows?: EntityMoneyRow[];
  /** Prose lines (the consumer owns each <p>'s copy); no wrapper added. */
  notes?: ReactNode;
  /** Specialized block that owns its own surface (e.g. Preparación). */
  content?: ReactNode;
  /** document: inline flag badges (shortages, reconciliations). */
  flags?: ReactNode;
  /** document: bottom action row. profile: the ⋯ menu slot (click-safe). */
  actions?: ReactNode;
  /** document: the full-width primary band (verb + charge), under actions. */
  primaryActions?: { main?: ReactNode; aside?: ReactNode; footnote?: ReactNode };
  /** document: trailing fragment that must render after the action band. */
  afterActions?: ReactNode;
  onOpen?: () => void;
  keyboardActionLabel?: string;
  className?: string;
}

export function EntityCard({
  variant = "document",
  title,
  subtitle,
  image,
  menu,
  badges,
  meta,
  money,
  moneyRows,
  notes,
  content,
  flags,
  actions,
  primaryActions,
  afterActions,
  onOpen,
  keyboardActionLabel,
  className = "",
}: EntityCardProps) {
  if (variant === "profile") {
    return (
      <Card onClick={onOpen} keyboardActionLabel={keyboardActionLabel} className={className}>
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h3 className="font-semibold text-ink truncate">{title}</h3>
            {subtitle && <p className="text-xs text-ink-soft truncate">{subtitle}</p>}
            {meta}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {moneyRows && moneyRows.length > 0 && (
              <div className="text-right space-y-1">
                {moneyRows.map((row) => (
                  <StatRow key={row.label} label={row.label} tone={row.tone} onClick={row.onClick} interactiveTitle={row.interactiveTitle} nowrapLabel={row.nowrapLabel}>
                    {row.children}
                  </StatRow>
                ))}
              </div>
            )}
            {actions && <div onClick={(event) => event.stopPropagation()}>{actions}</div>}
          </div>
        </div>
      </Card>
    );
  }
  return (
    <Card onClick={onOpen} keyboardActionLabel={keyboardActionLabel} className={`p-4 sm:p-5 ${className}`}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-start gap-3 min-w-0">
          {image && <ProductImage src={image.src} alt={image.alt} size="thumb" />}
          <div className="min-w-0">
            <h3 className="font-semibold text-ink truncate">{title}</h3>
            {subtitle && <p className="text-xs text-ink-soft truncate">{subtitle}</p>}
          </div>
        </div>
        {(menu || badges) && (
          <div className="flex flex-col items-end gap-1 shrink-0">
            {menu && <div onClick={(event) => event.stopPropagation()}>{menu}</div>}
            {badges && <div className="flex flex-col items-end gap-1">{badges}</div>}
          </div>
        )}
      </div>
      {meta && <div className="flex flex-wrap gap-2 mt-3 text-xs text-ink-soft">{meta}</div>}
      {money?.map((group, index) => {
        const columns = MONEY_COLUMNS[group.columns ?? "3"] ?? MONEY_COLUMNS["3"];
        return (
          <div key={index} className={`grid ${columns} gap-3 mt-3 text-sm`}>
            {group.rows.map((row) => (
              <div key={row.label} className="min-w-0">
                <StatRow label={row.label} tone={row.tone} onClick={row.onClick} interactiveTitle={row.interactiveTitle} nowrapLabel={row.nowrapLabel}>
                  {row.children}
                </StatRow>
                {row.footnote}
              </div>
            ))}
          </div>
        );
      })}
      {notes}
      {content}
      {flags && <div className="flex flex-wrap gap-2 mt-2">{flags}</div>}
      {actions && (
        <div className="mt-3 flex flex-wrap gap-2" onClick={(event) => event.stopPropagation()}>
          {actions}
        </div>
      )}
      {primaryActions && (primaryActions.main || primaryActions.aside || primaryActions.footnote) && (
        <div className="mt-3 flex flex-col gap-2">
          {(primaryActions.main || primaryActions.aside) && (
            <div className="flex gap-2">
              {primaryActions.main}
              {primaryActions.aside}
            </div>
          )}
          {primaryActions.footnote}
        </div>
      )}
      {afterActions}
    </Card>
  );
}
