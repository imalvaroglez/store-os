import { useEffect, useMemo, useRef, useState } from "react";
import {
  Badge,
  Button,
  Card,
  CheckboxField,
  Dialog,
  Money,
  SelectField,
  TextField,
  useToast,
} from "../../design-system";
import { baseCostForTier, resolveRule, rulesSignature, suggestedPriceFor } from "../../lib/pricingRules";
import { packagingConfigured, packagingGaps } from "../../lib/pricingBands";
import type { PricingRulesConfig, Product, StorePackaging } from "../../types";

type Tier = { id: string; label: string; order: number };
type ProductRevision = Pick<Product, "storeId" | "categoryIds" | "cost" | "prices" | "quantityOnHand" | "status" | "updatedAt"> & {
  variants?: Product["variants"];
};
type PriceUpdate = { id: string; prices: Record<string, number>; expected: ProductRevision & { categoryId: string; categoryRulesSignature: string } };
type ApplyResult = { updatedIds: string[]; failedIds: string[]; unknownIds?: string[]; projectionFailed?: boolean };

type TierImpact = {
  tierId: string;
  label: string;
  current?: number;
  proposed?: number;
  status: "safe" | "review" | "unchanged" | "none";
  reason?: string;
};

type ProductImpact = {
  product: Product;
  tiers: TierImpact[];
  safePrices: Record<string, number>;
  safePriceCount: number;
  reviewPriceCount: number;
  noSuggestion: boolean;
  available: boolean;
};

function countLabel(value: number, singular: string, plural: string): string {
  return `${value} ${value === 1 ? singular : plural}`;
}

function productRevision(product: Product): string {
  return rulesSignature(productRevisionSnapshot(product));
}

function productRevisionSnapshot(product: Product): ProductRevision {
  return {
    storeId: product.storeId,
    categoryIds: product.categoryIds,
    cost: product.cost,
    prices: product.prices,
    quantityOnHand: product.quantityOnHand,
    status: product.status,
    updatedAt: product.updatedAt,
    variants: product.variants,
  };
}

export function getCategoryProductImpacts(input: {
  categoryId: string;
  products: Product[];
  tiers: Tier[];
  config: PricingRulesConfig | undefined;
  packaging: StorePackaging | undefined;
}): ProductImpact[] {
  const { categoryId, products, tiers, config, packaging } = input;
  return products
    .filter((product) => product.categoryIds?.includes(categoryId))
    .map((product) => {
      const byTier: TierImpact[] = tiers.map((tier) => {
        const current = product.prices?.[tier.id];
        const resolved = resolveRule(config, tier.id, product);
        if (resolved?.origin === "product") {
          return { tierId: tier.id, label: tier.label, current, status: "review", reason: "Precio especial de esta pieza" };
        }
        const categoryRule = config?.byCategory?.[categoryId]?.[tier.id];
        if (!categoryRule || resolved?.origin !== "category") {
          return { tierId: tier.id, label: tier.label, current, status: "none", reason: "Sin regla guardada para esta categoría" };
        }
        if (typeof product.cost !== "number" || !Number.isFinite(product.cost)) {
          return { tierId: tier.id, label: tier.label, current, status: "none", reason: "Falta el costo de compra" };
        }
        const gaps = packagingGaps(packaging, tier.id);
        if (!packagingConfigured(packaging, tier.id) || gaps.length > 0) {
          return { tierId: tier.id, label: tier.label, current, status: "review", reason: "Empaque por pieza incompleto" };
        }
        const baseCost = baseCostForTier(product, tier.id, packaging);
        const proposed = suggestedPriceFor(categoryRule, { baseCost, acquisitionCost: product.cost });
        if (proposed === null) {
          return { tierId: tier.id, label: tier.label, current, status: "none", reason: "El costo queda fuera de las bandas" };
        }
        if (proposed === current) {
          return { tierId: tier.id, label: tier.label, current, proposed, status: "unchanged" };
        }
        if (baseCost === undefined || proposed < baseCost) {
          return { tierId: tier.id, label: tier.label, current, proposed, status: "review", reason: "El precio quedaría bajo el costo base" };
        }
        return { tierId: tier.id, label: tier.label, current, proposed, status: "safe" };
      });
      const safePrices = Object.fromEntries(byTier.flatMap((tier) => tier.status === "safe" && tier.proposed !== undefined ? [[tier.tierId, tier.proposed]] : []));
      return {
        product,
        tiers: byTier,
        safePrices,
        safePriceCount: byTier.filter((tier) => tier.status === "safe").length,
        reviewPriceCount: byTier.filter((tier) => tier.status === "review" && tier.proposed !== undefined).length,
        noSuggestion: byTier.every((tier) => tier.status === "none"),
        available: product.status !== "archived" && (product.quantityOnHand ?? 0) > 0,
      };
    });
}

