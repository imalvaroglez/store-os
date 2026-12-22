import { looseText } from "../lib/text";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { fieldBase, FormField } from "./FormField";
import { Button } from "./Button";

export type SearchSelectOption = {
  value: string;
  label: string;
  detail?: ReactNode;
  keywords?: string;
};

export function SearchSelect({
  label,
  value,
  options,
  onChange,
  onSelect,
  placeholder,
  emptyLabel = "No hay coincidencias.",
  inputRef,
  disabled = false,
  action,
  labelClassName,
}: {
  label: string;
  value: string;
  options: SearchSelectOption[];
  onChange: (value: string) => void;
  onSelect: (option: SearchSelectOption) => void;
  placeholder?: string;
  emptyLabel?: string;
  inputRef?: Ref<HTMLInputElement>;
  disabled?: boolean;
  action?: { label: string; onClick: () => void };
  labelClassName?: string;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const inputId = useId();
  const listId = `${inputId}-list`;

  const filtered = useMemo(() => {
    const needle = value.trim().toLocaleLowerCase("es-MX");
    if (!needle) return options.slice(0, 50);
    // #219 fase 1b (misión UX): a phone dictated with spaces/dashes/parens
    // ("55-1234 5678") must find the stored "5512345678", and a name typed
    // without accents ("maria jose") must find "María José". Loose pass =
    // diacritics folded + only letters/digits; the verbatim pass keeps the
    // exact previous behavior for everything else.
    const loose = looseText;
    const looseNeedle = loose(needle);
    return options
      .filter((option) => {
        const haystack = `${option.label} ${option.keywords ?? ""}`.toLocaleLowerCase("es-MX");
        return haystack.includes(needle) || (looseNeedle.length > 0 && loose(haystack).includes(looseNeedle));
      })
      .slice(0, 50);
  }, [options, value]);

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [open]);

  function select(option: SearchSelectOption) {
    onSelect(option);
    setOpen(false);
    setActive(0);
  }

  return (
    <FormField label={label} labelClassName={labelClassName}>
      <div ref={rootRef} className="relative">
        <input
          ref={inputRef}
          id={inputId}
          className={fieldBase}
          aria-label={label}
          autoComplete="off"
          disabled={disabled}
          role="combobox"
          aria-autocomplete="list"
          aria-controls={listId}
          aria-expanded={open && !disabled}
          aria-activedescendant={open && !disabled && filtered[active] ? `${listId}-option-${active}` : undefined}
          placeholder={placeholder}
          value={value}
          onFocus={() => setOpen(true)}
          // Touching an already-focused input does not fire focus again. After
          // selecting a list option, reopen on click so the same field can be
          // searched or changed again on mobile without requiring blur first.
          onClick={() => setOpen(true)}
          onBlur={(event) => {
            // Tab/click away closes the listbox; focus moving INTO the listbox
            // (option click) must keep it open or the click would never land.
            // Safari can report relatedTarget=null during a touch. pointerdown
            // below already closes outside taps; leave null blurs mounted for
            // the option's click to select the row.
            if (event.relatedTarget && !rootRef.current?.contains(event.relatedTarget as Node)) setOpen(false);
          }}
          onChange={(event) => {
            onChange(event.target.value);
            setOpen(true);
            setActive(0);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              setOpen(false);
              return;
            }
            if (event.key === "ArrowDown") {
              event.preventDefault();
              setOpen(true);
              setActive((current) => Math.min(current + 1, Math.max(0, filtered.length - 1)));
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              setActive((current) => Math.max(0, current - 1));
            } else if (event.key === "Enter" && open && filtered[active]) {
              event.preventDefault();
              select(filtered[active]);
            }
          }}
        />

        {open && !disabled && (
          <div
            className="absolute inset-x-0 top-full z-40 mt-2 max-h-64 overflow-y-auto rounded-lg border border-edge bg-surface p-1.5 shadow-lift"
          >
            {action && (
              <div className="mb-1 border-b border-edge pb-1">
                <Button type="button" variant="ghost" full onClick={() => { setOpen(false); action.onClick(); }}>
                  {action.label}
                </Button>
              </div>
            )}
            <div id={listId} role="listbox">
              {filtered.length > 0 ? filtered.map((option, index) => (
                <button
                  key={option.value}
                  id={`${listId}-option-${index}`}
                  type="button"
                  role="option"
                  aria-selected={index === active}
                  className={`block min-h-10 w-full rounded-md px-3 py-2 text-left transition-colors ${
                    index === active ? "bg-surface-muted" : "hover:bg-surface-muted"
                  }`}
                  onMouseEnter={() => setActive(index)}
                  onClick={() => select(option)}
                >
                  <span className="block truncate text-sm font-semibold text-on-surface">{option.label}</span>
                  {option.detail && <span className="block truncate text-xs text-on-surface-soft">{option.detail}</span>}
                </button>
              )) : (
                <p className="px-3 py-3 text-sm text-on-surface-soft" role="status">{emptyLabel}</p>
              )}
            </div>
          </div>
        )}
      </div>
    </FormField>
  );
}
