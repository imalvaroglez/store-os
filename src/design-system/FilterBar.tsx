import type { ReactNode } from "react";
import { Button } from "./Button";
import { SelectField, TextField } from "./FormField";

// #979 — the single filter surface for list screens. The screen describes
// DIMENSIONS (chips with counts, selects, search); FilterBar owns the
// canonical layout and control anatomy. Queries, counts and state stay in
// the feature (presentation/domain separation accepted in #979); list state
// lives in useListRestore, never in ad-hoc useState.

export interface FilterChipOption {
  value: string;
  label: string;
  /** Shown as the big figure; undefined renders no figure. */
  count?: number;
  /** Optional derivation under the figure (e.g. "Falta cobrar: $X"). */
  hint?: ReactNode;
}

export type FilterControl =
  | { kind: "select"; label: string; value: string; onChange: (value: string) => void; options: Array<{ value: string; label: string }> }
  | { kind: "search"; label: string; placeholder?: string; value: string; onChange: (value: string) => void };

export interface FilterBarProps {
  chips?: { value: string; onChange: (value: string) => void; options: FilterChipOption[] };
  controls?: FilterControl[];
  /** Screen-owned toggle/action row under the controls (e.g. "Por surtir",
   * "Más filtros", "Limpiar") — presentation only, state stays in the screen. */
  actions?: ReactNode;
}

const CHIP_COLUMNS: Record<number, string> = {
  1: "sm:grid-cols-1",
  2: "sm:grid-cols-2",
  3: "sm:grid-cols-3",
  4: "sm:grid-cols-4",
};

export function FilterBar({ chips, controls, actions }: FilterBarProps) {
  const chipColumnClass = chips ? (CHIP_COLUMNS[chips.options.length] ?? "sm:grid-cols-5") : undefined;
  return (
    <>
      {chips && chips.options.length > 0 && (
        <div className={`grid grid-cols-2 gap-3 ${chipColumnClass} mb-5`}>
          {chips.options.map((option) => (
            <Button
              key={option.value}
              variant={chips.value === option.value ? "primary" : "secondary"}
              aria-pressed={chips.value === option.value}
              className="text-left h-auto"
              onClick={() => chips.onChange(option.value)}
            >
              {option.count !== undefined && (
                <>
                  <span className="block text-xs opacity-75">{option.label}</span>
                  <span className="block text-xl leading-tight">{option.count}</span>
                </>
              )}
              {option.count === undefined && <span className="block text-xs opacity-75">{option.label}</span>}
              {option.hint}
            </Button>
          ))}
        </div>
      )}
      {controls && controls.length > 0 && (
        <div className={`grid gap-3 mb-5 ${controls.length >= 3 ? "sm:grid-cols-3" : "sm:grid-cols-2"}`}>
          {controls.map((control) =>
            control.kind === "select" ? (
              <SelectField
                key={control.label}
                label={control.label}
                value={control.value}
                onChange={control.onChange}
                options={control.options}
              />
            ) : (
              <TextField
                key={control.label}
                label={control.label}
                type="search"
                autoComplete="off"
                placeholder={control.placeholder}
                value={control.value}
                onChange={(event) => control.onChange(event.target.value)}
              />
            )
          )}
        </div>
      )}
      {actions && <div className="flex flex-wrap items-center gap-2 mb-5">{actions}</div>}
    </>
  );
}