export function PricingCategoryApplyPanel({
  categoryId,
  products,
  tiers,
  config,
  packaging,
  rulesPersisted,
  onApply,
}: {
  categoryId: string;
  products: Product[];
  tiers: Tier[];
  config?: PricingRulesConfig;
  packaging?: StorePackaging;
  rulesPersisted: boolean;
  onApply: (updates: PriceUpdate[]) => Promise<void | ApplyResult>;
}) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [query, setQuery] = useState("");
  const [changeFilter, setChangeFilter] = useState("safe");
  const [availabilityFilter, setAvailabilityFilter] = useState("all");
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [lastResult, setLastResult] = useState<{ updated: string[]; failed: string[]; unknown: string[]; projectionFailed: boolean } | null>(null);
  const [staleReview, setStaleReview] = useState(false);
  const reviewedProducts = useRef<Record<string, string>>({});
  const reviewedRules = useRef("");

  const impacts = useMemo(() => getCategoryProductImpacts({ categoryId, products, tiers, config, packaging }), [categoryId, products, tiers, config, packaging]);
  const safeProducts = impacts.filter((impact) => impact.safePriceCount > 0);
  const reviewProducts = impacts.filter((impact) => impact.tiers.some((tier) => tier.status === "review"));
  const hasReviewablePrices = safeProducts.length > 0 || reviewProducts.length > 0;
  const safePriceCount = safeProducts.reduce((sum, impact) => sum + impact.safePriceCount, 0);
  const filtered = impacts.filter((impact) => {
    if (query.trim() && !impact.product.name.toLocaleLowerCase("es-MX").includes(query.trim().toLocaleLowerCase("es-MX"))) return false;
    if (availabilityFilter === "available" && !impact.available) return false;
    if (availabilityFilter === "unavailable" && impact.available) return false;
    if (changeFilter === "safe" && impact.safePriceCount === 0) return false;
    if (changeFilter === "review" && !impact.tiers.some((tier) => tier.status === "review")) return false;
    if (changeFilter === "none" && !impact.noSuggestion) return false;
    return true;
  });
  const eligible = filtered.filter((impact) => impact.safePriceCount > 0);
  const chosen = eligible.filter((impact) => selected[impact.product.id]);
  const selectedUpdates: PriceUpdate[] = chosen.map((impact) => ({
    id: impact.product.id,
    prices: { ...impact.safePrices },
    expected: {
      ...productRevisionSnapshot(impact.product),
      categoryId,
      categoryRulesSignature: rulesSignature(config?.byCategory?.[categoryId] ?? null),
    },
  }));
  const selectedPriceCount = chosen.reduce((sum, impact) => sum + impact.safePriceCount, 0);
  const selectedUp = chosen.reduce((sum, impact) => sum + impact.tiers.filter((tier) => tier.status === "safe" && (tier.current === undefined || tier.proposed! > tier.current)).length, 0);
  const selectedDown = selectedPriceCount - selectedUp;

  useEffect(() => {
    // The confirmed apply updates the subscribed product snapshot. Ignore that
    // local refresh until the operation has returned and cleared selection;
    // otherwise our own commit looks like a concurrent edit to the review.
    if (!open || busy) return;
    const selectedIds = Object.keys(selected).filter((id) => selected[id]);
    const stale = selectedIds.some((id) => {
      const current = products.find((product) => product.id === id);
      return !current || reviewedProducts.current[id] !== productRevision(current);
    }) || reviewedRules.current !== JSON.stringify(config ?? null);
    if (stale) {
      setStaleReview(true);
      setSelected({});
    }
  }, [open, selected, products, config, busy]);

  useEffect(() => {
    if (open && !rulesPersisted) {
      setConfirm(false);
      setSelected({});
      setStaleReview(true);
    }
  }, [open, rulesPersisted]);

  function beginReview() {
    setSelected(Object.fromEntries(safeProducts.filter((impact) => impact.available).map((impact) => [impact.product.id, true])));
    reviewedProducts.current = Object.fromEntries(safeProducts.map((impact) => [impact.product.id, productRevision(impact.product)]));
    reviewedRules.current = JSON.stringify(config ?? null);
    setStaleReview(false);
    setQuery("");
    setChangeFilter("all");
    setAvailabilityFilter("available");
    setOpen(true);
  }

  async function apply() {
    const stale = !rulesPersisted || chosen.some((impact) => reviewedProducts.current[impact.product.id] !== productRevision(impact.product)) || reviewedRules.current !== JSON.stringify(config ?? null);
    if (stale) {
      setConfirm(false);
      setStaleReview(true);
      setSelected({});
      toast.error("La categoría o sus productos cambiaron desde la revisión. Vuelve a revisar los precios actuales.");
      return;
    }
    setConfirm(false);
    setBusy(true);
    try {
      const result = await onApply(selectedUpdates);
      const updated = result?.updatedIds ?? selectedUpdates.map((update) => update.id);
      const failed = result?.failedIds ?? [];
      const unknown = result?.unknownIds ?? [];
      const projectionFailed = result?.projectionFailed ?? false;
      setLastResult({ updated, failed, unknown, projectionFailed });
      if (failed.length || unknown.length) {
        setSelected(Object.fromEntries(failed.map((id) => [id, true])));
      } else {
        setSelected({});
      }
      const errors: string[] = [];
      if (unknown.length) errors.push(`${countLabel(unknown.length, "resultado", "resultados")} no se pudo confirmar; revisa esos productos antes de reintentar`);
      if (failed.length) errors.push(`${countLabel(updated.length, "producto", "productos")} actualizado${updated.length === 1 ? "" : "s"}; ${countLabel(failed.length, "producto", "productos")} ${failed.length === 1 ? "sigue pendiente" : "siguen pendientes"}`);
      if (projectionFailed) errors.push("el catálogo público no se actualizó; usa Republicar catálogo en la tienda");
      if (errors.length) toast.error(`${errors.join(". ")}.`);
    } catch {
      setLastResult({ updated: [], failed: [], unknown: selectedUpdates.map((update) => update.id), projectionFailed: false });
      setSelected({});
      toast.error("No se pudo confirmar el resultado. Revisa los precios guardados antes de reintentar.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="space-y-3" role="region" aria-label="Impacto de precios de la categoría">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="font-semibold text-on-surface">{countLabel(safeProducts.length, "producto", "productos")} con cambios seguros</p>
          <p className="text-sm text-on-surface-soft">{countLabel(safePriceCount, "precio", "precios")} cambiarían · {countLabel(reviewProducts.length, "producto", "productos")} requieren revisión · {impacts.filter((impact) => impact.noSuggestion).length} sin sugerencia</p>
        </div>
        <Button disabled={!rulesPersisted || !hasReviewablePrices} onClick={beginReview}>Revisar cambios ({safeProducts.length})</Button>
      </div>
      {!rulesPersisted && <p className="text-sm text-on-surface-soft">Guarda la tabla para revisar precios con reglas persistidas.</p>}
      {lastResult && <p role="status" className="text-sm text-on-surface">{lastResult.updated.length ? `${countLabel(lastResult.updated.length, "producto", "productos")} actualizado${lastResult.updated.length === 1 ? "" : "s"}` : "Sin resultado confirmado"}{lastResult.failed.length ? ` · ${countLabel(lastResult.failed.length, "producto", "productos")} ${lastResult.failed.length === 1 ? "pendiente" : "pendientes"}` : ""}{lastResult.unknown.length ? ` · ${countLabel(lastResult.unknown.length, "producto", "productos")} por verificar` : ""}{lastResult.projectionFailed ? " · catálogo público pendiente de actualizar" : ""}.</p>}
      {staleReview && <p role="alert" className="text-sm text-warning">Los datos cambiaron durante la revisión. Abre de nuevo Revisar cambios para confirmar la versión vigente.</p>}

      {open && (
        <section aria-label="Cambios de la categoría" className="space-y-3 border-t border-edge pt-3">
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-52 flex-1"><TextField label="Buscar producto" value={query} onChange={(event) => setQuery(event.target.value)} /></div>
            <div className="min-w-40"><SelectField label="Cambios" value={changeFilter} onChange={setChangeFilter} options={[{ value: "safe", label: "Solo cambios seguros" }, { value: "review", label: "Requieren revisión" }, { value: "none", label: "Sin sugerencia" }, { value: "all", label: "Todos" }]} /></div>
            <div className="min-w-40"><SelectField label="Existencia" value={availabilityFilter} onChange={setAvailabilityFilter} options={[{ value: "all", label: "Cualquier existencia" }, { value: "available", label: "Con existencia" }, { value: "unavailable", label: "Agotados o archivados" }]} /></div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="secondary" disabled={eligible.length === 0 || busy} onClick={() => setSelected((current) => ({ ...current, ...Object.fromEntries(eligible.map((impact) => [impact.product.id, true])) }))}>
              Seleccionar cambios seguros ({eligible.length})
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setSelected({})}>Limpiar selección</Button>
            <span className="text-sm text-on-surface-soft">{countLabel(chosen.length, "producto", "productos")} · {countLabel(selectedPriceCount, "precio", "precios")} ({selectedUp} suben, {selectedDown} bajan)</span>
          </div>
          <div className="max-h-[60vh] space-y-2 overflow-y-auto pr-1">
            {filtered.map((impact) => (
              <div key={impact.product.id} className="rounded-lg border border-edge bg-surface px-3 py-2">
                {impact.safePriceCount > 0 ? (
                  <CheckboxField label={impact.product.name} checked={!!selected[impact.product.id]} disabled={busy} onChange={(checked) => setSelected((current) => ({ ...current, [impact.product.id]: checked }))} />
                ) : <p className="font-medium text-on-surface">{impact.product.name}</p>}
                <p className="text-xs text-on-surface-soft">Costo de compra {typeof impact.product.cost === "number" && Number.isFinite(impact.product.cost) ? <Money amount={impact.product.cost} exact /> : "sin costo registrado"} · {impact.available ? "con existencia" : "agotado o archivado"}</p>
                <div className="grid gap-x-3 sm:grid-cols-3">
                  {impact.tiers.map((tier) => <p key={tier.tierId} className="text-sm text-on-surface-soft"><span className="font-medium text-on-surface">{tier.label}: </span>{tier.current !== undefined ? <Money amount={tier.current} exact /> : "sin precio"}{tier.proposed !== undefined && tier.proposed !== tier.current ? <> → <Money amount={tier.proposed} exact /></> : null}{tier.reason ? <span className="block text-xs">{tier.reason}</span> : null}</p>)}
                </div>
                {impact.tiers.some((tier) => tier.reason === "Precio especial de esta pieza") && <Badge tone="neutral">Precio especial de esta pieza; se conserva</Badge>}
              </div>
            ))}
            {filtered.length === 0 && <p className="text-sm text-on-surface-soft">No hay productos con este filtro.</p>}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm text-on-surface-soft">No se modifican costos ni existencias.</p>
            <Button disabled={selectedUpdates.length === 0 || busy} onClick={() => setConfirm(true)}>
              Aplicar {countLabel(selectedPriceCount, "precio", "precios")} en {countLabel(chosen.length, "producto", "productos")}
            </Button>
          </div>
        </section>
      )}

      <Dialog open={confirm} title="Confirmar cambios de precio" onClose={() => setConfirm(false)} footer={<div className="flex justify-end gap-2"><Button size="sm" variant="secondary" onClick={() => setConfirm(false)}>Cancelar</Button><Button size="sm" disabled={busy || selectedUpdates.length === 0} onClick={() => void apply()}>Confirmar y aplicar</Button></div>}>
        <div className="space-y-2 text-sm text-on-surface-soft">
          <p>{countLabel(chosen.length, "producto", "productos")} · {countLabel(selectedPriceCount, "precio", "precios")}: {selectedUp} suben y {selectedDown} bajan.</p>
          <p>No se modifican costos ni existencias. Los productos con excepción, costo o empaque incompleto requieren revisión.</p>
          <ul className="list-disc pl-5">{chosen.map((impact) => <li key={impact.product.id}>{impact.product.name}: {impact.tiers.filter((tier) => tier.status === "safe").map((tier, index) => <span key={tier.tierId}>{index > 0 ? " · " : ""}{tier.label} {tier.current !== undefined ? <Money amount={tier.current} exact /> : "sin precio"} → <Money amount={tier.proposed!} exact /></span>)}</li>)}</ul>
        </div>
      </Dialog>
    </Card>
  );
}
