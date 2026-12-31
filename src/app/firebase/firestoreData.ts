import { publicAvailabilitySignal, publicAvailabilityValue } from "../../lib/publicAvailability";
import { closeReconciliationDocId, type CloseReconciliationDoc } from "../../lib/collectionReconciliation";
import { canDeleteImport, type StatementImportDoc } from "../../lib/statementImportStore";
import {
  arrayRemove,
  arrayUnion,
  collection,
  documentId,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getDocsFromServer,
  increment,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  startAfter,
  Timestamp,
  type DocumentData,
  type QueryDocumentSnapshot,
  type Transaction,
  type Unsubscribe,
  updateDoc,
  where,
  writeBatch,
} from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { getFirebase } from "./config";
import { functionsInstance } from "./functions";
import { refundCancelledOrderTrusted } from "./cancelledRefund";
import {
  colorLevelLineMoves,
  combinationReservationDeltasForOrderChange,
  reservationDeltasForOrderChange,
  variantReservationDeltasForOrderChange,
} from "../../lib/inventory";
import {
  applyCombinationDelta,
  applyVariantDelta,
  isVariantProduct,
  totalStock,
  variantHasSizes,
  variantStock,
  type CombinationStockDelta,
  type VariantStockDelta,
} from "../../lib/variants";
import { mergeProductOperational } from "../../lib/productMerge";
import { readAllPages } from "../../lib/paginatedRead";
// #547: re-exported so UI consumers read one module.
export { PublicCatalogConflictError, PublicCatalogPieceTooLargeError, PublicCatalogVerifyError } from "../../lib/publicCatalogSegments";
import {
  DEFAULT_SEGMENT_LIMITS,
  PublicCatalogConflictError,
  PublicCatalogVerifyError,
  buildCatalogManifest,
  originFingerprint,
  packCatalogSegments,
  segmentDocId,
  verifySegmentReadback,
  type CatalogManifest,
  type CatalogVersionSnapshot,
  type SegmentLimits,
} from "../../lib/publicCatalogSegments";
import { purchaseExpenseAdjustment, purchaseInventoryUpdates } from "../../lib/purchases";
import { applyConversion, buildConversionPreview, routeReservationsForConversion, type ConversionMapping, type ConversionResult } from "../../lib/variantConversion";
import { linkDocId, normalizeSupplierCode, type SupplierProductLink } from "../../lib/supplierLinks";
import { variantEffectivePrice } from "../../lib/variantPrice";
import { effectivePurchaseStatus, recalcPurchaseStatus, type PurchaseExpense } from "../../types";
import { todayIso } from "../../lib/dates";
import { uid } from "../../lib/ids";
import { partnerEditError } from "../../lib/partner";
import { applyCommercialDateEdit, changedCostLines, changedPriceLines, creditFieldCents, DEFAULT_ORDER_FOLIO_PREFIX, effectiveOrderStatus, invalidOrderQuantityIndexes, migrateOrder, normalizeOrderFolioPrefix, orderItems, orderDebtCents, paymentStatusForOrder, validateThirdPartyCollections } from "../../lib/orders";
import { rulesSignature } from "../../lib/pricingRules";
import { deliveryWithBalanceBlocked, uncoveredBalanceCents } from "../../features/orders/installments";
import { DeliveryEvidenceError, closedDeliveredLines, deliveredCostChanges, deliveredPriceChanges, deliveryEvidenceError, deliveryValuationItem, deliveryValidationError, effectiveDeliveryDate, orderFullyDelivered } from "../../lib/deliveries";
import { resolveCancelDeliveryConfirmation, type CancelDeliveryIntent } from "../../lib/cancelDeliveryConfirmation";
import { buildManualPriceEvents, priceChangeEvent, type PriceChangeEvent, type RuleChangeEvent } from "../../lib/priceDiagnostics";
import { buildCloseSnapshot, CloseSourcesConflict, closeDocId, closeReferenceDocId, type CloseSnapshotDoc } from "../../lib/closeAuthorization";
import { cdmxToday, paymentDateConfirmationDocId, type HistoricalFinancialAdjustment, type UndatedPaymentDateConfirmation } from "../../lib/monthlyClose";
import { validPeriod, type SettlementCloseEvidence } from "../../lib/orderSettlement";
import type { ProfitDistributionDoc } from "../../lib/profitDistribution";
import type { CloseAdjustmentDoc } from "../../lib/closeAdjustments";
import {
  INHERITED_DEPOSIT_PAYMENT_ID,
  docReceivedCents,
  inheritedDepositRecord,
  orderMoneyAfterPayments,
  signedAmountCents,
} from "../../features/orders/payments";
import { incidentsRefundCommittedCents, incidentsSaleAdjustmentCents, orderAmountCents } from "../../lib/orderMoney";
import { normalizeEmail, type AppUser } from "./auth";
import type { AppState, Store, Storefront, Product, ProductVariant, VariantSize, Order, Category, Purchase, OrderPayment, OrderCreditLedgerEntry, LooseExpense, ExpenseAssignment, OrderSaleExpense, SupplyConsumption, StorePackaging, PricingRulesConfig, PricingRule, OrderDelivery, CardPayment, OwnerLedgerEvent, StoreFinancials, PointOfSale, CancelDeliveryConfirmation } from "../../types";
import { applyCreditTrusted, releaseCreditTrusted } from "./creditFunctions";
import { convertOrderTrusted, type ConvertOrderResult } from "./pointFunctions";
import { authorizeProfitDistributionTrusted, type AuthorizeProfitDistributionInput } from "./profitDistributionFunctions";
import { IncidentEvidenceError, agreedSolutionStuckReason, incidentEvidenceError, incidentState } from "../../features/orders/incidents";
import { reconcileIncidentMoney, restitutionReleasedCents } from "../../features/orders/incidentMoney";
import type { OrderIncident, OrderIncidentEvent, OrderIncidentEventRecord, RankingConfirmation, PointEntry, PointOperation } from "../../types";
import { formatMoneyExact, publicPrice } from "../../lib/money";
import { tiersForStore, defaultTier } from "../../lib/pricing";
import { sameCommissionRate, storedCommissionRate, type CommissionFraction } from "../../lib/pointCutCommission";

/** Private writes may succeed before this public projection is denied/fails. */
import { emptySnapshotFromCacheIsFailure, STARTUP_LOAD_ERROR } from "./startupOutage";

export class PublicCatalogProjectionError extends Error {
  readonly originalError?: unknown;

  constructor(cause?: unknown) {
    super("No se pudo actualizar el catálogo público.");
    this.name = "PublicCatalogProjectionError";
    this.originalError = cause;
  }
}

function incidentEventRows(order: Record<string, unknown>, incidents: OrderIncident[]): OrderIncidentEventRecord[] {
  if (Array.isArray(order.incidentEvents)) return order.incidentEvents as OrderIncidentEventRecord[];
  return incidents.flatMap((incident) => (incident.events ?? []).map((event) => ({ incidentId: incident.id, event })));
}

function incidentTermsOnly(incidents: OrderIncident[]): Array<Omit<OrderIncident, "events">> {
  return incidents.map(({ events: _events, ...terms }) => terms);
}

// Cloud data adapter. The cloud analog of lib/storage.ts: the StoreProvider talks
// to this when signed in. Reads are scoped to the user (super_admin sees all
// stores; a member sees only stores whose memberUids include them). Writes go to
// the entity's own doc; security rules enforce membership server-side.

export const COLLECTIONS = ["stores", "products", "categories", "suppliers", "purchases", "customers", "orders", "expenses", "points"] as const;
// #524: point-of-sale config (client-savable via saveEntity) + evidence
// (callable-only writes; never in COLLECTIONS) — merchandise entries and
// operations, plus the Exhibidores registry (pointExhibitors).
const POINT_LISTENERS = ["points", "pointEntries", "pointOperations", "pointExhibitors"] as const;
const CLOUD_STATE_COLLECTIONS = [
  "products", "categories", "suppliers", "purchases", "customers", "orders", "expenses",
  "supplierLinks", "rankingConfirmations", ...POINT_LISTENERS,
] as const;
type CollectionName = (typeof COLLECTIONS)[number];

/** Load the authorized store directory; business documents arrive via listeners. */
export async function loadCloudState(user: AppUser, requestedStoreId?: string | null): Promise<AppState> {
  const { db } = getFirebase();

  // Super_admins can operate every store, so they need the complete business
  // store docs (WhatsApp, storefront, pricing, and membership). Members remain
  // scoped to stores where they are members.
  let stores: Store[] = [];
  if (user.role === "super_admin") {
    const snap = await getDocs(collection(db, "stores"));
    // #554: an empty answer served from cache means the backend was
    // unreachable and nothing is cached — a load FAILURE, not "no stores".
    if (emptySnapshotFromCacheIsFailure(snap)) throw new Error(STARTUP_LOAD_ERROR);
    stores = snap.docs.map((d) => ({ ...(d.data() as Store), id: d.id }));
  } else {
    const q = query(collection(db, "stores"), where("memberUids", "array-contains", user.uid));
    const snap = await getDocs(q);
    if (emptySnapshotFromCacheIsFailure(snap)) throw new Error(STARTUP_LOAD_ERROR);
    stores = snap.docs.map((d) => ({ ...(d.data() as Store), id: d.id }));
  }

  // Preserve the current selection when it is still accessible; otherwise
  // keep the existing first-accessible-store fallback. `null` is an explicit
  // request to stay in the store picker, while `undefined` means initial load.
  const activeStoreId = requestedStoreId === null
    ? null
    : stores.find((store) => store.id === requestedStoreId)?.id ?? stores[0]?.id ?? null;

  return {
    stores,
    activeStoreId,
    products: [],
    categories: [],
    suppliers: [],
    purchases: [],
    customers: [],
    orders: [],
    expenses: [],
    supplierLinks: [],
    rankingConfirmations: [],
    points: [],
    pointEntries: [],
    pointOperations: [],
    pointExhibitors: [],
  };
}

/** Subscribe to store metadata and live business updates for the active store. */
export function subscribeCloudState(
  user: AppUser,
  initialState: AppState,
  onChange: (state: AppState) => void,
  onError?: (error: Error) => void,
  onStoresChange?: (stores: Store[]) => void
): Unsubscribe {
  const { db } = getFirebase();
  const activeStoreId = initialState.activeStoreId;
  let currentState = initialState;
  const initialCollections = new Set<(typeof CLOUD_STATE_COLLECTIONS)[number]>();
  let ready = !activeStoreId;
  // The directory is needed by the store picker. Its updates do not reload
  // business collections, so an inactive store cannot cause a full reload.
  const storesQ =
    user.role === "super_admin"
      ? collection(db, "stores")
      : query(collection(db, "stores"), where("memberUids", "array-contains", user.uid));

  let tornDown = false;
  // loadCloudState has already confirmed an empty directory with the server;
  // don't mistake the listener's initial empty cache snapshot for an outage.
  let directoryServerConfirmedEmpty = initialState.stores.length === 0;

  const unsubscribers: Unsubscribe[] = [];
  try {
    unsubscribers.push(onSnapshot(
      storesQ,
      (snap) => {
        if (tornDown) return;
        if (!snap.metadata.fromCache) directoryServerConfirmedEmpty = snap.empty;
        if (emptySnapshotFromCacheIsFailure(snap)) {
          if (!directoryServerConfirmedEmpty) onError?.(new Error(STARTUP_LOAD_ERROR));
          return;
        }
        const stores = snap.docs.map((record) => ({ ...(record.data() as Store), id: record.id }));
        currentState = { ...currentState, stores };
        onStoresChange?.(stores);
      },
      onError
    ));

    if (activeStoreId) {
      for (const name of CLOUD_STATE_COLLECTIONS) {
        const entityQ = query(collection(db, name), where("storeId", "==", activeStoreId));
        let receivedInitialSnapshot = false;
        unsubscribers.push(onSnapshot(entityQ, { includeMetadataChanges: true }, (snap) => {
          if (tornDown) return;
          // An empty local cache is not evidence that this store has no business
          // records. Wait for the server snapshot before publishing readiness;
          // otherwise an offline store switch flashes a false empty workspace.
          if (emptySnapshotFromCacheIsFailure(snap)) return;
          // #806 (fin:F2): order money must never render an intermediate
          // value. A FIRST cached snapshot can carry an older doc write (e.g.
          // an unmaterialized inherited deposit) that shows a transient wrong
          // RECIBIDO until the server corrects it — so the first orders
          // publish waits for the server's confirmation. Later cached
          // snapshots (latency compensation for our own writes) still publish
          // immediately; other collections keep their offline-first paint.
          if (name === "orders" && !receivedInitialSnapshot && snap.metadata.fromCache) return;
          const records = snap.docs.map((record) => ({ ...(record.data() as { storeId: string }), id: record.id }));
          currentState = { ...currentState, [name]: records } as AppState;
          if (!receivedInitialSnapshot) {
            receivedInitialSnapshot = true;
            initialCollections.add(name);
          }
          if (!ready && initialCollections.size === CLOUD_STATE_COLLECTIONS.length) ready = true;
          if (ready) onChange(currentState);
        }, onError));
      }
    } else {
      onChange(currentState);
    }
  } catch (error) {
    tornDown = true;
    for (const unsubscribe of unsubscribers) unsubscribe();
    throw error;
  }

  return () => {
    tornDown = true;
    for (const fn of unsubscribers) fn();
  };
}

/**
 * Control-plane projection of a store: adminStores/{id} carries only the
 * allow-listed membership metadata used by rules. Business data stays in
 * stores/{id}; super_admins may access both planes when operating a store.
 */
/**
 * Deep-clone with all `undefined` values removed (recursively), including those
 * nested inside plain objects and arrays. Firestore rejects `undefined` at any
 * depth ("Unsupported field value"). Arrays keep their order; objects with all
 * values undefined become empty objects (kept, not dropped — Firestore accepts
 * {} and null fine; we strip only the offending undefined values, not the keys
 * that hold them, to avoid silently reshaping nested docs).
 */
export function stripUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripUndefined);
  if (value && typeof value === "object" && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      out[k] = stripUndefined(v);
    }
    return out;
  }
  return value;
}

export function projectAdminStore(store: { id: string } & Record<string, unknown>) {
  const out: Record<string, unknown> = { storeId: store.id };
  for (const key of ["name", "slug", "type", "ownerUid", "memberUids", "createdAt", "updatedAt", "ownerLedgerCounterpartyIds", "distributionHolders"] as const) {
    if (store[key] !== undefined) out[key] = store[key];
  }
  // Defaults only when the caller passed membership (a full store object):
  // updateStore persists PATCHES now, and a partial patch must never reset the
  // control doc's invites or counters (Firestore merge keeps the stored values).
  if (store.pendingInvites !== undefined) out.pendingInvites = store.pendingInvites;
  else if (store.memberUids !== undefined) out.pendingInvites = [];
  if (store.retainedPrivacyRequestCount !== undefined) out.retainedPrivacyRequestCount = store.retainedPrivacyRequestCount;
  else if (store.memberUids !== undefined) out.retainedPrivacyRequestCount = 0;
  return out;
}

/** Upsert a single entity doc. */
export async function saveEntity(
  _user: AppUser,
  name: CollectionName,
  entity: { id: string } & Record<string, unknown>
): Promise<void> {
  const { db } = getFirebase();
  const { id, ...data } = entity;
  // Firestore rejects `undefined` field values ("Unsupported field value") —
  // including those nested in objects/arrays, e.g. a purchase line carrying
  // `price: undefined` (inventory_tiered) or `prices: undefined` (on_demand)
  // from the F3 price-edit fields. Strip undefined RECURSIVELY so any depth is
  // safe. One guard for every entity/call site (products, purchases, etc.).
  const clean = stripUndefined(data) as Record<string, unknown>;
  // Explicitly clearing a customer's assigned tier must remove the old field
  // from a merge write; omitting undefined alone would leave it in Firestore.
  if (name === "customers" && Object.prototype.hasOwnProperty.call(data, "assignedPriceTierId") && data.assignedPriceTierId === undefined) {
    clean.assignedPriceTierId = deleteField();
  }
  if (name === "customers" && "partnerPercentMicros" in data && data.partnerPercentMicros === undefined) {
    clean.partnerPercentMicros = deleteField();
  }
  // Same rule for a removed manual Iconic grant (FER-05): clearing both dates
  // in the form must actually delete the field, not silently keep the old one.
  if (name === "customers" && Object.prototype.hasOwnProperty.call(data, "iconic") && data.iconic === undefined) {
    clean.iconic = deleteField();
  }
  // #184/#255: un-checking "simplified treatment" on an expense edit must
  // remove the flag from the merge write; stripping undefined alone would
  // keep the stored true and strand the supply stash as "Reconocido".
  if (name === "expenses" && Object.prototype.hasOwnProperty.call(data, "simplifiedOperation") && data.simplifiedOperation === undefined) {
    clean.simplifiedOperation = deleteField();
  }
  // #279 r2 (M1): declassifying a payment method ("Sin clasificar") must
  // REMOVE the stored field — stripping undefined alone kept the previous
  // method counting in the caja/adeudo figures forever.
  if ((name === "expenses" || name === "purchases")
    && Object.prototype.hasOwnProperty.call(data, "paymentMethod") && data.paymentMethod === undefined) {
    clean.paymentMethod = deleteField();
  }
  // #655 (qa-20261218-01 B1): "Quitar comprobante" must actually REMOVE the
  // stored receipt fields — stripping undefined alone kept the stale path in
  // the merged doc, so the receipt "reappeared" after its object was deleted
  // and «Eliminar gasto» aborted forever on the dangling ref. Same
  // deleteField() pattern as paymentMethod above.
  if (name === "expenses") {
    for (const field of ["receiptPath", "receiptName"] as const) {
      if (Object.prototype.hasOwnProperty.call(data, field) && data[field] === undefined) {
        clean[field] = deleteField();
      }
    }
  }
  // #355: a "se vende por color" transition must actually swap the shelf
  // canonically. Enabling colors discards the design-level stock (each color
  // owns its own); disabling discards the color array. Without deleteField,
  // merge:true would keep the stale side alive in Firestore forever: a
  // disabled design would STILL sell by color on every other device, and a
  // converted one would show a ghost design-level shelf.
  if (name === "products") {
    if (Object.prototype.hasOwnProperty.call(data, "quantityOnHand") && data.quantityOnHand === undefined) {
      clean.quantityOnHand = deleteField();
    }
    if (Object.prototype.hasOwnProperty.call(data, "variants") && data.variants === undefined) {
      clean.variants = deleteField();
    }
  }

  // G-P02: a store write MUST also write its adminStores control doc in the SAME
  // batched write — the rules resolve membership/ownership exclusively from
  // adminStores, so a stores doc without a sibling adminStores doc has no members.
  // This single chokepoint covers every store write (create, update, invite,
  // remove, transfer) since they all flow through saveEntity("stores", ...).
  if (name === "stores") {
    // #653 BLQ-1 (devolución Testing 13-dic): the holders map is written as a
    // PATCH, and Firestore merge does NOT delete absent nested keys — a
    // cleared holder would survive in stores AND adminStores (the doc the
    // distribution callable reads) and stay authorized in the server. The UI
    // sends the FULL desired map, so every stored key absent from the patch
    // becomes an explicit deleteField() tombstone in both projections.
    if (Object.prototype.hasOwnProperty.call(clean, "distributionHolders")
      && clean.distributionHolders && typeof clean.distributionHolders === "object") {
      const nextHolders = clean.distributionHolders as Record<string, unknown>;
      const storedDoc = await getDoc(doc(db, "stores", id));
      if (storedDoc.exists()) {
        const storedHolders = (storedDoc.data() as Record<string, unknown>).distributionHolders;
        if (storedHolders && typeof storedHolders === "object") {
          const merged = { ...(storedHolders as Record<string, unknown>), ...nextHolders };
          for (const key of Object.keys(merged)) {
            if (!(key in nextHolders)) merged[key] = deleteField();
          }
          clean.distributionHolders = merged;
        }
      }
    }
    const batch = writeBatch(db);
    batch.set(doc(db, "stores", id), clean, { merge: true });
    batch.set(doc(db, "adminStores", id), projectAdminStore({ ...clean, id }), { merge: true });
    await batch.commit();
    return;
  }

  // Orders are rewritten as canonical snapshots during migration/save. A full
  // replace removes legacy flat fields that merge writes would leave behind.
  await setDoc(doc(db, name, id), clean, name === "orders" ? { merge: false } : { merge: true });
}

/** #253: save ONLY the store's packaging profile. Members reach this through a
 * field-scoped rules exception (packaging + updatedAt and nothing else); the
 * adminStores batch is deliberately skipped — packaging is business content,
 * not membership/control data (G-P02 targets membership-carrying writes). */
export async function saveStorePackaging(
  store: Pick<Store, "id">,
  packaging: StorePackaging,
  updatedAt: string
): Promise<void> {
  const { db } = getFirebase();
  await setDoc(doc(db, "stores", store.id), { packaging: stripUndefined(packaging), updatedAt }, { merge: true });
}

/** #254: save the store's LEVEL rules — same member-reachable, field-scoped
 * path as packaging (#253): every settings field must stay unchanged (rules),
 * and the adminStores control batch is skipped. #280: transactional byTier
 * overlay — the Reglas editor only owns `byTier`, so a tab holding a stale
 * clone can no longer replace the whole `pricingRules` field and delete
 * category tables / product exceptions saved meanwhile elsewhere. */
export async function savePricingRules(
  store: Pick<Store, "id">,
  pricingRules: PricingRulesConfig,
  updatedAt: string
): Promise<void> {
  const { db } = getFirebase();
  const storeRef = doc(db, "stores", store.id);
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(storeRef);
    if (!snap.exists()) throw new Error("No se encontró la tienda.");
    const current = (snap.data().pricingRules ?? {}) as PricingRulesConfig;
    const byTier = pricingRules.byTier ?? {};
    tx.update(storeRef, { pricingRules: stripUndefined({ ...current, byTier }), updatedAt });
  });
}

/** Thrown by saveCategoryPricingRules when the category's saved table changed
 *  since the client loaded it (P0-2): the save is REFUSED, nothing is lost,
 *  and the UI must offer to reload and re-apply. */
export class CategoryRulesConflictError extends Error {
  constructor() {
    super("La tabla de esta categoría cambió en otra sesión. Recárgala y vuelve a aplicar tus cambios.");
    this.name = "CategoryRulesConflictError";
  }
}

/** #289: PRICE-SCOPED product writes. Applies ONLY each product's `prices`
 *  map (+updatedAt) in a per-product transaction — stock, cost, photos or any
 *  other field edited while Fer reviewed prices can never be clobbered by a
 *  stale full-object write. Category reviews also validate their product and
 *  saved-rule snapshots in the same transaction. */
export type ProductPriceRevision = Pick<
  Product,
  "storeId" | "categoryIds" | "cost" | "prices" | "quantityOnHand" | "status" | "updatedAt"
> & { variants?: ProductVariant[] };

export type ProductPriceApplyUpdate = {
  id: string;
  /** Sparse tier map: only prices explicitly reviewed by the operator. */
  prices: Record<string, number>;
  expected?: ProductPriceRevision & { categoryId: string; categoryRulesSignature: string };
};

export type ProductPriceApplyResult = {
  updatedIds: string[];
  failedIds: string[];
  unknownIds: string[];
  /** Fresh complete price maps read and committed by the successful transactions. */
  pricesById: Record<string, Record<string, number>>;
};

export async function applyProductPrices(
  store: Pick<Store, "id">,
  updates: ProductPriceApplyUpdate[],
  updatedAt: string,
  uid?: string,
  email?: string | null
): Promise<ProductPriceApplyResult> {
  const { db } = getFirebase();
  const updatedIds: string[] = [];
  const failedIds: string[] = [];
  const unknownIds: string[] = [];
  const pricesById: Record<string, Record<string, number>> = {};

  async function applyOne(update: ProductPriceApplyUpdate): Promise<void> {
    const desired = Object.fromEntries(
      Object.entries(update.prices ?? {}).filter(([, price]) => typeof price === "number" && Number.isFinite(price))
    );
    if (!Object.keys(desired).length) {
      failedIds.push(update.id);
      return;
    }

    const productRef = doc(db, "products", update.id);
    const storeRef = doc(db, "stores", store.id);
    try {
      const result = await runTransaction(db, async (tx) => {
        const productSnap = await tx.get(productRef);
        if (!productSnap.exists()) return null;

        const product = productSnap.data() as Record<string, unknown>;
        if (product.storeId !== store.id) return null;

        let categoryRules: Record<string, PricingRule> | undefined;
        let productRules: Record<string, PricingRule> | undefined;
        if (update.expected) {
          const expected = update.expected;
          const actualRevision: ProductPriceRevision = {
            storeId: product.storeId as string,
            categoryIds: product.categoryIds as string[] | undefined,
            cost: product.cost as number | undefined,
            prices: product.prices as Record<string, number> | undefined,
            quantityOnHand: product.quantityOnHand as number | undefined,
            status: product.status as Product["status"],
            updatedAt: product.updatedAt as string,
            variants: product.variants as ProductVariant[] | undefined,
          };
          const { categoryId, categoryRulesSignature, ...expectedRevision } = expected;
          if (rulesSignature(actualRevision) !== rulesSignature(expectedRevision)) return null;
          if (!Array.isArray(actualRevision.categoryIds) || !actualRevision.categoryIds.includes(categoryId)) return null;

          const storeSnap = await tx.get(storeRef);
          if (!storeSnap.exists()) return null;
          const pricingRules = (storeSnap.data().pricingRules ?? {}) as PricingRulesConfig;
          categoryRules = pricingRules.byCategory?.[categoryId];
          productRules = pricingRules.byProduct?.[update.id];
          if (rulesSignature(categoryRules ?? null) !== categoryRulesSignature) return null;
          // A product override has higher precedence than a category table.
          // A review that became exceptional after it opened must be reviewed again.
          if (Object.keys(desired).some((tierId) => !categoryRules?.[tierId] || productRules?.[tierId])) return null;
        }

        const previous = (product.prices ?? {}) as Record<string, number>;
        const next = { ...previous, ...desired };
        if (Object.entries(desired).every(([tierId, price]) => previous[tierId] === price)) {
          return next;
        }

        tx.update(productRef, { prices: stripUndefined(next), updatedAt });
        if (uid) {
          for (const [tierId, nextPrice] of Object.entries(desired)) {
            const previousPrice = previous[tierId];
            if (typeof previousPrice !== "number" || !Number.isFinite(previousPrice) || previousPrice === nextPrice) continue;
            const event = priceChangeEvent({
              intentId: `${tierId}:${previousPrice}:${nextPrice}:${updatedAt}`,
              storeId: store.id,
              productId: update.id,
              tierId,
              previous: previousPrice,
              next: nextPrice,
              uid,
              email,
              effectiveAt: updatedAt,
              origin: "rule_application",
            });
            tx.set(doc(db, "priceEvents", event.id), event as unknown as Record<string, unknown>);
          }
        }
        return next;
      });

      if (result === null) failedIds.push(update.id);
      else {
        updatedIds.push(update.id);
        pricesById[update.id] = result;
      }
    } catch (error) {
      const rawCode = (error as { code?: unknown })?.code;
      const code = typeof rawCode === "string" ? rawCode.replace(/^firestore\//, "") : "";
      if (["aborted", "already-exists", "failed-precondition", "invalid-argument", "not-found", "permission-denied", "unauthenticated"].includes(code)) {
        failedIds.push(update.id);
      } else {
        // Network/internal errors can arrive after commit acknowledgment was lost.
        // Do not claim failure or success until the caller reloads this product.
        unknownIds.push(update.id);
      }
    }
  }

  // Bound parallel transactions so reviews with hundreds of products remain
  // responsive without creating an unbounded Firestore request burst.
  for (let start = 0; start < updates.length; start += 10) {
    await Promise.all(updates.slice(start, start + 10).map(applyOne));
  }

  // Concurrent transaction completions are nondeterministic. Return results in
  // the operator's reviewed order so partial outcomes stay stable in the UI.
  const updated = new Set(updatedIds);
  const failed = new Set(failedIds);
  const unknown = new Set(unknownIds);
  return {
    updatedIds: updates.filter(({ id }) => updated.has(id)).map(({ id }) => id),
    failedIds: updates.filter(({ id }) => failed.has(id)).map(({ id }) => id),
    unknownIds: updates.filter(({ id }) => unknown.has(id)).map(({ id }) => id),
    pricesById,
  };
}

/**
 * #335 r2: manual product save with its price-change events in ONE atomic
 * writeBatch — the event never lands without the price, nor the reverse.
 */
export async function saveProductWithPriceEvents(
  user: AppUser,
  existing: Product | undefined,
  product: Product
): Promise<void> {
  const { db } = getFirebase();
  const { id, ...data } = product;
  const clean = stripUndefined(data) as Record<string, unknown>;
  // #355 (review C1): the product save path MUST keep saveEntity's canonical
  // shelf swap — enabling colors discards the design-level stock, disabling
  // discards the color array. Without deleteField, merge:true keeps the stale
  // side alive in Firestore (the design still sells by color on other devices).
  if (Object.prototype.hasOwnProperty.call(data, "quantityOnHand") && data.quantityOnHand === undefined) {
    clean.quantityOnHand = deleteField();
  }
  if (Object.prototype.hasOwnProperty.call(data, "variants") && data.variants === undefined) {
    clean.variants = deleteField();
  }
  const batch = writeBatch(db);
  batch.set(doc(db, "products", id), clean, { merge: true });
  for (const event of buildManualPriceEvents({
    storeId: product.storeId,
    productId: product.id,
    updatedAt: product.updatedAt,
    uid: user.uid,
    email: user.email,
    previous: existing?.prices ? { prices: existing.prices } : undefined,
    next: { prices: product.prices },
  })) {
    batch.set(doc(db, "priceEvents", event.id), event as unknown as Record<string, unknown>);
  }
  await batch.commit();
}

/** #459: every AUTHORIZED close snapshot of the store (prior-loss history). */
export async function loadClosesForStore(storeId: string): Promise<Array<CloseSnapshotDoc & { id: string }>> {
  const { db } = getFirebase();
  const snap = await getDocs(query(collection(db, "closes"), where("storeId", "==", storeId)));
  return snap.docs
    .map((d) => ({ ...(d.data() as CloseSnapshotDoc), id: d.id }))
    .sort((a, b) => (a.period < b.period ? -1 : a.period > b.period ? 1 : (a.version ?? 0) - (b.version ?? 0)));
}

/** #202: read the store-scoped, append-only correction trail for close review. */
export async function loadCloseAdjustmentsForStore(storeId: string): Promise<CloseAdjustmentDoc[]> {
  const { db } = getFirebase();
  const snap = await getDocs(query(collection(db, "closeAdjustments"), where("storeId", "==", storeId)));
  return snap.docs.map((entry) => ({ ...(entry.data() as CloseAdjustmentDoc), id: entry.id }));
}

/** #459: the period's authorized profit distributions (history + cap). */
/** #631 r2: ALL of the store's repartos (any period) — resolving a
 * prior-distribution transfer needs the period it pays out, not just the
 * current one. Read-only, store-scoped by rule. */
export async function loadStoreProfitDistributions(
  storeId: string
): Promise<Array<ProfitDistributionDoc & { id: string }>> {
  const { db } = getFirebase();
  return getDocs(query(collection(db, "profitDistributions"), where("storeId", "==", storeId)))
    .then((snap) => snap.docs.map((d) => ({ ...(d.data() as ProfitDistributionDoc), id: d.id })));
}

export async function loadProfitDistributions(
  storeId: string,
  period: string
): Promise<Array<ProfitDistributionDoc & { id: string }>> {
  const { db } = getFirebase();
  const snap = await getDocs(
    query(collection(db, "profitDistributions"), where("storeId", "==", storeId), where("period", "==", period))
  );
  return snap.docs
    .map((d) => ({ ...(d.data() as ProfitDistributionDoc), id: d.id }))
    .sort((a, b) => (a.authorizedAt < b.authorizedAt ? -1 : 1));
}

/** #632: money authorizations go through the trusted callable, which confirms
 * the owner, current official close, exact split, pending period cap and
 * idempotent attempt before creating the append-only record. Rules reject SDK
 * writes, including those made directly by the owner. */
export async function authorizeProfitDistribution(
  doc_: AuthorizeProfitDistributionInput
): Promise<{ id: string }> {
  const { storeId, period, closeId, intentId, authorizedAmountCents, split, compensations } = doc_;
  return authorizeProfitDistributionTrusted({ storeId, period, closeId, intentId, authorizedAmountCents, split, compensations });
}

/** #773: the commercial date cannot move into (or out of) a period with an
 * authorized close. Spanish + actionable by PO design: the barrier is the
 * close, never an arbitrary time window; corrections after a close go through
 * the versioned adjustment path (#202). */
export function commercialDatePeriodClosedError(period: string): Error {
  const error = new Error(
    `El periodo ${period} ya tiene un cierre autorizado: la fecha comercial no puede editarse ahí. Usa un ajuste posterior al cierre.`,
  );
  error.name = "CommercialDatePeriodClosed";
  return error;
}

/**
 * #773 (fin:F3): edit an order's COMMERCIAL date with its mandatory audit
 * entry. The technical createdAt, deliveries and payments are untouched, and
 * the monthly close never reads the commercial date (sales recognition keeps
 * the approved effective-date rule). Fail-closed: if either the old or the
 * new date's period has an authorized close, the edit refuses before any
 * write; inside the transaction the rules enforce the signed, consistent
 * ledger append (a concurrent edit that landed in between is rejected by the
 * from-mismatch, never silently overwritten). */
export async function editOrderCommercialDate(
  user: AppUser,
  orderId: string,
  to: string,
  reason: string,
): Promise<Order> {
  const { db } = getFirebase();
  const orderRef = doc(db, "orders", orderId);
  const at = new Date().toISOString();
  const mutationId = uid("commercial-date-");
  // B1 (devolución Testing): the open-period barrier is verified INSIDE the
  // transaction against the fresh snapshot — an authorized close landing
  // between the read and the commit aborts the edit, and a concurrent
  // commercial-date change is caught by the from-mismatch, never by stale
  // pre-tx periods.
  return runTransaction(db, async (tx) => {
    const fresh = await tx.get(orderRef);
    if (!fresh.exists()) throw new Error("El pedido no existe.");
    const order = migrateOrder({ ...fresh.data(), id: orderId });
    const periods = Array.from(new Set(
      [order.commercialDate?.slice(0, 7), to.slice(0, 7)].filter((p): p is string => !!p)
    ));
    for (const period of periods) {
      // B1: the barrier reads INSIDE the transaction (a close appearing
      // between read and commit aborts the transaction — the edit lands
      // nowhere). #917: ONE canonical closeRefs read; the legacy version
      // scan survives only as the transition fallback for pre-reference
      // periods (absence is never "open").
      if (await periodHasAuthorizedClose(tx, db, order.storeId, period)) {
        throw commercialDatePeriodClosedError(period);
      }
    }
    const edited = applyCommercialDateEdit(order, { to, reason, by: user.uid, at });
    // B4 (devolución Testing): bump the business revision so the canonical
    // doc wins reconcileOrderPayments — without this the screen keeps the
    // previous date/history until a reload and a retry looks like "equal".
    const withRevision: Order = {
      ...edited,
      revision: (order.revision ?? 0) + 1,
      lastMutationId: mutationId,
    };
    await tx.update(orderRef, {
      commercialDate: edited.commercialDate,
      commercialDateEdits: edited.commercialDateEdits,
      revision: withRevision.revision,
      lastMutationId: mutationId,
      updatedAt: at,
    });
    return withRevision;
  });
}

/** #458: read the latest AUTHORIZED close snapshot for a period (if any). */
export async function loadLatestClose(
  storeId: string,
  period: string,
  fromServer = false,
): Promise<(CloseSnapshotDoc & { id: string }) | null> {
  const { db } = getFirebase();
  const snap = await (fromServer ? getDocsFromServer : getDocs)(
    query(collection(db, "closes"), where("storeId", "==", storeId), where("period", "==", period))
  );
  if (fromServer && snap.metadata.hasPendingWrites) throw new CloseSourcesConflict();
  const docs = snap.docs.map((d) => ({ ...(d.data() as CloseSnapshotDoc), id: d.id }));
  if (docs.length === 0) return null;
  return docs.sort((a, b) => (b.version ?? 0) - (a.version ?? 0))[0];
}

function pointCloseSignature(ops: PointOperation[], period: string): string {
  const contributions = ops.flatMap((op) => {
    if (op.kind === "cobro" && op.date?.slice(0, 7) === period) {
      return [[op.id, op.kind, op.date, op.method, op.amountCents]];
    }
    if (op.kind !== "corte" || op.status === "anulado" || op.effectiveDate?.slice(0, 7) !== period) return [];
    const totals = op.totals;
    return [[op.id, op.kind, op.effectiveDate, totals?.grossSaleCents, totals?.commissionCents,
      totals?.soldCostCents, totals?.pendingCostUnits, totals?.writeOffCostCents, totals?.writeOffPendingUnits]];
  });
  contributions.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return JSON.stringify(contributions);
}

function pointCloseConflict(): Error {
  const error = new Error("Cambió un corte o cobro de este periodo. Revisa los importes antes de confirmar el cierre.");
  error.name = "PointCloseConflict";
  return error;
}


/** #599: the adapter's own refusal of a commission save — Spanish and
 * actionable. Anything else that escapes is a Firestore/network failure the
 * dialog explains with its generic text (their messages arrive in English). */
export class PointCommissionRefusal extends Error {}

/**
 * #599: edit the point's SUGGESTED commission. PROSPECTIVE ONLY — the write
 * touches this one `points` doc; no corte, cobro nor movement is rewritten
 * (each corte keeps the rate it was registered with). Optimistic on the
 * commission the operator saw when the dialog opened: if another session
 * changed it meanwhile, the save is refused instead of overwriting it.
 * Firestore rules allow a store member to update a point's configuration.
 * Resolves with the point as saved, so the caller applies it at once.
 */
export async function updatePointCommission(
  point: Pick<PointOfSale, "id" | "storeId" | "commissionRate" | "commissionRateDecimal">,
  commission: CommissionFraction
): Promise<PointOfSale> {
  const { db } = getFirebase();
  const ref = doc(db, "points", point.id);
  return runTransaction(db, async (tx) => {
    const current = await tx.get(ref);
    if (!current.exists() || current.get("storeId") !== point.storeId) {
      throw new PointCommissionRefusal("No se encontró este punto. Vuelve a abrirlo para revisar su comisión.");
    }
    // #599 (Moderado): the optimistic check compares the EXACT decimal through
    // the one helper (sameCommissionRate) — "0.580" stored is not a change for
    // a dialog that opened on "0.58"; another decimal that differs in cents is.
    if (!sameCommissionRate(
      storedCommissionRate({ commissionRate: current.get("commissionRate"), commissionRateDecimal: current.get("commissionRateDecimal") }),
      storedCommissionRate(point))) {
      throw new PointCommissionRefusal("La comisión del punto cambió. Vuelve a abrir la configuración para revisarla.");
    }
    const updatedAt = new Date().toISOString();
    tx.update(ref, {
      commissionRate: commission.rate,
      commissionRateDecimal: commission.decimal,
      updatedAt,
    });
    return { ...(current.data() as Omit<PointOfSale, "id">), id: point.id, commissionRate: commission.rate, commissionRateDecimal: commission.decimal, updatedAt };
  });
}

/** #670: edit the point's price level — PROSPECTIVE ONLY, the same contract
 * as the commission edit (#599). Only future surtido proposals read it; the
 * write touches this one `points` doc and nothing else (no entry, corte or
 * movement is rewritten, and each existing entry keeps its marked price).
 * Optimistic on the level the operator saw when the dialog opened. */
export class PointTierRefusal extends Error {}

export async function updatePointPriceTier(
  point: Pick<PointOfSale, "id" | "storeId" | "priceTierId">,
  priceTierId: string,
): Promise<PointOfSale> {
  const { db } = getFirebase();
  const ref = doc(db, "points", point.id);
  return runTransaction(db, async (tx) => {
    const current = await tx.get(ref);
    if (!current.exists() || current.get("storeId") !== point.storeId) {
      throw new PointTierRefusal("No se encontró este punto. Vuelve a abrirlo para revisar su nivel de precio.");
    }
    if (current.get("active") === false) {
      throw new PointTierRefusal("El punto está desactivado; su configuración se conserva como quedó.");
    }
    if ((current.get("priceTierId") ?? null) !== (point.priceTierId ?? null)) {
      throw new PointTierRefusal("El nivel de precio del punto cambió. Vuelve a abrir la configuración para revisarlo.");
    }
    const updatedAt = new Date().toISOString();
    tx.update(ref, { priceTierId, updatedAt });
    return { ...(current.data() as Omit<PointOfSale, "id">), id: point.id, priceTierId, updatedAt };
  });
}

/** The close needs complete server reads scoped to its own store. */
export async function loadCloseCore(storeId: string) {
  const { db } = getFirebase();
  async function read<T>(name: string): Promise<Array<T & { id: string }>> {
    const snapshot = await getDocsFromServer(query(collection(db, name), where("storeId", "==", storeId)));
    if (snapshot.metadata.hasPendingWrites) throw new CloseSourcesConflict();
    return snapshot.docs.map((entry) => ({ ...(entry.data() as T), id: entry.id }));
  }
  const [rawOrders, expenses, pointOperations, points, purchases] = await Promise.all([
    read<Order>("orders"), read<LooseExpense>("expenses"),
    read<PointOperation>("pointOperations"), read<PointOfSale>("points"),
    // #655: purchases feed ONLY the pending-payment-method surface of the
    // close; no price/cost is ever derived from them here.
    read<Purchase>("purchases"),
  ]);
  // Incomplete point evidence must not be silently omitted by the close.
  const dated = (value: string | undefined) => !!value && /^\d{4}-\d{2}-\d{2}/.test(value)
    && Number.isFinite(Date.parse(value));
  for (const op of pointOperations) {
    if (op.kind === "corte" && op.status !== "anulado"
      && (!dated(op.effectiveDate) || !op.totals || !Number.isSafeInteger(op.totals.grossSaleCents)
      || !Number.isSafeInteger(op.totals.commissionCents))) throw new CloseSourcesConflict();
    if (op.kind === "cobro" && (!dated(op.date) || !Number.isSafeInteger(op.amountCents))) {
      throw new CloseSourcesConflict();
    }
  }
  const orders = rawOrders.map((order) => migrateOrder(order));
  // Catalog prices are irrelevant here. Only a missing historical cost can
  // need a server read of that particular product's transition base.
  const productIds = new Set(orders.flatMap((order) => orderItems(order)
    .flatMap((item) => item.cost === undefined && item.productId ? [item.productId] : [])));
  const products = (await Promise.all([...productIds].map(async (id) => {
    const snapshot = await getDocFromServer(doc(db, "products", id));
    if (snapshot.metadata.hasPendingWrites) throw new CloseSourcesConflict();
    if (snapshot.exists() && snapshot.get("storeId") === storeId) return { ...snapshot.data(), id } as Product;
    return undefined;
  }))).filter((product) => product !== undefined);
  return { orders, expenses, products, pointOperations, points, purchases };
}

/** Read only the immutable financial adjustments for the reviewed month. */
export async function loadHistoricalFinancialAdjustments(storeId: string, periodKey: string) {
  const { db } = getFirebase();
  const snapshot = await getDocsFromServer(query(collection(db, "closeAdjustments"),
    where("storeId", "==", storeId), where("periodKey", "==", periodKey)));
  if (snapshot.metadata.hasPendingWrites) throw new CloseSourcesConflict();
  return snapshot.docs.flatMap((entry) => {
    const data = entry.data();
    if (data.kind !== "historical_delivery" && data.kind !== "stock_transfer") return [];
    if (data.storeId !== storeId || data.periodKey !== periodKey || data.id !== entry.id
      || typeof data.orderId !== "string" || typeof data.createdAt !== "string"
      || typeof data.createdBy !== "string" || typeof data.evidenceRef !== "string") {
      throw new CloseSourcesConflict();
    }
    return [data as HistoricalFinancialAdjustment];
  });
}

/** Read the sparse, append-only owner confirmations that resolve dates for
 * existing undated order receipts. Any malformed or broken revision chain
 * fails the financial source closed. */
export async function loadUndatedPaymentDateConfirmations(storeId: string): Promise<UndatedPaymentDateConfirmation[]> {
  const { db } = getFirebase();
  const snapshot = await getDocsFromServer(query(collection(db, "paymentDateConfirmations"), where("storeId", "==", storeId)));
  if (snapshot.metadata.hasPendingWrites) throw new CloseSourcesConflict();
  const groups = new Map<string, UndatedPaymentDateConfirmation[]>();
  for (const document of snapshot.docs) {
    const data = document.data() as Record<string, unknown>;
    const createdAt = data.createdAt instanceof Timestamp ? data.createdAt.toDate().toISOString() : data.createdAt;
    const row = { ...data, createdAt, id: document.id } as UndatedPaymentDateConfirmation;
    const key = `${row.orderId}__${row.paymentId}`;
    const rows = groups.get(key) ?? [];
    rows.push(row);
    groups.set(key, rows);
  }
  const isDateOnly = (value: unknown): value is string => {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const [year, month, day] = value.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  };
  const latest: UndatedPaymentDateConfirmation[] = [];
  for (const rows of groups.values()) {
    rows.sort((a, b) => a.revision - b.revision);
    for (const [index, row] of rows.entries()) {
      const expectedRevision = index + 1;
      const previousId = expectedRevision === 1 ? null
        : paymentDateConfirmationDocId(storeId, row.orderId, row.paymentId, expectedRevision - 1);
      if (row.id !== paymentDateConfirmationDocId(storeId, row.orderId, row.paymentId, expectedRevision)
        || row.storeId !== storeId || row.kind !== "payment_date_confirmation"
        || row.revision !== expectedRevision || row.supersedes !== previousId
        || typeof row.orderId !== "string" || !row.orderId || typeof row.paymentId !== "string" || !row.paymentId
        || !Number.isSafeInteger(row.amountCents) || row.amountCents <= 0
        || !["cash", "transfer", "unknown"].includes(row.method)
        || !isDateOnly(row.date) || typeof row.evidenceRef !== "string" || !row.evidenceRef.trim() || row.evidenceRef.length > 200
        || typeof row.createdBy !== "string" || !row.createdBy.trim()
        || typeof row.createdAt !== "string" || !Number.isFinite(Date.parse(row.createdAt))) {
        throw new CloseSourcesConflict();
      }
      if (index > 0) {
        const previous = rows[index - 1];
        if (previous.amountCents !== row.amountCents || previous.method !== row.method) throw new CloseSourcesConflict();
      }
    }
    latest.push(rows[rows.length - 1]);
  }
  return latest;
}

/** Append an owner-confirmed date without editing the original immutable receipt. */
export async function confirmUndatedPaymentDate(input: {
  storeId: string;
  orderId: string;
  paymentId: string;
  date: string;
  evidenceRef: string;
  expectedRevision: number;
}): Promise<void> {
  const { db, auth } = getFirebase();
  const actor = auth.currentUser?.uid;
  if (!actor) throw new Error("Inicia sesión para confirmar la fecha del cobro.");
  const dateParts = /^\d{4}-\d{2}-\d{2}$/.test(input.date) ? input.date.split("-").map(Number) : [];
  const calendarDate = dateParts.length === 3 ? new Date(Date.UTC(dateParts[0], dateParts[1] - 1, dateParts[2])) : undefined;
  const validDate = !!calendarDate && calendarDate.getUTCFullYear() === dateParts[0]
    && calendarDate.getUTCMonth() === dateParts[1] - 1 && calendarDate.getUTCDate() === dateParts[2];
  if (!validDate || !input.evidenceRef.trim() || input.evidenceRef.length > 200
    || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
    throw new Error("Revisa la fecha y la referencia de evidencia.");
  }
  const revision = input.expectedRevision + 1;
  const id = paymentDateConfirmationDocId(input.storeId, input.orderId, input.paymentId, revision);
  const confirmationRef = doc(db, "paymentDateConfirmations", id);
  const previousRef = input.expectedRevision > 0
    ? doc(db, "paymentDateConfirmations", paymentDateConfirmationDocId(input.storeId, input.orderId, input.paymentId, input.expectedRevision))
    : undefined;
  const paymentRef = doc(db, "orders", input.orderId, "payments", input.paymentId);
  await runTransaction(db, async (transaction) => {
    const orderSnapshot = await transaction.get(doc(db, "orders", input.orderId));
    const paymentSnapshot = await transaction.get(paymentRef);
    const previousSnapshot = previousRef ? await transaction.get(previousRef) : undefined;
    const existingSnapshot = await transaction.get(confirmationRef);
    if (!orderSnapshot.exists() || orderSnapshot.data().storeId !== input.storeId
      || !paymentSnapshot.exists() || existingSnapshot.exists()) {
      if (existingSnapshot.exists()) {
        const existing = existingSnapshot.data();
        if (existing.date === input.date && existing.evidenceRef === input.evidenceRef.trim() && existing.createdBy === actor) return;
      }
      throw new CloseSourcesConflict();
    }
    const payment = paymentSnapshot.data();
    const amountCents = signedAmountCents(payment.amount);
    if (payment.storeId !== input.storeId || payment.orderId !== input.orderId || payment.kind !== "payment"
      || payment.date || !Number.isSafeInteger(amountCents) || amountCents <= 0
      || (payment.amountCents !== undefined && payment.amountCents !== amountCents)
      || !["cash", "transfer", "unknown"].includes(payment.method)) {
      throw new CloseSourcesConflict();
    }
    let supersedes: string | null = null;
    if (previousRef) {
      if (!previousSnapshot?.exists() || previousSnapshot.data().revision !== input.expectedRevision
        || previousSnapshot.data().storeId !== input.storeId || previousSnapshot.data().orderId !== input.orderId
        || previousSnapshot.data().paymentId !== input.paymentId || previousSnapshot.data().amountCents !== amountCents
        || previousSnapshot.data().method !== payment.method) throw new CloseSourcesConflict();
      supersedes = previousRef.id;
    }
    const record = {
      id, storeId: input.storeId, kind: "payment_date_confirmation", orderId: input.orderId, paymentId: input.paymentId,
      amountCents, method: payment.method, date: input.date, evidenceRef: input.evidenceRef.trim(),
      revision, supersedes, createdAt: serverTimestamp(), createdBy: actor,
    };
    if (input.date > cdmxToday()) {
      throw new Error("La fecha del cobro no puede ser posterior a hoy en CDMX.");
    }
    transaction.set(confirmationRef, record as unknown as Record<string, unknown>);
  });
}

/** Financial policy and documentary evidence share one immutable, store-scoped revision. */
export async function loadSettlementCloseEvidence(storeId: string): Promise<SettlementCloseEvidence | undefined> {
  const { db } = getFirebase();
  const result = await getDocsFromServer(query(collection(db, "closeAdjustments"),
    where("storeId", "==", storeId), where("kind", "==", "settlement_basis")));
  if (result.metadata.hasPendingWrites) throw new CloseSourcesConflict();
  const sorted = result.docs.map((doc) => ({ ...doc.data(), id: doc.id } as DocumentData)).sort((a, b) => a.revision - b.revision);
  const record = (value: unknown) => !!value && typeof value === "object" && !Array.isArray(value);
  for (const [index, data] of sorted.entries()) {
    const evidence = data.evidence;
    const expectedId = `${storeId}__settlement_basis__v${index + 1}`;
    if (data.id !== expectedId || data.storeId !== storeId || data.revision !== index + 1
      || data.supersedes !== (index > 0 ? sorted[index - 1].id : null)
      || typeof data.createdAt !== "string" || !Number.isFinite(Date.parse(data.createdAt))
      || typeof data.createdBy !== "string" || !data.createdBy.trim()
      || !record(evidence) || !validPeriod(evidence.startsIn)
      || (index > 0 && evidence.startsIn !== sorted[index - 1].evidence.startsIn)
      || !record(evidence.orders) || !record(evidence.retainedCosts) || !record(evidence.expenses)
      || Object.values(evidence.orders).some((proof) => !record(proof))
      || Object.values(evidence.retainedCosts).some((proof) => !record(proof))
      || Object.values(evidence.expenses).some((proof) => !record(proof))
      || (evidence.pending !== undefined && (!Array.isArray(evidence.pending)
        || evidence.pending.some((exception: Record<string, unknown>) =>
          !record(exception) || !validPeriod(exception.period) || typeof exception.reference !== "string"
          || typeof exception.reason !== "string" || (exception.scope !== undefined
            && exception.scope !== "result" && exception.scope !== "collections"))))) {
      throw new CloseSourcesConflict();
    }
  }
  return sorted[sorted.length - 1]?.evidence as SettlementCloseEvidence | undefined;
}

/** #458: authorize the official close — IDEMPOTENT by deterministic doc id:
 * a retry (double click, reconnect) lands on the same doc and returns the
 * authorized snapshot without a second write. Firestore rules enforce
 * OWNER-ONLY creation (#202 closes contract); a rejected write propagates. */
export async function authorizeMonthlyClose(
  snapshot: ReturnType<typeof buildCloseSnapshot>,
  reviewedPointOperations: PointOperation[],
  isReviewCurrent: () => boolean,
): Promise<{ id: string; version: number }> {
  if (snapshot.coverageComplete !== true || !isReviewCurrent?.()) throw new CloseSourcesConflict();
  const { db } = getFirebase();
  // #458 r3 (UX review): a DIRECT get of a doc that may not exist makes the
  // rules dereference resource.data on null → permission-denied (the FIRST
  // close of every store was impossible). Existence is checked with the
  // store-scoped query, which the list rule covers cleanly.
  const sameIntent = await getDocs(
    query(collection(db, "closes"), where("storeId", "==", snapshot.storeId), where("id", "==", snapshot.id))
  );
  if (!sameIntent.empty) {
    const data = sameIntent.docs[0].data() as { id?: string; version?: number };
    return { id: sameIntent.docs[0].id, version: data.version ?? snapshot.version };
  }
  const revisionRef = doc(db, "adminStores", snapshot.storeId, "pointCloseRevisions", snapshot.period);
  const pointRevision = (await getDocFromServer(revisionRef)).data()?.revision ?? 0;
  const ops = await getDocsFromServer(query(collection(db, "pointOperations"), where("storeId", "==", snapshot.storeId)));
  const currentOps = ops.docs.map((record) => ({ ...record.data(), id: record.id }) as PointOperation);
  const reviewed = reviewedPointOperations.filter((op) => op.storeId === snapshot.storeId);
  if (pointCloseSignature(currentOps, snapshot.period) !== pointCloseSignature(reviewed, snapshot.period)) {
    throw pointCloseConflict();
  }
  try {
    // A transaction fails offline. A queued write could otherwise be sent
    // after the operator's review has already become invalid.
    await runTransaction(db, async (tx) => {
      if (!isReviewCurrent()) throw new CloseSourcesConflict();
      tx.set(doc(db, "closes", snapshot.id), { ...snapshot, pointRevision });
      // #917: the canonical per-store-per-period reference advances ATOMICALLY
      // with every authorized version — barriers read ONE doc instead of
      // scanning version ids, and the full versioned history stays untouched.
      tx.set(doc(db, "closeRefs", closeReferenceDocId(snapshot.storeId, { year: Number(snapshot.period.slice(0, 4)), month: Number(snapshot.period.slice(5, 7)) })), {
        id: closeReferenceDocId(snapshot.storeId, { year: Number(snapshot.period.slice(0, 4)), month: Number(snapshot.period.slice(5, 7)) }),
        storeId: snapshot.storeId,
        period: snapshot.period,
        latestVersion: snapshot.version,
        latestCloseId: snapshot.id,
        authorizedAt: snapshot.authorizedAt,
        authorizedBy: snapshot.authorizedByUid,
      });
    });
  } catch (error) {
    if ((error as { code?: string })?.code === "permission-denied") {
      const latestRevision = (await getDocFromServer(revisionRef)).data()?.revision ?? 0;
      if (latestRevision !== pointRevision) throw pointCloseConflict();
    }
    throw error;
  }
  return { id: snapshot.id, version: snapshot.version };
}

/** #335 r2: a rule CONFIG change — its own append-only trail, recorded right
 * after the transactional config save (it changes no product price by itself). */
/** #335 (M2): the "Decisiones" history reads the store's OWN events on demand —
 * one bounded query (composite index storeId+recordedAt, deployed with the
 * release), no listener. The rules' list guard keeps foreign stores out. */
// ── #279: financial position from activation ────────────────────────────────

/**
 * T0, idempotent: returns the store's activation marker, creating it on
 * first use (the cut is IMMUTABLE afterwards — the rules enforce it).
 */
export async function ensureStoreFinancials(storeId: string): Promise<StoreFinancials> {
  const { db } = getFirebase();
  const ref = doc(db, "storeFinancials", storeId);
  const snap = await getDoc(ref);
  if (snap.exists()) return { storeId, activatedAt: snap.data().activatedAt as string };
  // The cut is the OPERATOR's calendar day (es-MX), not a UTC instant: a
  // payment captured "today" must never fall before the activation. Same
  // YYYY-MM-DD shape the app's money dates use.
  const activatedAt = todayIso();
  await setDoc(ref, { storeId, activatedAt }, { merge: true });
  const fresh = await getDoc(ref);
  return { storeId, activatedAt: (fresh.data()?.activatedAt as string) ?? activatedAt };
}

/** Bounded, on-demand load (no listener): the store's card payments. */
export async function loadCardPayments(storeId: string): Promise<CardPayment[]> {
  const { db } = getFirebase();
  const snap = await getDocs(query(collection(db, "cardPayments"), where("storeId", "==", storeId)));
  return snap.docs
    .map((d) => ({ ...(d.data() as CardPayment), id: d.id }))
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

/** One REAL card payment — append-only money evidence. */
export async function saveCardPayment(payment: CardPayment): Promise<void> {
  const { db } = getFirebase();
  await setDoc(doc(db, "cardPayments", payment.id), payment);
}

// ── #652: owner/counterparty receivables and third-party advances ──────────

/** Bounded, on-demand load (no listener): the store's owner ledger events,
 * oldest economic date first (the receivable reads like its history). */
export async function loadOwnerLedgerEvents(storeId: string): Promise<OwnerLedgerEvent[]> {
  const { db } = getFirebase();
  const snap = await getDocs(query(collection(db, "ownerLedgerEvents"), where("storeId", "==", storeId)));
  return snap.docs
    .map((d) => ({ ...(d.data() as OwnerLedgerEvent), id: d.id }))
    .sort((a, b) => (a.economicDate < b.economicDate ? -1 : a.economicDate > b.economicDate ? 1 : a.id < b.id ? -1 : 1));
}

/** One confirmed owner/counterparty event — append-only money evidence. The
 * client-side id is the idempotency key: a retry with the SAME id and content
 * is a no-op overwrite (the doc never existed differently — rules reject
 * update/delete, so a replay can only recreate the identical doc); a
 * different content under the same id must fail closed, which the rules
 * cannot express — the UI derives from the same pure model, so a collision
 * surfaces in ownerReceivables() as a rejectedEventId. */
export async function saveOwnerLedgerEvent(event: OwnerLedgerEvent): Promise<void> {
  const { db } = getFirebase();
  await setDoc(doc(db, "ownerLedgerEvents", event.id), event as unknown as Record<string, unknown>);
}

export async function loadPriceEvents(
  storeId: string,
  limitCount = 50
): Promise<Array<PriceChangeEvent | RuleChangeEvent>> {
  const { db } = getFirebase();
  const snap = await getDocs(
    query(
      collection(db, "priceEvents"),
      where("storeId", "==", storeId),
      orderBy("recordedAt", "desc"),
      limit(limitCount)
    )
  );
  return snap.docs.map((d) => ({ ...(d.data() as PriceChangeEvent | RuleChangeEvent), id: d.id }));
}

export async function recordRuleChangeEvent(event: RuleChangeEvent): Promise<void> {
  const { db } = getFirebase();
  await setDoc(doc(db, "priceEvents", event.id), event as unknown as Record<string, unknown>);
}

/** #280: save ONE category's band table transactionally. The whole
 * `pricingRules` field is replaced (merge:true at the doc level would keep a
 * deleted category alive), so the new value is built from the FRESH doc inside
 * the transaction: `byTier`, `byProduct` and every OTHER category survive by
 * construction, concurrent edits to them can no longer be clobbered by a
 * stale client config, and a `null` rules value really deletes the category.
 * P0-2: `expectedSignature` (rulesSignature of the table the client loaded)
 * is compared against the fresh doc INSIDE the transaction — a same-category
 * concurrent edit no longer silently loses to last-write-wins; the save is
 * rejected with CategoryRulesConflictError instead. Same member-reachable,
 * field-scoped write as savePricingRules. */
export async function saveCategoryPricingRules(
  store: Pick<Store, "id">,
  categoryId: string,
  rules: Record<string, PricingRule> | null,
  updatedAt: string,
  expectedSignature: string
): Promise<void> {
  const { db } = getFirebase();
  const storeRef = doc(db, "stores", store.id);
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(storeRef);
    if (!snap.exists()) throw new Error("No se encontró la tienda.");
    const current = (snap.data().pricingRules ?? {}) as PricingRulesConfig;
    // Normalize: byTier is required by the type but legacy docs written before
    // this normalization can lack it — never persist a config without it.
    current.byTier = current.byTier ?? {};
    const savedNow = current.byCategory?.[categoryId] ?? null;
    if (rulesSignature(savedNow) !== expectedSignature) throw new CategoryRulesConflictError();
    const byCategory = { ...(current.byCategory ?? {}) };
    if (rules === null) delete byCategory[categoryId];
    else byCategory[categoryId] = rules;
    tx.update(storeRef, { pricingRules: stripUndefined({ ...current, byCategory }), updatedAt });
  });
}

/**
 * Single-value storefront text slots whose CLEARED state ("") must delete the
 * remote field. A write with the key omitted (undefined) would silently
 * resurrect the old value after reload (#332): the inline editor keeps "" in
 * the draft precisely so this boundary can turn it into an explicit delete.
 */
const STOREFRONT_TEXT_DELETE_SLOTS = ["shipping", "hours", "notice", "instagram"] as const;

/**
 * Storefront map ready for Firestore: undefined stripped (setDoc rejects it)
 * and cleared text slots deleted. `merge` maps them to deleteField() (the
 * batch writes with merge:true); `replace` just drops the key — a full-replace
 * set() rejects deleteField() and absence IS the deletion. Both end with the
 * field absent remotely (#332).
 */
function storefrontForWrite(storefront: Storefront, mode: "merge" | "replace"): Record<string, unknown> {
  const clean = stripUndefined(storefront) as Record<string, unknown>;
  for (const slot of STOREFRONT_TEXT_DELETE_SLOTS) {
    if (clean[slot] === "") {
      if (mode === "merge") clean[slot] = deleteField();
      else delete clean[slot];
    }
  }
  return clean;
}

/** Save editable storefront text to its private, control, and public projections atomically. */
export async function saveStorefrontBatch(store: Pick<Store, "id" | "slug">, storefront: Storefront, updatedAt: string): Promise<void> {
  const { db } = getFirebase();
  const batch = writeBatch(db);
  const clean = storefrontForWrite(storefront, "merge");
  batch.set(doc(db, "stores", store.id), { storefront: clean, updatedAt }, { merge: true });
  batch.set(doc(db, "adminStores", store.id), { storeId: store.id }, { merge: true });
  batch.set(doc(db, "publicStores", store.slug), { storeId: store.id, storefront: clean }, { merge: true });
  await batch.commit();
}

/** Delete a single entity doc. */
export async function deleteEntity(
  _user: AppUser,
  name: CollectionName,
  id: string
): Promise<void> {
  const { db } = getFirebase();
  await deleteDoc(doc(db, name, id));
}

/**
 * #375 (PO decision, 18-nov): retention with expulsion. Deleting a store
 * expels every member (memberUids emptied) and seals the control doc with
 * retainedAt. The doc SURVIVES as the retention seal — money evidence (paid
 * orders, payments, priceEvents) stays readable only by platform, because
 * isMember no longer matches anyone. The seal is one-way: rules only accept
 * the empty-membership update together with retainedAt.
 */
export async function retainStoreEvidence(_user: AppUser, storeId: string): Promise<void> {
  const { db } = getFirebase();
  await updateDoc(doc(db, "adminStores", storeId), {
    memberUids: [],
    // H3: a pending invite must never join a deleted store.
    pendingInvites: [],
    retainedAt: new Date().toISOString(),
  });
}

/** The order changed on another device after this editor loaded it. #552:
 * carries the CANONICAL current order (read inside the same transaction) so
 * the editor can offer "consult the current version" without extra reads —
 * absent when the doc belongs to another store (its data must not leak). */
export class StaleOrderError extends Error {
  constructor(public readonly current?: Order) {
    super("El pedido cambió en otro dispositivo. Vuelve a entrar para ver la versión reciente.");
    this.name = "StaleOrderError";
  }
}

/** #552: a «Nuevo pedido» save that finds the order ALREADY stored — this
 * draft's own earlier save committed, then the session lost the response or
 * the operator kept editing. NOT a cross-device conflict: the transaction
 * answers with the saved order so the editor can describe the verified
 * state and reconcile the pending capture onto it. */
export class OrderAlreadySavedError extends Error {
  constructor(public readonly current: Order) {
    super("Este pedido ya está guardado.");
    this.name = "OrderAlreadySavedError";
  }
}

export type StockAdjustment = { productId: string; quantityOnHand: number };

/**
 * Pure: apply RELATIVE deltas to the canonical quantities read inside the
 * transaction. Products missing from `canonical` (deleted concurrently, or
 * without a quantity) are skipped and reported — same tolerance the local
 * reducer has for products deleted while an order still references them.
 */
export function applyRelativeDeltas(
  canonical: Map<string, number | undefined>,
  deltas: Map<string, number>
): { updates: StockAdjustment[]; skipped: string[] } {
  const updates: StockAdjustment[] = [];
  const skipped: string[] = [];
  for (const [productId, delta] of deltas) {
    const current = canonical.get(productId);
    if (typeof current !== "number") {
      skipped.push(productId);
      continue;
    }
    updates.push({ productId, quantityOnHand: current + delta });
  }
  return { updates, skipped };
}

/**
 * #165/#168 → PO 2026-11-03 (R9): delivering with an uncovered balance is
 * ALLOWED when the operator explicitly confirms it (retroactive capture /
 * cash-on-delivery). Without the confirmation the mutation path rejects the
 * transition (the UI hiding buttons is not the guarantee); WITH it, the save
 * stamps the recorded authorization on the order doc. The message points at
 * the cobros sheet first — the saldo is doc truth, so re-registering an abono
 * that already landed would duplicate money.
 */
export class DeliveryWithBalanceError extends Error {
  constructor(public readonly balanceCents: number) {
    super("No se puede confirmar la entrega: este pedido tiene saldo pendiente. Revisa los cobros del pedido y registra solo el abono que falte.");
    this.name = "DeliveryWithBalanceError";
  }
}

/** #886 (qa-20261217-01 M5): the operator's delivery confirmation was
 * rejected against the FRESH doc — stale session evidence, lines edited on
 * another device, or pieces that never left the shelf. Fail-closed (nothing
 * written); the message is the operator-facing Spanish reason and the
 * editor surfaces it verbatim (the dialog is already closed by then). */
export class CancelDeliveryConfirmationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CancelDeliveryConfirmationError";
  }
}

/** Preserve the parent of immutable payment evidence and retained reservations. */
export class OrderEvidenceDeletionError extends Error {
  constructor() {
    super("Este pedido conserva cobros o piezas apartadas y no se puede eliminar. Conserva el pedido para revisar su historial.");
    this.name = "OrderEvidenceDeletionError";
  }
}

/** An edit would expand a money-backed installment reservation past canonical stock. */
export class InsufficientStockError extends Error {
  constructor(public readonly shortages: {
    productId: string;
    variantId?: string;
    variantSizeId?: string;
    missing: number;
  }[]) {
    super("No hay existencias suficientes para apartar las piezas de este pedido. Surte inventario y vuelve a intentar.");
    this.name = "InsufficientStockError";
  }
}

/**
 * Save an order using canonical stock and an idempotent operation identifier.
 *
 * #165/#168 money guarantees evaluate the ORDER DOC read inside this
 * transaction — never the caller's session: `paymentsReceivedCents` (the
 * transactional accumulator maintained by registerOrderPaymentTx) plus the
 * still-unmaterialized legacy deposit are the truth of received money, so a
 * fresh session with no payment records loaded can no longer undercount them.
 */
/** #366: an edit must never break the coverage of money that already moved
 * as saldo a favor. Returns the actionable reason to BLOCK the change, or
 * null when the edit is safe (or the order never touched credit). Deliberate
 * scope: explicit blocking + explanation — never auto-restitution. */
export function creditEditCoverageError(docData: Record<string, unknown> | undefined, next: Order): string | null {
  const consumed = creditFieldCents(docData ?? {}, "creditConsumedCents");
  const applied = creditFieldCents(docData ?? {}, "creditAppliedCents");
  if (consumed <= 0 && applied <= 0) return null; // pre-ledger document: nothing to protect
  // #366 H2 (review): the REAL received money includes the legacy
  // un-materialized deposit (#168 F2) — accumulator-only misses pre-payments
  // model docs and blocks legitimate edits with a misleading reason.
  const received = docReceivedCents((docData ?? {}) as Partial<Order> & Record<string, unknown>);
  const total = orderDebtCents(next);
  if (consumed > 0 && consumed > Math.max(0, received - total)) {
    return `Este pedido sostiene ${formatMoneyExact(consumed / 100)} de saldo a favor ya usados en otros pedidos y el cambio dejaría ese dinero sin respaldo. Restituye ese saldo (o quita su uso) antes de guardar este cambio.`;
  }
  if (applied > 0 && received + applied > total) {
    return `Este pedido tiene ${formatMoneyExact(applied / 100)} de saldo a favor aplicado; bajando el total quedaría ${formatMoneyExact((received + applied - total) / 100)} sin destino (no vuelve solo al pedido origen). Restituye el saldo que ya no necesita antes de guardar.`;
  }
  return null;
}

export class CreditCoverageError extends Error {}
export class CreditCustomerChangeError extends Error {}

/**
 * #917 (PO, 21-dic): does this store+period carry an AUTHORIZED close? The
 * canonical `closeRefs/{storeId}__{period}` reference — advanced atomically
 * by every authorization — answers with ONE read. Its ABSENCE is never
 * evidence of an open period: the bounded legacy version scan runs as the
 * transition fallback for periods closed before the reference existed
 * (removable once references are backfilled under their own authorization).
 * Centralizes every period-sealed barrier (#773, #914, #915 inc.1).
 */
async function periodHasAuthorizedClose(
  tx: { get: (ref: ReturnType<typeof doc>) => Promise<{ exists: () => boolean }> },
  db: ReturnType<typeof getFirebase>["db"],
  storeId: string,
  period: string,
): Promise<boolean> {
  const [year, month] = period.split("-").map(Number);
  const reference = await tx.get(doc(db, "closeRefs", closeReferenceDocId(storeId, { year, month })));
  if (reference.exists()) return true;
  const ids = Array.from({ length: 12 }, (_, i) => closeDocId(storeId, { year, month }, 12 - i));
  for (const id of ids) {
    if ((await tx.get(doc(db, "closes", id))).exists()) return true;
  }
  return false;
}

/**
 * #914: a price correction on an order with delivery/payment evidence was
 * attempted without its signed motive, or the delivery's month already has
 * an authorized close (sealed period — its valuation cannot be rewritten).
 * The editor surfaces the message verbatim; the capture stays as a draft.
 */
export class PriceCorrectionError extends Error {}

/**
 * #563: a converted order is HISTORY — its merchandise, sale and cobro live
 * in the point of sale's cut. Every commercial/evidence transaction rejects
 * it with the same explanation (where it is administered), BEFORE writing
 * anything. The rules repeat the lock for direct client writes to
 * `convertedToPointId`; only the conversion callable (Admin SDK) may set it.
 */
export const CONVERTED_ORDER_MESSAGE =
  "Este pedido se convirtió en surtido de un punto de venta; su mercancía se administra en Puntos de venta.";
export class ConvertedOrderError extends Error {}

export function assertOrderNotConverted(data: Record<string, unknown>): void {
  if (typeof data.convertedToPointId === "string" && data.convertedToPointId) {
    throw new ConvertedOrderError(CONVERTED_ORDER_MESSAGE);
  }
}

/**
 * #461: a color-level delta on a color that NOW sells by size. That color has
 * no sellable color-level shelf, so a reservation sold without talla has no
 * obvious home:
 * - Taking pieces without a talla fails closed (the person chooses the talla).
 * - Lines re-assigned to a talla in this same change send their pieces to
 *   THAT combination (routed into `combinationDeltas`).
 * - The rest returns «sin talla» to the color's own field — the ficha shows
 *   those pieces and asks to distribute them; nothing is ever dropped.
 * Returns the delta that still belongs to the color's own field.
 */
function routeColorLevelDelta(params: {
  previous: Order | undefined;
  next: Order;
  vDelta: VariantStockDelta;
  combinationDeltas: Map<string, CombinationStockDelta>;
  productName: string;
}): number {
  const { previous, next, vDelta, combinationDeltas, productName } = params;
  const moves = colorLevelLineMoves(previous, next, vDelta.productId, vDelta.variantId);
  if (moves.some((move) => move.remapBlocked)) {
    throw new Error("Este pedido tiene una entrega registrada sin talla. Para asignar la talla, ajusta la existencia de esa talla desde la ficha del producto; el pedido conserva su registro de entrega.");
  }
  let toCombinations = 0;
  for (const move of moves) {
    if (!move.nextSizeId) continue;
    toCombinations += move.previousHeld;
    const key = `${move.productId}:${move.variantId}:${move.nextSizeId}`;
    const existing = combinationDeltas.get(key);
    combinationDeltas.set(key, {
      productId: move.productId,
      variantId: move.variantId,
      sizeId: move.nextSizeId,
      delta: (existing?.delta ?? 0) + move.previousHeld,
    });
  }
  const residual = vDelta.delta - toCombinations;
  if (residual < 0) {
    throw new Error(`${productName} se vende por talla: elige la talla en el artículo del pedido.`);
  }
  return residual;
}

export async function saveOrderWithStockTx(
  user: AppUser,
  order: Order,
  expectedRevision: number | null,
  mutationId: string,
  options?: {
    confirmDeliveredWithBalance?: boolean;
    depositCorrectionNote?: string;
    /** #914: the operator's mandatory motive when a line price changes on an
     * order with delivery/payment evidence — lands as the signed reason of
     * each appended priceCorrections entry. */
    priceCorrectionNote?: string;
    /** #915: the operator's mandatory motive when a DELIVERED line's cost
     * changes — lands as the signed reason of each appended costCorrections
     * entry. Only touches the profit estimate; money (prices, cobros, saldos,
     * pagos) and the delivery cost seals stay untouched. */
    costCorrectionNote?: string;
    /** #915: the operator's mandatory motive when the pending remainder of a
     * PARTIALLY delivered line is removed — lands as the signed reason of each
     * appended lineClosures entry. The delivered pieces keep their evidence;
     * the freed reservation and the lower total/saldo ride the ordinary save. */
    lineClosureNote?: string;
    /** #886: the operator's delivery confirmation at cancellation — the
     * transaction resolves it against the FRESH doc (never the session copy)
     * and appends the delta event + confirmation record atomically with the
     * status change. */
    cancelDeliveryConfirmation?: CancelDeliveryIntent;
  }
): Promise<{ order: Order; stock: StockAdjustment[]; variantStock?: Array<{ productId: string; variants: ProductVariant[] }> }> {
  if (invalidOrderQuantityIndexes(order).length > 0) {
    throw new Error("Cada línea necesita una cantidad entera positiva.");
  }
  const { db } = getFirebase();
  const orderRef = doc(db, "orders", order.id);
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(orderRef);
    const previous = snap.exists() ? migrateOrder({ ...snap.data(), id: order.id }) : undefined;
    if (previous && previous.storeId !== order.storeId) throw new StaleOrderError();
    if (previous?.lastMutationId === mutationId) return { order: previous, stock: [] };
    if (previous ? expectedRevision == null || (previous.revision ?? 0) !== expectedRevision : expectedRevision != null) {
      // #552: a create that finds the doc already stored is this draft's own
      // earlier save, not a cross-device conflict — answer with the saved
      // order so the editor can reconcile the pending capture.
      if (previous && expectedRevision == null) throw new OrderAlreadySavedError(previous);
      throw new StaleOrderError(previous);
    }
    // #368: the line an incident sits on is EVIDENCE of the agreed solution
    // (piece, quantity, historical price sustain the sale adjustment — and
    // through it, the clienta's real credit position). An editor edit that
    // removes or reshapes it re-derives a smaller effective total and invents
    // saldo a favor; fail closed BEFORE any money/stock math runs. Edits
    // unrelated to the evidence (notes, other lines) pass untouched.
    // #563: a converted order is history — the ordinary save is one of the
    // paths that must reject it (the editor shows a read-only notice). It runs
    // FIRST so the operator always gets the «where it is managed» explanation,
    // not a line-level evidence error for a document that no longer edits.
    if (previous) assertOrderNotConverted(snap.data() as Record<string, unknown>);
    const partnerError = partnerEditError(previous, order);
    if (partnerError) throw new PriceCorrectionError(partnerError);
    validateThirdPartyCollections(previous, order);
    const evidenceError = incidentEvidenceError(previous, orderItems(order));
    if (evidenceError) throw new IncidentEvidenceError(evidenceError);
    // #584: delivered pieces are evidence of what the clienta received — an
    // edit that removes their line, swaps the piece, or drops below the
    // delivered count strands the append-only delivery ledger (orphan
    // evidence `pendingDeliveries` then ignores). Fail closed BEFORE any
    // money/stock math runs, same discipline as the incident guard above.
    const deliveryStrandError = previous ? deliveryEvidenceError(previous, orderItems(order)) : null;
    if (deliveryStrandError) throw new DeliveryEvidenceError(deliveryStrandError);
    // #168: the money fields belong to the payment path — an order save carries
    // them through VERBATIM from the doc read here, so a full-document write
    // can never wipe a concurrent abono's accumulator (Firestore retries this
    // transaction whenever the doc changed after this read).
    const docData = snap.data() as Record<string, unknown> | undefined;
    // #366: an edit that would strand or under-cover money already moved as
    // saldo a favor is blocked with the explanation BEFORE any money/stock
    // math runs (same fail-closed discipline as the incident evidence above).
    const coverageError = previous ? creditEditCoverageError(docData, order) : null;
    if (coverageError) throw new CreditCoverageError(coverageError);
    // #367: changing the clienta of an order that MOVED credit transfers that
    // money between people (Ana would see María's saldo; María's views lose
    // it). Block until the credit is settled — restituted or fully consumed.
    if (previous && previous.customerId !== order.customerId) {
      // Only the accumulators carry LIVE credit. The ledger is append-only
      // evidence — releaseCredit adds positive release entries and never
      // zeroes the originals — so judging raw entries would block a settled
      // credit forever. Same criterion as the delete guard (#363) and the
      // credit read models (net by accumulators, never raw entries).
      const movedCredit = creditFieldCents(docData ?? {}, "creditAppliedCents") > 0
        || creditFieldCents(docData ?? {}, "creditConsumedCents") > 0;
      if (movedCredit) {
        throw new CreditCustomerChangeError(
          "Este pedido tiene saldo a favor aplicado o generado; cambiar la clienta movería ese dinero a otra persona. Restituye el saldo (o termina su uso) antes de cambiar la clienta."
        );
      }
    }
    // #218: full saves cannot invent legacy money after payment evidence.
    // Use the RAW deposit: migration can inflate it for legacy paid orders.
    const rawDeposit = typeof docData?.deposit === "number" && Number.isFinite(docData.deposit) ? docData.deposit : 0;
    const depositPinned = docData?.inheritedDepositMaterialized === true ? rawDeposit
      : typeof docData?.paymentsReceivedCents === "number" ? Math.min(order.deposit ?? 0, rawDeposit)
      : (order.deposit ?? 0);
    // #271 (PO 2026-11-09): silently LOWERING the deposit on an order that
    // already has payment evidence erased real money from the view (legacy
    // anticipo + adjustment-created accumulator → edit down → $400 gone with
    // no trace). The silent path is gone: a lowering below the doc's raw
    // value requires the operator's motive and lands as a SIGNED correction
    // entry (who / from → to / why / when) — the #218 sanctioned repair now
    // leaves its justification too. The auto-pin above (form above raw →
    // clamps back to the doc's own value) is NOT a lowering: it writes raw.
    const correctionsCarried = Array.isArray(docData?.depositCorrections)
      ? (docData.depositCorrections as Order["depositCorrections"])
      : undefined;
    const depositLoweringWithEvidence =
      typeof docData?.paymentsReceivedCents === "number" &&
      docData?.inheritedDepositMaterialized !== true &&
      (order.deposit ?? 0) < rawDeposit;
    let depositCorrections = correctionsCarried;
    if (depositLoweringWithEvidence) {
      const note = options?.depositCorrectionNote?.trim();
      if (!note) {
        throw new Error(
          "Bajar el anticipo con cobros registrados requiere el motivo de la corrección: queda como registro firmado de quién, cuánto y por qué."
        );
      }
      depositCorrections = [
        ...(correctionsCarried ?? []),
        { from: rawDeposit, to: depositPinned, note, by: user.uid, at: new Date().toISOString() },
      ];
    }
    // #914: correcting a line price on an order that already carries delivery
    // or payment evidence is a REAL money correction. It lands only with the
    // operator's motive and as one SIGNED `priceCorrections` entry per
    // repriced line (the #271 depositCorrections discipline); the entries'
    // from/to are derived from THIS fresh doc, so the trail can never
    // disagree with the write it describes. Delivered lines are guarded by
    // the sealed-period barrier first: the close values delivery events with
    // the line's CURRENT price, so repricing a delivered line whose month has
    // an authorized close would rewrite a sealed period — fail closed before
    // any money/stock math runs. Quantities, costs, deliveries, payment
    // records and the received-money truth stay untouched.
    const carriedPriceCorrections = Array.isArray(docData?.priceCorrections)
      ? (docData.priceCorrections as Order["priceCorrections"])
      : undefined;
    const carriedCostCorrections = Array.isArray(docData?.costCorrections)
      ? (docData.costCorrections as Order["costCorrections"])
      : undefined;
    const orderHasMoneyEvidence = (previous?.deliveries?.length ?? 0) > 0
      || typeof docData?.paymentsReceivedCents === "number"
      || docData?.inheritedDepositMaterialized === true;
    const orderHasDeliveryEvidence = (previous?.deliveries?.length ?? 0) > 0;
    const repricedLines = orderHasMoneyEvidence && previous
      ? changedPriceLines(previous, order)
      : [];
    const closeValuationChanges = orderHasMoneyEvidence && previous
      ? deliveredPriceChanges(previous, orderItems(order))
      : [];
    let priceCorrections = carriedPriceCorrections;
    if (repricedLines.length > 0) {
      const note = options?.priceCorrectionNote?.trim();
      if (!note) {
        throw new PriceCorrectionError(
          "Corregir el precio de un pedido entregado o con cobros requiere el motivo de la corrección: queda como registro firmado de quién, de cuánto a cuánto y por qué."
        );
      }
      for (const change of closeValuationChanges) {
        for (const period of change.periods) {
          // #917: canonical one-read barrier (legacy scan only as fallback).
          if (await periodHasAuthorizedClose(tx, db, order.storeId, period)) {
            throw new PriceCorrectionError(
              `«${change.before.productName}» se entregó en ${period} y ese mes ya tiene un cierre autorizado: su precio queda sellado. La corrección se registra por la vía del ajuste de cierre, no editando el pedido.`
            );
          }
        }
      }
      const at = new Date().toISOString();
      priceCorrections = [
        ...(carriedPriceCorrections ?? []),
        ...repricedLines.map(({ before, after }) => ({
          id: uid("price-correction-"),
          ...(after.lineId ? { lineId: after.lineId } : {}),
          productName: before.productName,
          ...(before.variantColor ? { variantColor: before.variantColor } : {}),
          ...(before.variantSize ? { variantSize: before.variantSize } : {}),
          quantity: after.quantity,
          fromUnitPrice: before.unitPrice,
          toUnitPrice: after.unitPrice,
          // Pure price effect on the line's surviving quantity — a simultaneous
          // quantity change is its own (guarded) fact, never mixed in here.
          deltaCents: orderAmountCents(after.unitPrice, after.quantity) - orderAmountCents(before.unitPrice, after.quantity),
          reason: note,
          by: user.uid,
          at,
        })),
      ];
    }
    // #915: correcting a DELIVERED line's acquisition cost is a real profit
    // correction. It lands only with the operator's motive and as one SIGNED
    // `costCorrections` entry per recosted line (the #914 priceCorrections
    // discipline); from/to are derived from THIS fresh doc, so the trail can
    // never disagree with the write it describes. Lines delivered in a month
    // with an authorized close are sealed — legacy (unsealed) delivery events
    // value the close with the line's CURRENT cost, so recosting them would
    // rewrite a sealed period — fail closed before any money/stock math runs.
    // The delivery events' own #918 cost seals, prices, cobros, saldos and
    // payment records stay untouched: the correction only re-points the
    // profit estimate.
    const recostedLines = orderHasDeliveryEvidence && previous
      ? changedCostLines(previous, order)
      : [];
    let costCorrections = carriedCostCorrections;
    if (recostedLines.length > 0) {
      const note = options?.costCorrectionNote?.trim();
      if (!note) {
        throw new PriceCorrectionError(
          "Corregir el costo de una línea entregada requiere el motivo de la corrección: queda como registro firmado de quién, de cuánto a cuánto y por qué."
        );
      }
      for (const change of deliveredCostChanges(previous, orderItems(order))) {
        for (const period of change.periods) {
          if (await periodHasAuthorizedClose(tx, db, order.storeId, period)) {
            throw new PriceCorrectionError(
              `«${change.before.productName}» se entregó en ${period} y ese mes ya tiene un cierre autorizado: su costo queda sellado. La corrección se registra por la vía del ajuste de cierre, no editando el pedido.`
            );
          }
        }
      }
      const at = new Date().toISOString();
      costCorrections = [
        ...(carriedCostCorrections ?? []),
        ...recostedLines.map(({ before, after }) => ({
          id: uid("cost-correction-"),
          ...(after.lineId ? { lineId: after.lineId } : {}),
          productName: before.productName,
          ...(before.variantColor ? { variantColor: before.variantColor } : {}),
          ...(before.variantSize ? { variantSize: before.variantSize } : {}),
          quantity: after.quantity,
          fromUnitCost: before.cost ?? 0,
          toUnitCost: after.cost ?? 0,
          deltaCents: orderAmountCents(after.cost ?? 0, after.quantity) - orderAmountCents(before.cost ?? 0, after.quantity),
          reason: note,
          by: user.uid,
          at,
        })),
      ];
    }
    // #915: removing the pending remainder of a PARTIALLY delivered line is a
    // real sale correction — the clienta stops owing pieces she will never
    // receive. It lands only with the operator's motive and as one SIGNED
    // `lineClosures` entry per closed dimension; every field derives from THIS
    // fresh doc (the evidence guard has already pinned the surviving quantity
    // to the delivered count, so the delivery ledger keeps its backing). The
    // freed reservation rides the ordinary save's stock deltas and the lower
    // total/saldo the existing money invariants (#366/#380) judge. A delivery
    // month of the dimension with an authorized close seals the closure —
    // fail closed before any money/stock math runs, same discipline as the
    // price/cost corrections above.
    const carriedLineClosures = Array.isArray(docData?.lineClosures)
      ? (docData.lineClosures as Order["lineClosures"])
      : undefined;
    const closedLines = orderHasDeliveryEvidence && previous
      ? closedDeliveredLines(previous, orderItems(order))
      : [];
    let lineClosures = carriedLineClosures;
    if (closedLines.length > 0) {
      const note = options?.lineClosureNote?.trim();
      if (!note) {
        throw new PriceCorrectionError(
          "Quitar el resto no entregado de una línea entregada requiere el motivo del cierre: queda como registro firmado de quién, cuánto y por qué."
        );
      }
      for (const change of closedLines) {
        for (const period of change.periods) {
          if (await periodHasAuthorizedClose(tx, db, order.storeId, period)) {
            throw new PriceCorrectionError(
              `«${change.before.productName}» se entregó en ${period} y ese mes ya tiene un cierre autorizado: la línea queda sellada. El cierre se registra por la vía del ajuste de cierre, no editando el pedido.`
            );
          }
        }
      }
      const at = new Date().toISOString();
      lineClosures = [
        ...(carriedLineClosures ?? []),
        ...closedLines.map(({ before, after, delivered, removedQuantity }) => ({
          id: uid("line-closure-"),
          ...(before.lineId ? { lineId: before.lineId } : {}),
          productName: before.productName,
          ...(before.variantColor ? { variantColor: before.variantColor } : {}),
          ...(before.variantSize ? { variantSize: before.variantSize } : {}),
          orderedQuantity: delivered + removedQuantity,
          deliveredQuantity: delivered,
          removedQuantity,
          unitPrice: after.unitPrice,
          deltaCents: -orderAmountCents(after.unitPrice, removedQuantity),
          reason: note,
          by: user.uid,
          at,
        })),
      ];
    }
    const next: Order = {
      ...order,
      deposit: depositPinned,
      // #772: the folio identity is stamped once by the creating transaction
      // — an ordinary save carries it VERBATIM (a full-document write can
      // never change or drop it; Firestore rules deny any folio edit too).
      folioPrefix: typeof docData?.folioPrefix === "string" && docData.folioPrefix ? docData.folioPrefix : undefined,
      folioSeq: typeof docData?.folioSeq === "number" && Number.isSafeInteger(docData.folioSeq) && (docData.folioSeq as number) > 0 ? docData.folioSeq as number : undefined,
      // A caller can neither erase existing evidence nor invent it on create.
      // Only the canonical doc (or the payment transaction) owns these fields.
      installmentsReservedAt: previous?.installmentsReservedAt,
      reservationRelease: previous?.reservationRelease,
      lastPaymentId: typeof docData?.lastPaymentId === "string" ? docData.lastPaymentId : undefined,
      paymentsRevision: typeof docData?.paymentsRevision === "number" ? docData.paymentsRevision : undefined,
      paymentsReceivedCents: typeof docData?.paymentsReceivedCents === "number" ? docData.paymentsReceivedCents : undefined,
      inheritedDepositMaterialized: docData?.inheritedDepositMaterialized === true ? true : undefined,
      // #189 (review F1): the credit fields belong to the compensation
      // transactions exactly like the money fields above — an order save
      // carries them through VERBATIM so a full-document write can never wipe
      // a compensation (which would double-charge or invent money depending
      // on which side is edited). Only applyCustomerCreditTx / release-
      // CustomerCreditTx may write them.
      creditAppliedCents: typeof docData?.creditAppliedCents === "number" ? docData.creditAppliedCents : undefined,
      creditConsumedCents: typeof docData?.creditConsumedCents === "number" ? docData.creditConsumedCents : undefined,
      creditLedger: Array.isArray(docData?.creditLedger) ? (docData.creditLedger as Order["creditLedger"]) : undefined,
      incidentRefundCommittedCents: typeof docData?.incidentRefundCommittedCents === "number"
        ? docData.incidentRefundCommittedCents : undefined,
      incidentRefundCommitments: docData?.incidentRefundCommitments
        && typeof docData.incidentRefundCommitments === "object"
        && !Array.isArray(docData.incidentRefundCommitments)
        ? docData.incidentRefundCommitments as Order["incidentRefundCommitments"] : undefined,
      // #203: same verbatim discipline — incidents (append-only evidence on
      // this order) belong to the incident transactions, never to a form save.
      incidents: Array.isArray(docData?.incidents) ? (docData.incidents as Order["incidents"]) : undefined,
      incidentEvents: Array.isArray(docData?.incidentEvents)
        ? docData.incidentEvents as Order["incidentEvents"] : undefined,
      // #333: deliveries are append-only evidence owned by registerDeliveryTx;
      // an ordinary save carries them verbatim and can never edit or drop them.
      deliveries: Array.isArray(docData?.deliveries) ? (docData.deliveries as Order["deliveries"]) : undefined,
      // #886: the cancellation delivery confirmations are append-only evidence
      // — carried verbatim like the deliveries above; only the cancellation
      // save may append one (with its resolved delta event, right below).
      cancelDeliveryConfirmations: Array.isArray(docData?.cancelDeliveryConfirmations)
        ? (docData.cancelDeliveryConfirmations as Order["cancelDeliveryConfirmations"]) : undefined,
      // #886 inc.2: the authorized reconciliations (and their Admin-owned
      // money accumulator) are owned by the trusted callable — an ordinary
      // save carries them verbatim and can never create, edit or drop them.
      deliveryReconciliations: Array.isArray(docData?.deliveryReconciliations)
        ? (docData.deliveryReconciliations as Order["deliveryReconciliations"]) : undefined,
      deliveryReconciliationAdjustmentCents: typeof docData?.deliveryReconciliationAdjustmentCents === "number"
        ? docData.deliveryReconciliationAdjustmentCents : undefined,
      // #370: the signed "delivered with balance" authorization (who/when/how
      // much) is evidence stamped by the R9 delivery gate — an ordinary save
      // carries it verbatim and can never drop it. A FRESH delivery stamps
      // newer values below, after this carry.
      deliveredWithBalanceCents: typeof docData?.deliveredWithBalanceCents === "number" ? docData.deliveredWithBalanceCents : undefined,
      deliveredWithBalanceConfirmedAt: typeof docData?.deliveredWithBalanceConfirmedAt === "string" ? docData.deliveredWithBalanceConfirmedAt : undefined,
      deliveredWithBalanceConfirmedBy: typeof docData?.deliveredWithBalanceConfirmedBy === "string" ? docData.deliveredWithBalanceConfirmedBy : undefined,
      // #271: deposit corrections are append-only signed evidence; a form
      // save carries them verbatim (plus its own entry on a justified lowering).
      ...(depositCorrections ? { depositCorrections } : {}),
      // #914: price corrections are append-only signed evidence; a save
      // carries them verbatim (plus its own entries on a justified repricing)
      // and never lets a stale session copy survive the fresh doc's trail.
      priceCorrections,
      // #915: cost corrections are append-only signed evidence; a save
      // carries them verbatim (plus its own entries on a justified recost)
      // and never lets a stale session copy survive the fresh doc's trail.
      costCorrections,
      // #915: line closures are append-only signed evidence; a save carries
      // them verbatim (plus its own entries on a justified remainder removal).
      lineClosures,
      // #184: saleExpenses (loose-expense charges and supply consumptions)
      // belong to the expense transactions — same verbatim carry (review F1).
      saleExpenses: Array.isArray(docData?.saleExpenses) ? (docData.saleExpenses as Order["saleExpenses"]) : undefined,
      // #524: the point link belongs to the conversion callable — an ordinary
      // save carries it verbatim and can never drop or invent it.
      convertedToPointId: typeof docData?.convertedToPointId === "string" ? docData.convertedToPointId : undefined,
    };
    next.paymentStatus = paymentStatusForOrder(next);
    // Received money per the doc: the stored accumulator plus the deposit in
    // this save (a deposit captured in the same edit also counts) — the
    // conservative max, since records are immutable evidence. The accumulator
    // alone is what TRIGGERS the delivery gate for plan-less orders (#168 F1).
    const docMoney = {
      accumulatorCents: Math.max(previous?.paymentsReceivedCents ?? 0, next.paymentsReceivedCents ?? 0),
      receivedCents: Math.max(docReceivedCents(previous ?? {}), docReceivedCents(next)),
    };
    // #165/#168 F2: converting an ordinary order that already received money
    // marks the reservation immediately — an open ordinary order already held
    // the pieces, so the mark lands with zero stock delta.
    if (next.installments && !previous?.installments && docMoney.receivedCents > 0 && !next.installmentsReservedAt) {
      next.installmentsReservedAt = new Date().toISOString();
    }
    // #380 prototype: an edit can never invalidate the balance that backs
    // another sale — after this save, the order's fresh surplus (received
    // minus effective total, refunds committed blocking it like the read
    // model) must still cover the credit it mirrors as consumed. Without
    // this, raising the total (or lowering received money) on the ORIGIN
    // would retroactively unback a sister order's applied credit.
    {
      const consumedNow = typeof docData?.creditConsumedCents === "number" && Number.isSafeInteger(docData.creditConsumedCents)
        ? Math.max(0, docData.creditConsumedCents)
        : 0;
      if (consumedNow > 0) {
        const itemsCents = orderDebtCents(next);
        const adjustmentsCents = incidentsSaleAdjustmentCents(next.incidents);
        const receivedCents = Math.max(docReceivedCents(next), docReceivedCents(previous ?? {}));
        const refundCommittedCents = incidentsRefundCommittedCents(next.incidents);
        const surplusAfter = Math.max(0, receivedCents - Math.max(0, itemsCents + adjustmentsCents) - refundCommittedCents);
        if (surplusAfter < consumedNow) {
          throw new CreditCoverageError(
            `Este pedido respalda ${consumedNow / 100} pesos de saldo a favor que otra venta ya usa; la edición dejaría ese saldo sin respaldo (${surplusAfter / 100} disponibles tras el cambio). Devuelve el saldo primero o corrige la edición.`
          );
        }
      }
    }
    // #165/#168 F1 → PO 2026-11-03 (R9): the transition INTO delivered still
    // fires the gate for a plan order or any order with registered cobros
    // whose doc money does not cover the total — but the operator may now
    // EXPLICITLY confirm delivering with a saldo (retroactive capture /
    // contraentrega). Unconfirmed → reject; confirmed → stamp the recorded
    // authorization. Removing the plan with a saldo changes nothing.
    const delivering =
      effectiveOrderStatus(next) === "delivered" &&
      (!previous || effectiveOrderStatus(previous) !== "delivered");
    if (delivering && deliveryWithBalanceBlocked(next, docMoney)) {
      // #189 (review F2): the recorded saldo is the NET uncovered figure —
      // saldo a favor already applied to this order counts as covered, the
      // same "Pendiente por pagar" every read model shows.
      const saldoCents = uncoveredBalanceCents(next, docMoney);
      if (!options?.confirmDeliveredWithBalance) {
        throw new DeliveryWithBalanceError(saldoCents);
      }
      next.deliveredWithBalanceCents = saldoCents;
      next.deliveredWithBalanceConfirmedAt = new Date().toISOString();
      next.deliveredWithBalanceConfirmedBy = user.uid;
    }
    // #886: resolve the operator's delivery confirmation at cancellation
    // against the FRESH doc (its deliveries are the recorded base — never the
    // session's possibly stale copy). The confirmed delta above the recorded
    // evidence becomes ONE append-only delivery event in THIS transaction, so
    // the reservation math below consumes exactly the confirmed units and
    // releases the rest (plain orders) or leaves them to the trusted release
    // callable (money-backed ones). Fail-closed on any invalid intent: nothing
    // is written when the confirmation exceeds the pieces that left the shelf.
    if (options?.cancelDeliveryConfirmation && previous
      && effectiveOrderStatus(next) === "cancelled" && effectiveOrderStatus(previous) !== "cancelled") {
      const freshDeliveries = Array.isArray(docData?.deliveries) ? (docData.deliveries as OrderDelivery[]) : [];
      const resolved = resolveCancelDeliveryConfirmation({
        order: { ...next, deliveries: freshDeliveries },
        intent: options.cancelDeliveryConfirmation,
        by: user.uid,
        confirmationId: `${mutationId}-cancel-delivery`,
        recordedAt: new Date().toISOString(),
        deliveredAt: cdmxToday(),
      });
      if (resolved.error || !resolved.record) throw new CancelDeliveryConfirmationError(resolved.error ?? "No se pudo confirmar la entrega al cancelar.");
      const docConfirmations = Array.isArray(docData?.cancelDeliveryConfirmations)
        ? (docData.cancelDeliveryConfirmations as CancelDeliveryConfirmation[]) : [];
      next.cancelDeliveryConfirmations = [...docConfirmations, resolved.record];
      if (resolved.event) next.deliveries = [...freshDeliveries, resolved.event];
    }
    const deltas = reservationDeltasForOrderChange(previous, next);
    // #124: per-exact-color reservations — a variant line moves its color's
    // stock inside the same transaction (cancel/restore comes free from the
    // delta model). Fail-closed on a missing color: stock never lands on the
    // design level by accident.
    const variantDeltas = variantReservationDeltasForOrderChange(previous, next);
    // #461: size lines move their EXACT color×size shelf in the same
    // transaction — never the color's, never the design's.
    const combinationDeltas = combinationReservationDeltasForOrderChange(previous, next);
    const canonical = new Map<string, number | undefined>();
    for (const [productId, delta] of deltas) {
      const product = await tx.get(doc(db, "products", productId));
      if (product.exists() && product.data().storeId !== order.storeId) throw new Error("El producto pertenece a otra tienda.");
      // #949 (PO 22-dic): ordinary archived products take real reservations
      // (demand per #930); only a RETIRED identity (mergedInto, #461) may not.
      if (product.exists() && product.data().mergedInto && delta < 0) {
        const name = (product.data().name as string | undefined) ?? "Esta pieza";
        throw new Error(`${name} se fusionó en otra ficha; elige la ficha canónica antes de guardar.`);
      }
      // #124/M2: a legacy line (no color) on a design that NOW sells by color
      // would take phantom, unsellable stock — fail closed and say which
      // product. Releases still land at the design level (real pieces back on
      // a visible shelf) so an old order can always be cancelled.
      const productIsVariant = product.exists() && isVariantProduct({ variants: (product.data().variants as Product["variants"]) ?? [] });
      if (productIsVariant && delta < 0) {
        const name = (product.data().name as string | undefined) ?? "una pieza";
        throw new Error(`${name} ya se vende por color: elige el color en el artículo del pedido.`);
      }
      let current = product.exists() ? product.data().quantityOnHand as number | undefined : undefined;
      // #124/M2: a legacy-line RELEASE on a variant design lands on its
      // design-level shelf — seeded at 0 when the field was never used, so
      // the release is never dropped into the skipped bucket.
      if (productIsVariant && delta > 0 && typeof current !== "number") current = 0;
      canonical.set(productId, current);
      // #930 (PO/Fer 2026-12-21): demand without physical stock IS the order —
      // a reservation expansion may drive the tracked shelf NEGATIVE; the
      // deficit is the canonical «Faltan N» pending-restock figure (#309/#325),
      // backed by a real order line, never by phantom pieces. Releases
      // (delta > 0) keep returning real pieces; untracked designs (absent
      // quantityOnHand) keep being skipped. The money-backed witness (#883/
      // #887) is a timestamp, not a count: the release callable's math reads
      // deliveries and order holds, not shelf depth, so a negative shelf never
      // double-releases or fabricates stock.
    }
    const { updates } = applyRelativeDeltas(canonical, deltas);
    const at = new Date().toISOString();
    // Variant writes: read the design doc canonically, apply each color delta
    // to the variant's own quantityOnHand, write the whole variants array.
    const variantWrites = new Map<string, unknown[]>();
    const releases = new Map<string, number>();
    for (const vDelta of variantDeltas.values()) {
      const product = await tx.get(doc(db, "products", vDelta.productId));
      if (product.exists() && product.data().storeId !== order.storeId) throw new Error("El producto pertenece a otra tienda.");
      if (product.exists() && product.data().mergedInto && vDelta.delta < 0) {
        const name = (product.data().name as string | undefined) ?? "Esta pieza";
        throw new Error(`${name} se fusionó en otra ficha; elige la ficha canónica antes de guardar.`);
      }
      // A deleted design has no shelf to return stock to, just like a
      // deleted non-variant product. A new reservation must still fail.
      if (!product.exists() && vDelta.delta > 0) continue;
      const data = product.exists() ? product.data() as Record<string, unknown> : {};
      const variants = data.variants as Product["variants"];
      const variant = variants?.find((v) => v.id === vDelta.variantId);
      // #124/M3: a vanished color — the release (cancellation) returns REAL
      // pieces somewhere visible: the design-level shelf. A take always fails
      // closed (you cannot reserve a color that no longer exists).
      if (!isVariantProduct({ variants }) || !variant) {
        if (vDelta.delta > 0) {
          // Route through the SINGLE product-level write below (never a second
          // tx.update on the same doc — last-write-wins would lose one).
          const existing = releases.get(vDelta.productId);
          releases.set(vDelta.productId, (existing ?? 0) + vDelta.delta);
          continue;
        }
        throw new Error(isVariantProduct({ variants })
          ? "El color elegido ya no existe en este diseño."
          : "Esa pieza ya no se vende por color; revisa el pedido.");
      }
      // #461: a color that sells by size has no sellable color-level shelf.
      if (variantHasSizes(variant)) {
        vDelta.delta = routeColorLevelDelta({
          previous, next, vDelta, combinationDeltas,
          productName: (product.data()?.name as string | undefined) ?? "Esta pieza",
        });
        if (vDelta.delta === 0) continue;
      }
      // #930: expansion past the color shelf records demand (negative stock,
      // «Falta N») — money-backed orders included; the witness stays intact.
      let working = variants!;
      const accumulated = variantWrites.get(vDelta.productId) as Product["variants"] | undefined;
      if (accumulated) working = accumulated;
      const nextVariants = applyVariantDelta({ variants: working }, vDelta.variantId, vDelta.delta, at);
      if (!nextVariants) throw new Error("El color elegido ya no existe en este diseño.");
      variantWrites.set(vDelta.productId, nextVariants);
    }
    // #461: combination writes share the same doc-level accumulation as color
    // writes. A take of a vanished combination fails closed; a release of a
    // vanished combination returns the real pieces to the visible design
    // shelf (same rule as vanished colors, M3).
    for (const cDelta of combinationDeltas.values()) {
      const product = await tx.get(doc(db, "products", cDelta.productId));
      if (product.exists() && product.data().storeId !== order.storeId) throw new Error("El producto pertenece a otra tienda.");
      if (product.exists() && product.data().mergedInto && cDelta.delta < 0) {
        const name = (product.data().name as string | undefined) ?? "Esta pieza";
        throw new Error(`${name} se fusionó en otra ficha; elige la ficha canónica antes de guardar.`);
      }
      if (!product.exists() && cDelta.delta > 0) continue;
      const data = product.exists() ? product.data() as Record<string, unknown> : {};
      const variants = data.variants as Product["variants"];
      const variant = variants?.find((v) => v.id === cDelta.variantId);
      const size = variant?.sizes?.find((sz) => sz.id === cDelta.sizeId);
      if (!isVariantProduct({ variants }) || !variant) {
        if (cDelta.delta > 0) {
          releases.set(cDelta.productId, (releases.get(cDelta.productId) ?? 0) + cDelta.delta);
          continue;
        }
        throw new Error("La talla elegida ya no existe en este diseño.");
      }
      if (!size) {
        if (cDelta.delta < 0) throw new Error("La talla elegida ya no existe en este diseño.");
        // The talla is gone but its color remains: the real pieces return to
        // the color «sin talla» — visible on the card, distributed from the
        // ficha — never to the design shelf the app ignores for color designs.
        const working = (variantWrites.get(cDelta.productId) ?? variants!) as ProductVariant[];
        const nextVariants = applyVariantDelta({ variants: working }, cDelta.variantId, cDelta.delta, at);
        if (!nextVariants) throw new Error("El color elegido ya no existe en este diseño.");
        variantWrites.set(cDelta.productId, nextVariants);
        continue;
      }
      // #930: same demand-without-stock policy per exact color×size.
      const working = (variantWrites.get(cDelta.productId) ?? variants!) as ProductVariant[];
      const nextSizes = applyCombinationDelta({ variants: working }, cDelta.variantId, cDelta.sizeId, cDelta.delta, at);
      if (!nextSizes) throw new Error("La talla elegida ya no existe en este diseño.");
      variantWrites.set(cDelta.productId, nextSizes);
    }
    // #772: the folio series is per store and consumed atomically with the
    // create — the store doc is read inside THIS transaction, the new order
    // is stamped PREFIX-seq, and the counter advances by exactly one (rules
    // pin the bump to +1). Edits, replays and legacy docs never re-enter.
    let folioBump: { storeId: string; seq: number } | null = null;
    if (!previous) {
      const storeSnap = await tx.get(doc(db, "stores", order.storeId));
      if (storeSnap.exists()) {
        const storeData = storeSnap.data() as Record<string, unknown>;
        const currentSeq = typeof storeData.orderFolioSeq === "number"
          && Number.isSafeInteger(storeData.orderFolioSeq) && (storeData.orderFolioSeq as number) > 0
          ? storeData.orderFolioSeq as number
          : 1;
        next.folioPrefix = normalizeOrderFolioPrefix(typeof storeData.skuPrefix === "string" ? storeData.skuPrefix : undefined)
          || DEFAULT_ORDER_FOLIO_PREFIX;
        next.folioSeq = currentSeq;
        folioBump = { storeId: order.storeId, seq: currentSeq + 1 };
      }
    }
    const saved = { ...next, revision: (previous?.revision ?? 0) + 1, lastMutationId: mutationId, updatedAt: at };
    // Merge vanished-color releases into the same product-level updates (or
    // add them from the canonically-read value).
    const finalUpdates = [...updates];
    for (const [productId, release] of releases) {
      const target = finalUpdates.find((u) => u.productId === productId);
      if (target) target.quantityOnHand += release;
      else {
        const releaseSnap = await tx.get(doc(db, "products", productId));
        const current = typeof (releaseSnap.data() as Record<string, unknown> | undefined)?.quantityOnHand === "number"
          ? ((releaseSnap.data() as Record<string, unknown>).quantityOnHand as number)
          : 0;
        finalUpdates.push({ productId, quantityOnHand: current + release });
      }
    }
    for (const update of finalUpdates) tx.update(doc(db, "products", update.productId), { quantityOnHand: update.quantityOnHand, updatedAt: at });
    for (const [productId, variants] of variantWrites) tx.update(doc(db, "products", productId), { variants, updatedAt: at });
    // #772: the folio counter moves in the SAME transaction as the order
    // create — a retry re-reads the store doc, so the series never skips or
    // double-issues.
    if (folioBump) tx.update(doc(db, "stores", folioBump.storeId), { orderFolioSeq: folioBump.seq, updatedAt: at });
    const { id, ...data } = saved;
    tx.set(orderRef, stripUndefined(data) as Record<string, unknown>, { merge: false });
    // #124/H1-twin: the caller reconciles in-memory state and republishes the
    // public signal from these — the color shelves must ride along.
    const variantStock = [...variantWrites.entries()].map(([productId, variants]) => ({
      productId,
      variants: variants as ProductVariant[],
    }));
    return { order: saved, stock: finalUpdates, ...(variantStock.length > 0 ? { variantStock } : {}) };
  }).catch(async (error: unknown) => {
    // Concurrent cancellation can hit the append-only confirmation rule
    // before Firestore retries. Only acknowledge this exact persisted intent.
    if (!order.partner || order.orderStatus !== "cancelled" || !options?.cancelDeliveryConfirmation
      || !mutationId || !(error && typeof error === "object" && "code" in error && error.code === "permission-denied")) {
      throw error;
    }
    const current = (await getDocFromServer(orderRef)).data();
    if (!current || current.storeId !== order.storeId || current.lastMutationId !== mutationId
      || current.orderStatus !== "cancelled" || current.revision !== (expectedRevision ?? 0) + 1
      || !current.cancelDeliveryConfirmations?.some((entry: CancelDeliveryConfirmation) =>
        entry.id === mutationId + "-cancel-delivery" && entry.by === user.uid)) throw error;
    return { order: migrateOrder({ ...current, id: order.id }), stock: [] };
  });
}

export type OrderPaymentsResult = { payments: OrderPayment[]; order: Order };

export class CancelledRefundRequiresTrustedPathError extends Error {
  constructor() {
    super("Esta devolución requiere validación segura antes de registrarse.");
    this.name = "CancelledRefundRequiresTrustedPathError";
  }
}

/** Bracket server receipt details with a stable parent version, never cached success. */
export async function fetchOrderPayments(orderId: string): Promise<OrderPaymentsResult> {
  const { db } = getFirebase();
  const ref = doc(db, "orders", orderId);
  const before = await getDocFromServer(ref);
  if (!before.exists()) throw new Error("No se encontró el pedido.");
  const snap = await getDocsFromServer(collection(db, "orders", orderId, "payments"));
  const parent = await getDocFromServer(ref);
  if (!parent.exists()) throw new Error("No se encontró el pedido.");
  if ((before.data().paymentsRevision ?? 0) !== (parent.data().paymentsRevision ?? 0)) {
    throw new Error("Los cobros cambiaron mientras se cargaban. Vuelve a cargar el detalle.");
  }
  return {
    payments: snap.docs.map((d) => ({ ...(d.data() as OrderPayment), id: d.id }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)),
    order: migrateOrder({ ...parent.data(), id: orderId }),
  };
}

/**
 * Register one payment on its order, idempotently (#123). The record id is
 * stable per user intent: a retry first re-reads the doc and returns it without
 * writing, so resends never duplicate. In the SAME transaction, the legacy
 * `deposit` is materialized once as an inherited record (deterministic id)
 * carrying the date/method supplied by the operator — estimated when unknown,
 * never left as "unknown" (PO decision 2026-11-03). Materialization only rides
 * along a real payment, never an adjustment — and the order's doc-level money
 * accumulator `paymentsReceivedCents` absorbs the registration's signed cents
 * (#168), so the document is always the truth of received money. Payment docs
 * are create-only evidence (see firestore.rules); corrections are new signed
 * records, which is why this path never updates an existing PAYMENT doc (the
 * parent order doc only gains the accumulator + reservation fields).
 *
 * #165 → PO 2026-11-03 (R8): plan orders reserve their quantities AT CREATION
 * (same contribution model as ordinary orders), so an abono never moves stock
 * here. The FIRST confirmed positive abono still stamps the
 * `installmentsReservedAt` witness on the order doc — money-backed stock is
 * never released by cancellation alone. Insufficient stock surfaces at order
 * creation, not at payment time.
 */
export async function registerOrderPaymentTx(
  payment: OrderPayment,
  inherited?: { method: "cash" | "transfer"; date: string }
): Promise<OrderPaymentsResult> {
  const { db } = getFirebase();
  const orderRef = doc(db, "orders", payment.orderId);
  let attempts = 0;
  let observed: Record<string, unknown> | undefined;
  const register = () => runTransaction(db, async (tx) => {
    observed = undefined;
    attempts += 1;
    // READ PHASE (Firestore requires every read before any write).
    const paymentsRef = collection(db, "orders", payment.orderId, "payments");
    const paymentRef = doc(paymentsRef, payment.id);
    const orderSnap = await tx.get(orderRef);
    observed = orderSnap.data();
    if (!orderSnap.exists()) throw new Error("No se encontró el pedido.");
    if ((orderSnap.data().storeId ?? "") !== payment.storeId) {
      throw new Error("El pedido pertenece a otra tienda.");
    }
    const order = migrateOrder({ ...orderSnap.data(), id: payment.orderId });
    const existing = await tx.get(paymentRef);
    if (existing.exists()) {
      const receipt = existing.data() as OrderPayment;
      if (receipt.amount !== payment.amount || receipt.kind !== payment.kind || receipt.method !== payment.method
          || ((payment.kind === "payment" || (payment.kind === "adjustment" && payment.amount < 0)) && receipt.date !== payment.date)
          || (receipt.note ?? "") !== (payment.note ?? "") || receipt.createdBy !== payment.createdBy) {
        throw new Error("Este intento ya tiene otros datos guardados. Revisa los cobros antes de continuar.");
      }
      return { payments: [receipt], order };
    }
    // #563: a converted order's cobro lives in the point's cut — reject the
    // write with the Spanish explanation before any money math runs.
    assertOrderNotConverted(orderSnap.data() as Record<string, unknown>);
    if (order.partner && ["asked", "quoted"].includes(order.orderStatus)) throw new Error("Confirma el pedido del partner antes de cobrar.");
    // #369: a cancelled order admits NO new cobros — the money has no exit
    // (compensations exclude cancelled orders, incidents reject them, and it
    // cannot be deleted with evidence). Signed adjustments (a devolución's
    // evidence) stay: the full exit path is a separate PO decision (#369).
    if (payment.kind === "payment" && effectiveOrderStatus(order) === "cancelled") {
      throw new Error("Este pedido está cancelado: no se pueden registrar cobros.");
    }
    // #474 (QA 18-nov): on a CANCELLED order, only the owner or a platform
    // admin may start a refund. The app boundary then uses the trusted callable
    // because Firestore rules cannot calculate incident/credit commitments.
    if (payment.kind === "adjustment" && payment.amount < 0 && effectiveOrderStatus(order) === "cancelled") {
      const adminStoreSnap = await tx.get(doc(db, "adminStores", order.storeId));
      const ownerUid = adminStoreSnap.get("ownerUid") as string | undefined;
      let superAdmin = false;
      if (ownerUid !== payment.createdBy) {
        const actorSnap = await tx.get(doc(db, "users", payment.createdBy));
        superAdmin = actorSnap.get("role") === "super_admin";
      }
      if (ownerUid !== payment.createdBy && !superAdmin) {
        throw new Error("Solo la dueña de la tienda puede registrar la devolución de un pedido cancelado.");
      }
      // Firestore rules cannot aggregate incident refunds and consumed credit.
      // Abort this client transaction; the callable repeats authorization and
      // checks the full ceiling against fresh documents before writing.
      throw new CancelledRefundRequiresTrustedPathError();
    }
    // Inherited deposit materialization (#123, PO 2026-11-03): only a real
    // payment carries it, and the operator-supplied date/method is required.
    const inheritedInput = payment.kind === "payment" ? inherited : undefined;
    const inheritedRef = doc(paymentsRef, INHERITED_DEPOSIT_PAYMENT_ID);
    const inheritedSnap = await tx.get(inheritedRef);
    let inheritedRecord: OrderPayment | null = null;
    if (payment.kind === "payment" && !inheritedSnap.exists()) {
      const deposit = orderSnap.data().deposit;
      const pending = typeof deposit === "number" ? deposit : 0;
      if (pending > 0 && !inheritedInput) {
        throw new Error("Captura la fecha y el método del anticipo previo.");
      }
      inheritedRecord = inheritedDepositRecord(
        payment.orderId,
        payment.storeId,
        pending,
        payment.createdBy,
        inheritedInput as { method: "cash" | "transfer"; date: string }
      );
    }

    // PO 2026-11-03 (R8): plan orders reserve stock AT CREATION like ordinary
    // ones — an abono no longer moves stock. The first positive abono only
    // STAMPS the `installmentsReservedAt` witness (money-backed stock is never
    // released by cancellation alone); no revision bump is needed because the
    // reservation already happened on the order's own save. (`order` comes from
    // the early-return block above.)
    const firstPositiveAbono = payment.kind === "payment" && payment.amount > 0;

    // WRITE PHASE — one atomic commit: evidence, witness, and the doc-level
    // money accumulator (#168). The accumulator folds this registration's
    // signed cents (and the inherited deposit's, exactly once when it
    // materializes) into `paymentsReceivedCents`, so the ORDER DOC is the
    // truth of received money — a fresh session cannot undercount it.
    // Unsafe precision aborts the whole registration (fail-closed on writes).
    let savedCents: number;
    try {
      savedCents = signedAmountCents(payment.amount) + (inheritedRecord ? signedAmountCents(inheritedRecord.amount) : 0);
    } catch (error) {
      if (error instanceof RangeError) {
        throw new Error("El monto del cobro excede la precisión admitida.");
      }
      throw error;
    }
    // #270 (PO 2026-11-09): a subtract adjustment is capped at what THIS order
    // received — `paymentsReceivedCents` never crosses into negative territory
    // (phantom debt that a compensation would drain from a sister order's real
    // saldo a favor). The pending inherited deposit is NOT subtractable: it is
    // not in the accumulator yet. firestore.rules enforces the same invariant
    // server-side; this guard fails with a human, actionable message instead
    // of a raw PERMISSION_DENIED. A legacy negative can only climb (Sumar).
    if (payment.kind === "adjustment" && savedCents < 0) {
      const acc = orderSnap.data().paymentsReceivedCents;
      const current = typeof acc === "number" && Number.isFinite(acc) ? acc : 0;
      if (current + savedCents < 0) {
        throw new Error(
          `El ajuste excede lo recibido en este pedido. Puedes restar hasta ${formatMoneyExact(Math.max(0, current) / 100)}.`
        );
      }
      // #366 (criterio 2, review H1): money already consumed as saldo a favor
      // by sister orders cannot leave through the adjustment door. The real
      // invariant (same one creditMath/orderTotals enforce) is
      //   received − effectiveTotal − refundCommitted ≥ consumed
      // so the ceiling SUBTRACTS the order's effective total — an
      // accumulator-only ceiling left a breach exactly equal to the total.
      const sustainedCredit = typeof orderSnap.data().creditConsumedCents === "number"
        && Number.isSafeInteger(orderSnap.data().creditConsumedCents)
        ? Math.max(0, orderSnap.data().creditConsumedCents as number) : 0;
      if (sustainedCredit > 0) {
        const fresh = { ...order, ...orderSnap.data() } as Partial<Order> & Record<string, unknown>;
        const receivedCents = Math.max(docReceivedCents(fresh), docReceivedCents(order));
        const itemsCents = orderDebtCents(fresh);
        const effectiveCents = Math.max(0, itemsCents + incidentsSaleAdjustmentCents((fresh as Order).incidents));
        const refundCommitted = incidentsRefundCommittedCents((fresh as Order).incidents);
        const ceiling = Math.max(0, receivedCents - effectiveCents - refundCommitted - sustainedCredit);
        const subtractCents = -savedCents;
        if (subtractCents > ceiling) {
          throw new Error(
            `Este pedido sostiene ${formatMoneyExact(sustainedCredit / 100)} de saldo a favor ya usados en otros pedidos y ya no tiene excedente libre. Puedes restar hasta ${formatMoneyExact(ceiling / 100)}.`
          );
        }
      }
    }
    const money = orderMoneyAfterPayments(orderSnap.data(), savedCents, !!inheritedRecord);
    const applied = creditFieldCents(order, "creditAppliedCents");
    if (order.partner && savedCents > 0 && applied > 0 && money.paymentsReceivedCents > orderDebtCents(order) - applied) {
      throw new Error("El cobro rebasa el neto con saldo a favor aplicado. Revisa el saldo usado antes de cobrar.");
    }
    const previousPaymentsRevision = orderSnap.data().paymentsRevision ?? 0;
    const paymentsRevision = previousPaymentsRevision + 1;
    if (!Number.isSafeInteger(previousPaymentsRevision) || previousPaymentsRevision < 0 || !Number.isSafeInteger(paymentsRevision)) {
      throw new Error("La versión de cobros del pedido no es válida.");
    }
    const receipt = { ...payment, amountCents: signedAmountCents(payment.amount) };
    const saved: OrderPayment[] = [];
    if (inheritedRecord) {
      const evidence = { ...inheritedRecord, amountCents: signedAmountCents(inheritedRecord.amount) };
      tx.set(inheritedRef, stripUndefined(evidence) as Record<string, unknown>);
      saved.push(evidence);
    }
    const witnessAt =
      order.installments && !order.installmentsReservedAt && firstPositiveAbono
        ? new Date().toISOString()
        : undefined;
    tx.update(orderRef, {
      paymentsReceivedCents: increment(savedCents),
      lastPaymentId: payment.id,
      paymentsRevision: increment(1),
      ...(money.inheritedDepositMaterialized ? { inheritedDepositMaterialized: true } : {}),
      ...(witnessAt ? { installmentsReservedAt: witnessAt } : {}),
    });
    tx.set(paymentRef, stripUndefined(receipt) as Record<string, unknown>);
    saved.push(receipt);
    return {
      payments: saved,
      order: {
        ...order, ...money, lastPaymentId: payment.id, paymentsRevision,
        ...(witnessAt ? { installmentsReservedAt: witnessAt } : {}),
      },
    };
  }, { maxAttempts: 5 - attempts });

  while (attempts < 5) {
    observed = undefined;
    try {
      return await register();
    } catch (error) {
      if (error instanceof CancelledRefundRequiresTrustedPathError) throw error;
      // A concurrent first abono can make the immutable reservation/deposit
      // proof stale before the emulator reports ABORTED. Retry PERMISSION_DENIED
      // only when a SERVER read proves that this transaction's parent changed.
      // Real authorization/content failures stay failures; intent ids are stable.
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      if (code !== "permission-denied" || !observed || attempts >= 5) throw error;
      const latest = await getDocFromServer(orderRef);
      const current = latest.data();
      const changed = current && ["revision", "paymentsReceivedCents", "lastPaymentId", "paymentsRevision", "inheritedDepositMaterialized", "installmentsReservedAt"]
        .some((key) => current[key] !== observed![key]);
      if (!changed) throw error;
    }
  }
  throw new Error("No se pudo registrar el cobro. Revisa los cobros guardados antes de reintentarlo.");
}

/** App entry point: cancelled refunds leave the client transaction and use
 * the trusted callable that can enforce the complete fresh money ceiling. */
export async function registerOrderPayment(
  payment: OrderPayment,
  inherited?: { method: "cash" | "transfer"; date: string },
): Promise<OrderPaymentsResult> {
  try {
    return await registerOrderPaymentTx(payment, inherited);
  } catch (error) {
    if (!(error instanceof CancelledRefundRequiresTrustedPathError)) throw error;
    await refundCancelledOrderTrusted({
      storeId: payment.storeId,
      orderId: payment.orderId,
      paymentId: payment.id,
      amountCents: -signedAmountCents(payment.amount),
      method: payment.method as "cash" | "transfer",
      date: payment.date ?? "",
      note: payment.note ?? "",
    });
    return fetchOrderPayments(payment.orderId);
  }
}

/**
 * #455 r5: register the legacy deposit's DATE and METHOD without a new cobro.
 * The "anticipo total al crear" order has nothing left to collect, so no
 * future payment would ever date that money — and the monthly close needs the
 * date to answer "¿cuánto entró de verdad?". Creates the inherited_deposit
 * receipt (operator-supplied date/method, estimated when she does not
 * remember — PO 2026-11-03) and adds it to the payment accumulator exactly
 * once. Existing cobros stay in the accumulator; this receipt adds only the
 * previously unmaterialized deposit. The rules constrain the transaction to
 * preserve the deposit and lastPaymentId and bump the revision once.
 */
export async function materializeInheritedDepositTx(params: {
  orderId: string;
  storeId: string;
  input: { method: "cash" | "transfer"; date: string };
  by: string;
}): Promise<{ order: Order }> {
  const { db } = getFirebase();
  const { orderId, storeId, input, by } = params;
  const orderRef = doc(db, "orders", orderId);
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists()) throw new Error("No se encontró el pedido.");
    const data = snap.data() as Record<string, unknown>;
    if ((data.storeId ?? "") !== storeId) throw new Error("El pedido pertenece a otra tienda.");
    // #563: a converted order is history — this transaction is closed for it.
    assertOrderNotConverted(data);
    const order = migrateOrder({ ...data, id: orderId });
    if (data.inheritedDepositMaterialized === true) throw new Error("El anticipo ya está registrado.");
    const hasAccumulator = Object.prototype.hasOwnProperty.call(data, "paymentsReceivedCents");
    const previousReceivedCents = hasAccumulator ? data.paymentsReceivedCents : 0;
    if (typeof previousReceivedCents !== "number" || !Number.isSafeInteger(previousReceivedCents) || previousReceivedCents < 0) {
      throw new Error("Los cobros del pedido no tienen una precisión válida. Revisa el pedido antes de continuar.");
    }
    if (previousReceivedCents > 0 && effectiveOrderStatus(order) !== "cancelled") {
      throw new Error("El anticipo pendiente debe registrarse junto con el siguiente cobro.");
    }
    const inheritedRef = doc(db, "orders", orderId, "payments", INHERITED_DEPOSIT_PAYMENT_ID);
    const inheritedSnap = await tx.get(inheritedRef);
    if (inheritedSnap.exists()) throw new Error("El anticipo ya está registrado.");
    const deposit = typeof data.deposit === "number" && Number.isFinite(data.deposit) ? data.deposit : 0;
    // inheritedDepositRecord validates the method/date with Spanish errors and
    // returns null when there is nothing to register.
    const record = inheritedDepositRecord(orderId, storeId, deposit, by, input);
    if (!record) throw new Error("Este pedido no tiene un anticipo pendiente de registrar.");
    const depositCents = signedAmountCents(record.amount);
    const receivedCents = previousReceivedCents + depositCents;
    if (!Number.isSafeInteger(receivedCents)) {
      throw new Error("El total de cobros excede la precisión admitida.");
    }
    tx.set(inheritedRef, stripUndefined({ ...record, amountCents: depositCents }) as Record<string, unknown>);
    tx.update(orderRef, {
      paymentsReceivedCents: increment(depositCents),
      inheritedDepositMaterialized: true,
      paymentsRevision: increment(1),
      updatedAt: new Date().toISOString(),
    });
  });
  const fresh = await getDoc(orderRef);
  return { order: migrateOrder({ ...(fresh.data() as Record<string, unknown>), id: orderId }) };
}

/**
 * #189/#380: apply ONE planned compensation between two orders of the same
 * clienta and store. The write is the TRUSTED applyCredit callable — the
 * rules deny every client write to the credit fields, and the callable
 * re-validates the planned amount against the FRESH docs inside its own
 * transaction (same clienta, nobody cancelled, real surplus ≥ amount, real
 * pending ≥ amount), then writes the full pair — destination accumulator +
 * immutable ledger entry, origin `creditConsumedCents` mirror, revision
 * bumps — atomically. Idempotent on the entry id: a retry that finds it
 * already persisted returns success without applying twice. A stale plan
 * (concurrent cobro, edited total) aborts with the historical "cambió
 * mientras se aplicaba" wording so callers treat it as the expected
 * concurrency it is; the listener round-trip replans. The callable stamps
 * `at`/`by` itself — the planned entry's values ride along unused. */
export async function applyCustomerCreditTx(params: {
  entry: OrderCreditLedgerEntry;
  /** Destination order: the pending balance being compensated. */
  orderId: string;
  storeId: string;
}): Promise<void> {
  const { entry, orderId, storeId } = params;
  if (entry.kind !== "application" || !Number.isSafeInteger(entry.amountCents) || entry.amountCents <= 0) {
    throw new Error("La compensación a aplicar no es válida.");
  }
  await applyCreditTrusted({
    storeId,
    fromOrderId: entry.fromOrderId,
    toOrderId: orderId,
    amountCents: entry.amountCents,
    intentId: entry.id,
  });
}

/**
 * #189/#380: restitute the credit a CANCELLED order had consumed (PO decision
 * 2026-11-05), or the credit a to-be-deleted order consumed (deletion keeps
 * the origin's mirror honest). The write is the TRUSTED releaseCredit
 * callable: net by origin from this order's own ledger, capped per origin by
 * its REAL committed mirror (drift stays conservative — a release can never
 * drive `creditConsumedCents` negative), release entries appended as
 * evidence, revision bumps included. Idempotent: re-running after a
 * successful release finds net zero and writes nothing. The callable stamps
 * the authenticated operator; `by` is kept for call-site compatibility only.
 */
export async function releaseCustomerCreditTx(params: {
  orderId: string;
  storeId: string;
  by: string;
  /** "cancellation" (default): only a cancelled order restitutes — the PO
   * rule, checked against the fresh doc before calling. "deletion": the
   * order is about to be deleted; its consumed credit is restituted so the
   * origin's mirror never overstates consumption. */
  reason?: "cancellation" | "deletion";
}): Promise<number> {
  const { db } = getFirebase();
  const { orderId, storeId, reason = "cancellation" } = params;
  if (reason === "cancellation") {
    const snap = await getDoc(doc(db, "orders", orderId));
    if (!snap.exists()) return 0;
    const data = snap.data() as Record<string, unknown>;
    if ((data.storeId ?? "") !== storeId || data.orderStatus !== "cancelled") return 0;
  }
  const result = await releaseCreditTrusted({
    storeId,
    orderId,
    intentId: `${reason}_${orderId}`,
    idPrefix: "release_",
  });
  return result.released;
}

/**
 * #363: the order doc's CURRENT revision, or null when gone. The deletion flow
 * re-reads it after a credit release — the release bumps `revision` (fail-closed
 * for stale editors), and that own bump must not read as a foreign edit.
 */
export async function getOrderFreshRevision(orderId: string): Promise<number | null> {
  const { db } = getFirebase();
  const snap = await getDoc(doc(db, "orders", orderId));
  if (!snap.exists()) return null;
  const revision = snap.data().revision;
  return typeof revision === "number" && Number.isSafeInteger(revision) ? revision : null;
}

/** #886 inc.2: the saved order truth straight from the server, canonical
 * v2 — the trusted-callable flows (incident events, delivery reconciliations)
 * land THIS in state, never the caller's possibly stale session copy. */
export async function readOrderFresh(orderId: string): Promise<Order> {
  const { db } = getFirebase();
  const snap = await getDocFromServer(doc(db, "orders", orderId));
  if (!snap.exists()) throw new Error("No se encontró el pedido.");
  return migrateOrder({ ...snap.data(), id: orderId });
}

/** Release the canonical reservation and delete the matching revision atomically. */
export async function deleteOrderWithStockTx(
  _user: AppUser,
  orderId: string,
  expectedRevision: number
): Promise<StockAdjustment[] & { variantStock?: Array<{ productId: string; variants: ProductVariant[] }> }> {
  const { db } = getFirebase();
  const orderRef = doc(db, "orders", orderId);
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists()) return [];
    // #203: an order with a confirmed incident still holding quarantined
    // pieces cannot be deleted — the quarantine release lives on this ficha
    // (deleting it would orphan quantityQuarantined forever; review #212 F5).
    const orderIncidents = migrateOrder({ ...snap.data(), id: orderId }).incidents ?? [];
    if (orderIncidents.some((incident) => {
      // repaired keeps the piece held (not released): it must still block.
      const quarantined = (incident.events ?? []).some((event) => event.kind === "confirmed")
        && !(incident.events ?? []).some((event) => event.kind === "provider_replacement" || event.kind === "returned_to_sale" || event.kind === "written_off");
      return quarantined;
    })) {
      throw new Error("El pedido tiene una incidencia con pieza retenida. Líbrala (autorizar venta, baja o reemplazo del proveedor) antes de borrar el pedido.");
    }
    // #563: a converted order backs the point of sale's entries and cuts —
    // deleting it would strand that evidence. Same Spanish explanation the
    // rules denial would lack.
    assertOrderNotConverted(snap.data() as Record<string, unknown>);
    const previous = migrateOrder({ ...snap.data(), id: orderId });
    if ((previous.revision ?? 0) !== expectedRevision) throw new StaleOrderError();
    // A zero accumulator can still have payments and offsetting adjustments.
    // Deleting the parent would orphan immutable evidence and retained stock.
    const data = snap.data();
    if (previous.installmentsReservedAt || "paymentsReceivedCents" in data || data.inheritedDepositMaterialized === true) {
      throw new OrderEvidenceDeletionError();
    }
    // #363 (menor): deliveries evidence must fail with the Spanish error here,
    // not with a raw PERMISSION_DENIED from the rules below. It runs BEFORE the
    // credit guard (#378 review H2): deliveries block deletion FOREVER, so
    // promising a credit-release path when deliveries also block would send
    // the operator to cancel an order for nothing.
    if (Array.isArray(data.deliveries) && data.deliveries.length > 0) {
      throw new OrderEvidenceDeletionError();
    }
    // #363: OUTSTANDING credit blocks deletion, judged on the FRESH doc (the
    // local state can lag an in-flight compensation and skip the pre-release).
    // Each side gets the exit that actually works (#378 review H2):
    // - creditApplied > 0 (this order USED her credit): cancelling THIS order
    //   restitutes it (releaseCustomerCreditTx reads this doc's own ledger).
    // - creditConsumed > 0 (this order BACKS credit a sister already applied):
    //   only restituting from THAT sister order clears this mirror — cancelling
    //   this one does nothing. A fully released order (both zero) deletes
    //   normally. Negative/corrupt accumulators clamp to 0 like the incident
    //   transactions do (rules still deny them).
    const applied = typeof data.creditAppliedCents === "number" && Number.isSafeInteger(data.creditAppliedCents)
      ? Math.max(0, data.creditAppliedCents) : 0;
    const consumed = typeof data.creditConsumedCents === "number" && Number.isSafeInteger(data.creditConsumedCents)
      ? Math.max(0, data.creditConsumedCents) : 0;
    if (applied > 0) {
      throw new Error("Este pedido usó saldo a favor de la clienta. Cancela el pedido para restituirlo y luego bórralo.");
    }
    if (consumed > 0) {
      throw new Error("Este pedido respalda un saldo a favor que otro pedido de la clienta ya usó. Restitúyelo desde ese otro pedido (cancelándolo) antes de borrar este.");
    }
    const cancelled = { ...previous, orderStatus: "cancelled" as const };
    const deltas = reservationDeltasForOrderChange(previous, cancelled);
    // #124: deleting releases COLOR shelves too — the same delta model, or
    // the exact-color pieces would never return to their shelf.
    const variantDeltas = variantReservationDeltasForOrderChange(previous, cancelled);
    // #461: cancelling returns each combination's still-pending pieces to
    // THEIR exact shelf.
    const combinationDeltas = combinationReservationDeltasForOrderChange(previous, cancelled);
    const canonical = new Map<string, number | undefined>();
    for (const productId of deltas.keys()) {
      const product = await tx.get(doc(db, "products", productId));
      if (product.exists() && product.data().storeId !== previous.storeId) throw new Error("El producto pertenece a otra tienda.");
      canonical.set(productId, product.exists() ? product.data().quantityOnHand as number | undefined : undefined);
    }
    const { updates } = applyRelativeDeltas(canonical, deltas);
    const at = new Date().toISOString();
    const variantWrites = new Map<string, ProductVariant[]>();
    const releases = new Map<string, number>();
    for (const vDelta of variantDeltas.values()) {
      const product = await tx.get(doc(db, "products", vDelta.productId));
      if (!product.exists()) continue;
      const data = product.data();
      if (data.storeId !== previous.storeId) throw new Error("El producto pertenece a otra tienda.");
      const variants = data.variants as Product["variants"];
      const variant = variants?.find((v) => v.id === vDelta.variantId);
      if (!variant) {
        // Vanished color: return the real pieces to the design-level shelf.
        releases.set(vDelta.productId, (releases.get(vDelta.productId) ?? 0) + vDelta.delta);
        continue;
      }
      // #461: a color that sells by size has no sellable color-level shelf.
      if (variantHasSizes(variant)) {
        vDelta.delta = routeColorLevelDelta({
          previous, next: cancelled, vDelta, combinationDeltas,
          productName: (data.name as string | undefined) ?? "Esta pieza",
        });
        if (vDelta.delta === 0) continue;
      }
      const working = (variantWrites.get(vDelta.productId) ?? variants!) as ProductVariant[];
      const nextVariants = applyVariantDelta({ variants: working }, vDelta.variantId, vDelta.delta, at);
      if (nextVariants) variantWrites.set(vDelta.productId, nextVariants);
    }
    for (const cDelta of combinationDeltas.values()) {
      const product = await tx.get(doc(db, "products", cDelta.productId));
      if (!product.exists()) continue;
      const data = product.data();
      if (data.storeId !== previous.storeId) throw new Error("El producto pertenece a otra tienda.");
      const variants = data.variants as Product["variants"];
      const variant = variants?.find((v) => v.id === cDelta.variantId);
      const size = variant?.sizes?.find((sz) => sz.id === cDelta.sizeId);
      if (!variant) {
        // Vanished color: the real pieces return to the design shelf.
        releases.set(cDelta.productId, (releases.get(cDelta.productId) ?? 0) + cDelta.delta);
        continue;
      }
      if (!size) {
        // Vanished talla, color still there: back to the color «sin talla» (visible).
        const working = (variantWrites.get(cDelta.productId) ?? variants!) as ProductVariant[];
        const nextVariants = applyVariantDelta({ variants: working }, cDelta.variantId, cDelta.delta, at);
        if (nextVariants) variantWrites.set(cDelta.productId, nextVariants);
        continue;
      }
      const working = (variantWrites.get(cDelta.productId) ?? variants!) as ProductVariant[];
      const nextSizes = applyCombinationDelta({ variants: working }, cDelta.variantId, cDelta.sizeId, cDelta.delta, at);
      if (nextSizes) variantWrites.set(cDelta.productId, nextSizes);
    }
    const finalUpdates = [...updates];
    for (const [productId, release] of releases) {
      const target = finalUpdates.find((u) => u.productId === productId);
      if (target) target.quantityOnHand += release;
      else {
        const releaseSnap = await tx.get(doc(db, "products", productId));
        const data = (releaseSnap.data() ?? {}) as Record<string, unknown>;
        const current = typeof data.quantityOnHand === "number" ? (data.quantityOnHand as number) : 0;
        finalUpdates.push({ productId, quantityOnHand: current + release });
      }
    }
    for (const update of finalUpdates) tx.update(doc(db, "products", update.productId), { quantityOnHand: update.quantityOnHand, updatedAt: at });
    for (const [productId, variants] of variantWrites) tx.update(doc(db, "products", productId), { variants, updatedAt: at });
    tx.delete(orderRef);
    const variantStock = [...variantWrites.entries()].map(([productId, variants]) => ({ productId, variants: variants as ProductVariant[] }));
    return Object.assign(finalUpdates, variantStock.length > 0 ? { variantStock } : {});
  });
}

// --- Public catalog projection (3-doc model) ---
//
// Anonymous visitors read THREE projection collections, each carrying ONLY
// public-safe fields (private data — cost, profit, notes, inventory, membership
// — is never written here, so the model is leak-proof by construction):
//
//   publicStores/{slug}    identity + storefront content + contact (1 read)
//   publicCatalogs/{slug}  active categories + lightweight product summaries
//                          powering the grid (1 read) — the storefront visit is
//                          these two reads total.
//   publicProducts/{storeId}__{productSlug}  full single-product detail (+1 read
//                          when a visitor opens a piece).
//
// Product doc ids encode store+slug so the public product route can resolve a
// piece without a scan, and so a rename never strands a public doc.

/** Thrown when a slug is already claimed by another store. */
export class SlugTakenError extends Error {
  constructor(public slug: string) {
    super(`El identificador "${slug}" ya está en uso.`);
    this.name = "SlugTakenError";
  }
}

/**
 * Atomically claim a slug for a store. Uses create-only semantics inside a
 * transaction: if `slugs/{slug}` already exists for a DIFFERENT store, the
 * claim fails with SlugTakenError. Same store re-claiming its own slug is a
 * no-op (idempotent).
 */
export async function claimSlug(slug: string, storeId: string): Promise<void> {
  const { db } = getFirebase();
  await runTransaction(db, async (tx) => {
    const ref = doc(db, "slugs", slug);
    const existing = await tx.get(ref);
    if (existing.exists()) {
      const owner = existing.data()?.storeId as string | undefined;
      if (owner && owner !== storeId) throw new SlugTakenError(slug);
      return; // same store already owns it
    }
    const uid = getFirebase().auth.currentUser?.uid;
    if (!uid) throw new Error("Debes iniciar sesión para reservar un identificador.");
    tx.set(ref, { storeId, ownerUid: uid, claimedAt: Date.now() });
  });
}

/** Release a slug reservation (on rename/delete). */
export async function releaseSlug(slug: string): Promise<void> {
  const { db } = getFirebase();
  await deleteDoc(doc(db, "slugs", slug)).catch(() => {});
}

/** receivePurchase already done — NOT an error (idempotency signal). */
export class PurchaseAlreadyReceived extends Error {
  constructor() {
    super("La compra ya fue recibida.");
  }
}

/**
 * Atomically receive a purchase into inventory: products get stock and the
 * selected cost policy; legacy is weighted, new journeys use acquisition cost.
 * The purchase gets status "received" + receivedAt — all in ONE
 * Firestore commit. Idempotency guards, checked INSIDE the transaction:
 *   - `receivedAt` already set → already received through the lifecycle
 *   - `status === undefined` → legacy purchase whose stock was applied on save
 * V1 does NOT apply sale-price edits here: a direct products write would skip
 * the public-catalog republish that upsertProduct performs, so prices stay
 * untouched (editable later from the product form).
 */
export async function receivePurchaseTx(purchaseId: string): Promise<ReturnType<typeof purchaseInventoryUpdates>> {
  const { db } = getFirebase();
  // Pre-validate OUTSIDE the transaction: errors thrown inside runTransaction
  // reach the caller with an emptied message on the emulator, so the UI toast
  // would lose the reason. The transaction re-validates canonically below.
  {
    const snap = await getDoc(doc(db, "purchases", purchaseId));
    if (!snap.exists()) throw new Error("No se encontró la compra.");
    const purchase = snap.data() as Purchase;
    if (purchase.receivedAt != null || purchase.status === undefined) throw new PurchaseAlreadyReceived();
    if (purchase.costingMethod === "latest_purchase" && recalcPurchaseStatus(purchase) !== "ready") {
      throw new Error("Revisa los productos y los totales de cada ticket antes de recibir.");
    }
    for (const supplierId of new Set((purchase.tickets ?? []).map((ticket) => ticket.supplierId).filter((id): id is string => !!id))) {
      let supplier;
      try { supplier = await getDoc(doc(db, "suppliers", supplierId)); }
      catch { throw new Error("No se pudo consultar uno de los proveedores de esta tienda."); }
      if (!supplier.exists() || supplier.data().storeId !== purchase.storeId) throw new Error("Uno de los proveedores no pertenece a esta tienda.");
    }
    for (const line of purchase.lines) {
      if (!line.productId) throw new Error("Hay líneas sin producto vinculado.");
      let pSnap;
      try {
        pSnap = await getDoc(doc(db, "products", line.productId));
      } catch {
        // Reading a MISSING doc fails the isMember(resource.data...) rule with
        // a raw evaluation error — indistinguishable from a denial, and for the
        // operator it means the same thing: the product isn't there.
        throw new Error(`No se encontró el producto de la línea "${line.name}".`);
      }
      if (!pSnap.exists()) throw new Error(`No se encontró el producto de la línea "${line.name}".`);
      if ((pSnap.data() as Product).storeId !== purchase.storeId) {
        throw new Error(`El producto de la línea "${line.name}" pertenece a otra tienda.`);
      }
    }
  }
  return runTransaction(db, async (tx) => {
    const purchaseRef = doc(db, "purchases", purchaseId);
    const snap = await tx.get(purchaseRef);
    if (!snap.exists()) throw new Error("No se encontró la compra.");
    const purchase = snap.data() as Purchase;
    if (purchase.receivedAt != null || purchase.status === undefined) {
      throw new PurchaseAlreadyReceived();
    }
    const at = new Date().toISOString();
    for (const supplierId of new Set((purchase.tickets ?? []).map((ticket) => ticket.supplierId).filter((id): id is string => !!id))) {
      const supplier = await tx.get(doc(db, "suppliers", supplierId));
      if (!supplier.exists() || supplier.data().storeId !== purchase.storeId) throw new Error("Uno de los proveedores no pertenece a esta tienda.");
    }
    const productRefs = new Map<string, ReturnType<typeof doc>>();
    const productDocs = new Map<string, Product>();
    for (const line of purchase.lines) {
      if (!line.productId) throw new Error("Hay líneas sin producto vinculado.");
      if (productRefs.has(line.productId)) continue;
      const ref = doc(db, "products", line.productId);
      productRefs.set(line.productId, ref);
      const snapP = await tx.get(ref);
      if (!snapP.exists()) throw new Error(`No se encontró el producto de la línea "${line.name}".`);
      // Entity writes omit the id field; use the canonical document identity
      // so applyPurchaseLines can match this product to its purchase lines.
      const product = { ...snapP.data(), id: snapP.id } as Product;
      if (product.storeId !== purchase.storeId) {
        throw new Error(`El producto de la línea "${line.name}" pertenece a otra tienda.`);
      }
      productDocs.set(line.productId, product);
    }
    const result = purchaseInventoryUpdates([...productDocs.values()], purchase);
    for (const [productId, update] of result.stockUpdates) {
      const previous = productDocs.get(productId);
      tx.update(productRefs.get(productId)!, {
        quantityOnHand: update.quantityOnHand,
        cost: update.cost,
        updatedAt: at,
        // #353 (UX review): a manual «Agotado» mark is stale when the shelf
        // was EMPTY and the reception restocks it — clear it in the SAME
        // commit so the public catalog stops showing sold out. A deliberate
        // pause (sold_out WITH stock) and every other availability choice
        // stand: mechanical work is removed, not human decisions.
        ...(update.quantityOnHand > 0
          && (previous?.quantityOnHand ?? 0) === 0
          && previous?.availability === "sold_out"
          ? { availability: "available" as const }
          : {}),
      });
    }
    // #124 (decisión 2): color lines adjust their own shelf and cost — one
    // commit with the rest of the reception, the variants array atomically
    // replacing the doc's (re-read canonically above).
    if (result.variantUpdates) {
      for (const [productId, update] of result.variantUpdates) {
        const previous = productDocs.get(productId);
        const total = totalStock({ variants: update.variants, quantityOnHand: 0 });
        // #372: totalStock returns NULL when no color tracks a shelf — for
        // the sold-out clearing decision that is the same "no pieces" as 0
        // (normalize like the product-level branch does with ?? 0). Without
        // this, a manual «Agotado» on an untracked-color design survived its
        // own restock and the public catalog kept showing sold out.
        const previousTotal = previous ? totalStock(previous) : null;
        tx.update(productRefs.get(productId)!, {
          variants: update.variants,
          updatedAt: at,
          ...((total ?? 0) > 0
            && (previousTotal ?? 0) === 0
            && previous?.availability === "sold_out"
            ? { availability: "available" as const }
            : {}),
        });
      }
    }
    tx.update(purchaseRef, {
      status: "received", receivedAt: at, updatedAt: at,
      ...(result.costAllocations ? { costAllocations: result.costAllocations } : {}),
    });
    return result;
  });
}

/**
 * Append ONE post-reception expense adjustment to a received journey purchase
 * (FER-02, #126). Append-only evidence: the update touches exactly
 * `saleCostAdjustments` + `updatedAt` — the fields the security rules allow on
 * received evidence. Sale categories get their exact per-piece allocation;
 * nothing here changes stock, product costs, tickets or the original
 * costAllocations. Returns the canonical updated purchase for app state.
 */
export async function appendPurchaseExpenseTx(
  purchaseId: string,
  expense: PurchaseExpense
): Promise<Purchase> {
  const { db } = getFirebase();
  const purchaseRef = doc(db, "purchases", purchaseId);
  const snap = await getDoc(purchaseRef);
  if (!snap.exists()) throw new Error("No se encontró la compra.");
  const purchase = snap.data() as Purchase;
  if (effectivePurchaseStatus(purchase) !== "received" || purchase.receivedAt == null) {
    throw new Error("Solo se pueden agregar gastos a compras ya recibidas.");
  }
  if (purchase.costingMethod !== "latest_purchase") {
    throw new Error("Esta compra no admite gastos posteriores a su recepción.");
  }
  const at = new Date().toISOString();
  // May throw a Spanish validation error (amount, identity) before any write.
  const entry = purchaseExpenseAdjustment({ ...purchase, id: snap.id }, expense, at);
  return runTransaction(db, async (tx) => {
    const txSnap = await tx.get(purchaseRef);
    if (!txSnap.exists()) throw new Error("No se encontró la compra.");
    const current = txSnap.data() as Purchase;
    if (effectivePurchaseStatus(current) !== "received" || current.costingMethod !== "latest_purchase") {
      throw new Error("Esta compra ya no admite gastos posteriores.");
    }
    const saleCostAdjustments = [...(current.saleCostAdjustments ?? []), entry];
    tx.update(purchaseRef, { saleCostAdjustments, updatedAt: at });
    // Canonical document for the in-memory state (entity writes omit the id).
    return { ...current, id: txSnap.id, saleCostAdjustments, updatedAt: at };
  });
}

/**
 * Bulk-create private draft products and save the purchase that links them in
 * ONE writeBatch (max 499 products + the purchase). Any failure leaves
 * everything untouched. No public projection is written (products are private
 * drafts; publishing is a later, explicit act).
 */
export async function createDraftProductsForPurchaseTx(
  products: Product[],
  purchase: Purchase
): Promise<void> {
  if (products.length > 499) {
    throw new Error("Son demasiados productos para un solo lote (máximo 499).");
  }
  const { db } = getFirebase();
  const batch = writeBatch(db);
  for (const product of products) {
    const { id, ...data } = product;
    batch.set(doc(db, "products", id), stripUndefined(data) as Record<string, unknown>, { merge: true });
  }
  const { id: purchaseId, ...purchaseData } = purchase;
  batch.set(doc(db, "purchases", purchaseId), stripUndefined(purchaseData) as Record<string, unknown>, { merge: true });
  await batch.commit();
}

/** Public product doc id: storeId + product slug (stable across renames). */
export function publicProductId(storeId: string, productSlug: string): string {
  return `${storeId}__${productSlug}`;
}

/** Versioned detail id used by full publications until their manifest activates. */
export function publicProductVersionId(storeId: string, productSlug: string, version: string): string {
  return `${publicProductId(storeId, productSlug)}__${version}`;
}

/** Primary gallery image URL (first isPrimary, else first image), for the grid. */
function primaryImage(product: Product): string | null {
  const imgs = product.images;
  if (imgs && imgs.length > 0) {
    const primary = imgs.find((i) => i.isPrimary) ?? imgs[0];
    return primary.url ?? null;
  }
  return product.imageUrl ?? null;
}

/** Coarse stock signal for the public catalog: NEVER an exact count. */
/** #461: one combination's PUBLIC signal — same coarse rules as a color's,
 * with the color's lowStockAt as the informative threshold. */
function sizePublicStockSignal(s: VariantSize, lowStockAt?: number): "agotado" | "pocas" | "disponible" {
  const qty = s.quantityOnHand;
  if (typeof qty !== "number") return "disponible";
  if (qty <= 0) return "agotado";
  if (typeof lowStockAt === "number" && qty <= lowStockAt) return "pocas";
  return "disponible";
}

/** #124: one color's PUBLIC signal — coarse like the design-level one
 * (never a count), derived from the variant's own shelf. #461: a color that
 * sells by size derives from ITS combinations (each one its own shelf). */
function variantPublicStockSignal(v: ProductVariant): "agotado" | "pocas" | "disponible" {
  if (variantHasSizes(v)) {
    if (v.sizes!.some((s) => typeof s.quantityOnHand !== "number")) return "disponible"; // untracked ≠ zero
    const sellable = v.sizes!.filter((s) => (s.quantityOnHand ?? 0) > 0);
    if (!sellable.length) return "agotado";
    if (sellable.every((s) => sizePublicStockSignal(s, v.lowStockAt) === "pocas")) return "pocas";
    return "disponible";
  }
  const qty = v.quantityOnHand;
  if (typeof qty !== "number") return "disponible";
  if (qty <= 0) return "agotado";
  if (typeof v.lowStockAt === "number" && qty <= v.lowStockAt) return "pocas";
  return "disponible";
}

/** #124: the public color list of a design — one product, N colors, each with
 * its photo; NEVER per-color counts or costs (same policy as the rest of the
 * projection). #461: colors that sell by size carry their public sizes too. */
function publicVariants(product: Product, pricing?: PublicPricingSource) {
  if (!isVariantProduct(product)) return undefined;
  return product.variants!.map((v) => ({
    id: v.id,
    color: v.color,
    imageUrl: v.photos?.find((photo) => photo.isPrimary)?.url ?? v.photos?.[0]?.url ?? null,
    stockSignal: variantPublicStockSignal(v),
    ...(pricing?.priceTiers
      ? (() => {
          const prices = Object.fromEntries(
            tiersForStore(pricing)
              .map((tier) => [tier.id, variantEffectivePrice(v, tier.id, product)] as const)
              .filter((entry): entry is readonly [string, number] => typeof entry[1] === "number")
          );
          return Object.keys(prices).length ? { prices } : {};
        })()
      : {}),
    ...(variantHasSizes(v)
      ? { sizes: v.sizes!.map((s) => ({ id: s.id, size: s.size, stockSignal: sizePublicStockSignal(s, v.lowStockAt) })) }
      : {}),
  }));
}

export function publicStockSignal(p: Product): "agotado" | "pocas" | "disponible" {
  // Each color is a separate shelf: a shortage cannot consume sellable
  // pieces of another color. Only this PUBLIC coarse signal uses the positive
  // shelves; canonical quantities and private shortage math stay untouched.
  // #461: a color's shelf is the per-combination sum when sizes exist
  // (variantStock) — the color's own quantityOnHand is derived and absent.
  const colors = isVariantProduct(p) ? p.variants! : undefined;
  if (colors?.some((v) => variantHasSizes(v)
    ? v.sizes!.some((size) => typeof size.quantityOnHand !== "number")
    : variantStock(v) === null)) return "disponible";
  const qty = colors
    ? colors.reduce((sum, v) => sum + (variantHasSizes(v)
      ? v.sizes!.reduce((sizeSum, size) => sizeSum + Math.max(0, size.quantityOnHand ?? 0), 0)
      : Math.max(0, variantStock(v) ?? 0)), 0)
    : p.quantityOnHand;
  if (typeof qty !== "number") return "disponible"; // on-demand / not tracked
  if (qty <= 0) return "agotado";
  if (typeof p.lowStockAt === "number" && qty <= p.lowStockAt) return "pocas";
  if (colors && colors.filter((v) => (variantStock(v) ?? 0) > 0).every((v) => variantPublicStockSignal(v) === "pocas")) return "pocas";
  return "disponible";
}

/** Prices per VISIBLE tier (owner decision 2026-08-29: the tier map is public;
 *  cost is not). Undefined for stores/projections without a tier map. */
function publicPricesByTier(
  product: Product,
  store?: Pick<Store, "priceTiers" | "defaultTierId">
): Record<string, number> | undefined {
  // No own tier map → no per-tier prices (review F3): tiersForStore's canonical
  // fallback must not leak a prices map for stores that declare none.
  if (!store?.priceTiers || !product.prices) return undefined;
  const prices: Record<string, number> = {};
  for (const t of tiersForStore(store)) {
    const values = product.variants?.length
      ? product.variants.map((variant) => variantEffectivePrice(variant, t.id, product))
      : [product.prices[t.id]];
    const available = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0);
    if (available.length) prices[t.id] = Math.min(...available);
  }
  return Object.keys(prices).length ? prices : undefined;
}

type PublicPricingSource = Pick<Store, "priceTiers" | "defaultTierId"> & Partial<Pick<Store, "type">>;

/** Public storefront projection: identity + storefront content + contact + tiers. */
export function projectPublicStore(store: Store) {
  const sf = store.storefront;
  return {
    storeId: store.id,
    name: store.name,
    slug: store.slug,
    type: store.type,
    whatsappPhone: store.whatsappPhone ?? null,
    // Undefined-stripped and ""-deleted via the shared write shape: local
    // state can carry undefineds (setDoc rejects them outright) and a cleared
    // slot must end up ABSENT here too, exactly like the editor batch (#332).
    storefront: sf ? storefrontForWrite(sf, "replace") : null,
    // Visible tiers with their (informative) minimums; null for stores that
    // never set tiers so stale clients fall back to the single price.
    priceTiers: store.priceTiers
      ? tiersForStore(store).map((t) => ({
          id: t.id,
          label: t.label,
          order: t.order,
          ...(t.minPieces != null ? { minPieces: t.minPieces } : {}),
          ...(t.minAmount != null ? { minAmount: t.minAmount } : {}),
        }))
      : null,
    // Only stores with their own tier map advertise a default; legacy stores
    // keep null so clients fall back to the single resolved price.
    defaultTierId: store.priceTiers ? (defaultTier(store)?.id ?? null) : null,
  };
}

/**
 * Lightweight product summary for the grid (lives inside publicCatalogs). No
 * private fields. Exposes a SINGLE resolved `price` (the store's default tier
 * for inventory stores) — never the full tier map or private prices.
 */
export function projectPublicProductSummary(
  product: Product,
  storeSlug: string,
  pricing?: PublicPricingSource
) {
  const summary: Record<string, unknown> = {
    storeSlug,
    storeId: product.storeId,
    productSlug: product.slug ?? null,
    name: product.name,
    sku: product.sku ?? null, // public (Clave); the cart line needs it for the WhatsApp order
    publicDescription: product.publicDescription ?? null,
    // #547 (PO opción C, 1-dic): the summary carries ONLY the principal image
    // — the gallery lives in the detail doc, which the storefront already
    // fetches when a piece opens. Cards and the hero read imageUrl (with the
    // summary-images path kept as a legacy fallback for older projections).
    imageUrl: primaryImage(product),
    availability: publicAvailabilityValue({ availability: product.availability, stockSignal: publicStockSignal(product) }, pricing?.type),
    finish: product.finish ?? null,
    isFeatured: product.isFeatured ?? false,
    isNew: product.isNew ?? false,
    canInquire: product.canInquire ?? false,
    categoryIds: product.categoryIds ?? [],
    sortOrder: product.sortOrder ?? 0,
    stockSignal: publicStockSignal(product),
  };
  const variants = publicVariants(product, pricing);
  if (variants) summary.variants = variants;
  const resolved = publicPrice(product, pricing?.defaultTierId);
  if (typeof resolved === "number") summary.price = resolved;
  const prices = publicPricesByTier(product, pricing);
  if (prices) summary.prices = prices;
  return summary;
}

/**
 * Full public product detail (publicProducts/{storeId}__{slug}). Includes the
 * gallery, material/finish/dimensions/care, categories, and price — never cost,
 * wholesale/reseller, notes, or inventory counts.
 */
export function projectPublicProductDetail(
  product: Product,
  storeSlug: string,
  categories: Category[],
  pricing?: PublicPricingSource
) {
  const named = (product.categoryIds ?? [])
    .map((id) => categories.find((c) => c.id === id))
    .filter((c): c is Category => !!c)
    .map((c) => ({ id: c.id, name: c.name, slug: c.slug }));

  const detail: Record<string, unknown> = {
    storeId: product.storeId,
    storeSlug,
    productSlug: product.slug ?? null,
    name: product.name,
    sku: product.sku ?? product.id,
    publicDescription: product.publicDescription ?? null,
    images: (product.images ?? []).map((i) => ({
      url: i.url,
      alt: i.alt ?? null,
      width: i.width ?? null,
      height: i.height ?? null,
      isPrimary: i.isPrimary,
    })),
    material: product.material ?? null,
    finish: product.finish ?? null,
    dimensions: product.dimensions ?? null,
    care: product.care ?? null,
    availability: publicAvailabilityValue({ availability: product.availability, stockSignal: publicStockSignal(product) }, pricing?.type),
    canInquire: product.canInquire ?? false,
    isFeatured: product.isFeatured ?? false,
    isNew: product.isNew ?? false,
    categories: named,
    stockSignal: publicStockSignal(product),
  };
  const variants = publicVariants(product, pricing);
  if (variants) detail.variants = variants;
  const resolved = publicPrice(product, pricing?.defaultTierId);
  if (typeof resolved === "number") detail.price = resolved;
  const prices = publicPricesByTier(product, pricing);
  if (prices) detail.prices = prices;
  return detail;
}

export function isPublished(p: Product): boolean {
  if (!p.slug) return false; // sin slug no hay doc público direccionable: card muerta
  return p.status ? p.status === "published" : p.isPublic;
}

/**
 * Rebuild the full public projection for one store: publicStores, publicCatalogs
 * (active categories + published product summaries), and a publicProducts detail
 * doc per published product. Prunes stale publicProducts no longer published.
 * Idempotent.
 */
/**
 * Pure builder for the publicCatalogs/{slug} doc: active categories + published
 * product summaries. Extracted from projectPublicForStore so the targeted
 * stock-signal republish (#229) reuses the exact same shape.
 */
export function buildPublicCatalogDoc(
  store: Store,
  products: Product[],
  categories: Category[]
): Record<string, unknown> {
  const published = products
    .filter((p) => p.storeId === store.id && isPublished(p))
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
  const activeCats = categories
    .filter((c) => c.storeId === store.id && c.active)
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((c) => ({
      id: c.id,
      name: c.name,
      slug: c.slug,
      description: c.description ?? null,
      imageUrl: c.imageUrl ?? null,
      sortOrder: c.sortOrder,
    }));
  return {
    storeSlug: store.slug,
    storeId: store.id, // anonymous product route resolves the detail doc id from here
    categories: activeCats,
    products: published.map((p) => projectPublicProductSummary(p, store.slug, store)),
  };
}

/** Refresh a published document's availability without replacing its other fields. */
function publicStockPatch(current: Product, existing: Record<string, unknown>, storeType: Store["type"]): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const stockSignal = publicStockSignal(current);
  if (stockSignal !== existing.stockSignal) patch.stockSignal = stockSignal;
  // #489: the public state follows stock in inventory stores; manual
  // availability remains authoritative only for on-demand stores.
  const availability = publicAvailabilityValue({ availability: current.availability, stockSignal }, storeType);
  if (availability !== existing.availability) patch.availability = availability;

  const signals = new Map((publicVariants(current) ?? []).map((variant) => [variant.id, variant]));
  if (signals.size && Array.isArray(existing.variants)) {
    const variants = existing.variants as Array<{ id: string; stockSignal?: string; sizes?: Array<{ id: string; stockSignal?: string }> }>;
    const next = variants.map((variant) => {
      const fresh = signals.get(variant.id);
      if (!fresh) return variant;
      let updated = variant;
      if (fresh.stockSignal !== variant.stockSignal) updated = { ...updated, stockSignal: fresh.stockSignal };
      // #461: a reception moves ONE combination's shelf — its public signal
      // refreshes in place with the same coarse policy (structural size edits
      // travel through the full republish, not this targeted patch).
      if (fresh.sizes?.length && Array.isArray(variant.sizes)) {
        const freshSizes = new Map(fresh.sizes.map((s) => [s.id, s.stockSignal]));
        const sizes = variant.sizes.map((s) => {
          const signal = freshSizes.get(s.id);
          return signal && signal !== s.stockSignal ? { ...s, stockSignal: signal } : s;
        });
        if (sizes.some((s, index) => s !== variant.sizes![index])) updated = { ...updated, sizes };
      }
      return updated;
    });
    if (next.some((variant, index) => variant !== variants[index])) patch.variants = next;
  }
  return patch;
}

/**
 * #353: keep the availability a concurrent writer (e.g. a reception on another
 * device) already published. Content fields come from the caller's list;
 * stockSignal and per-variant signals carry over from the live public summary
 * so a stale snapshot never regresses them.
 */
function preservePublicAvailability(
  next: Record<string, unknown>,
  prior: Record<string, unknown>,
  storeType?: Store["type"]
): Record<string, unknown> {
  const merged = { ...next };
  if (typeof prior.stockSignal === "string" && prior.stockSignal !== next.stockSignal) {
    merged.stockSignal = prior.stockSignal;
  }
  if (Array.isArray(next.variants) && Array.isArray(prior.variants)) {
    const priorSignals = new Map(
      (prior.variants as Array<{ id?: string; stockSignal?: string }>)
        .filter((v) => typeof v.id === "string" && typeof v.stockSignal === "string")
        .map((v) => [v.id as string, v.stockSignal as string])
    );
    // #461: prior per-combination signals are evidence the same way — a stale
    // snapshot must not regress a freshly published size signal either.
    const priorSizeSignals = new Map(
      (prior.variants as Array<{ id?: string; sizes?: Array<{ id?: string; stockSignal?: string }> }>)
        .filter((v) => typeof v.id === "string")
        .map((v) => [v.id as string, new Map((v.sizes ?? []).filter((s) => typeof s.id === "string" && typeof s.stockSignal === "string").map((s) => [s.id as string, s.stockSignal as string]))])
    );
    const variants = (next.variants as Array<Record<string, unknown>>).map((variant) => {
      if (typeof variant.id !== "string") return variant;
      let mergedVariant = priorSignals.has(variant.id) && priorSignals.get(variant.id) !== variant.stockSignal
        ? { ...variant, stockSignal: priorSignals.get(variant.id) }
        : variant;
      const priorSizes = priorSizeSignals.get(variant.id);
      if (priorSizes?.size && Array.isArray(variant.sizes)) {
        const sizes = (variant.sizes as Array<Record<string, unknown>>).map((size) =>
          typeof size.id === "string" && priorSizes.has(size.id) && priorSizes.get(size.id) !== size.stockSignal
            ? { ...size, stockSignal: priorSizes.get(size.id) }
            : size
        );
        if (sizes.some((size, index) => size !== (variant.sizes as unknown[])[index])) mergedVariant = { ...mergedVariant, sizes };
      }
      return mergedVariant;
    });
    if (variants.some((variant, index) => variant !== (next.variants as unknown[])[index])) merged.variants = variants;
  }
  // A legacy summary without a signal has no evidence that the caller's
  // stale quantity is current. Keep its manual fallback until a canonical read.
  if (storeType === "inventory_tiered" && typeof prior.stockSignal !== "string") {
    delete merged.stockSignal;
    merged.availability = prior.availability ?? "available";
    return merged;
  }
  // Normalize AFTER preserving the fresh signal, not from the stale input.
  if (storeType === "inventory_tiered" && typeof merged.stockSignal === "string") {
    const signal = publicAvailabilitySignal({ stockSignal: merged.stockSignal, variants: Array.isArray(merged.variants) ? merged.variants : undefined }, storeType);
    merged.stockSignal = signal;
    merged.availability = publicAvailabilityValue({ stockSignal: signal }, storeType);
  }
  return merged;
}

export async function republishStockSignals(
  store: Store,
  products: Product[],
  categories: Category[],
  changedProductIds: string[]
): Promise<void> {
  const { db } = getFirebase();
  const trace = (stage: string) => {
    if (import.meta.env.DEV && import.meta.env.VITE_FIREBASE_EMULATOR === "true") {
      console.info(`#488-PROJ-STAGE: ${stage} ts=${Date.now()}`);
    }
  };
  const changed = new Set(changedProductIds);
  const published = products.filter((p) => p.storeId === store.id && isPublished(p));
  const candidates = published.filter((p) => changed.has(p.id));
  // #353: selection must not depend on the caller's local cache. A changed
  // product missing from the in-memory list (stale client) is still repaired;
  // canonical Firestore decides its slug, publication and stock.
  const known = new Set(products.map((p) => p.id));
  const orphans = [...changed]
    .filter((id) => !known.has(id))
    .map((id) => ({ id, storeId: store.id }) as Product);
  const targets = [...candidates, ...orphans];
  if (!targets.length) return;
  trace(`detail-start targets=${targets.length}`);

  async function currentProduct(tx: Transaction, previous: Product): Promise<Product | null> {
    const snapshot = await tx.get(doc(db, "products", previous.id));
    if (!snapshot.exists()) return null;
    const current = { ...snapshot.data(), id: snapshot.id } as Product;
    // previous.slug is unset for orphan stubs: canonical decides the route.
    const slugOk = !previous.slug || current.slug === previous.slug;
    return current.storeId === store.id && slugOk && isPublished(current) ? current : null;
  }

  async function currentStore(tx: Transaction): Promise<Store | null> {
    const snapshot = await tx.get(doc(db, "stores", store.id));
    if (!snapshot.exists() || snapshot.data().slug !== store.slug) return null;
    return { ...snapshot.data(), id: snapshot.id } as Store;
  }

  // Keep detail transactions independent so a rejected legacy detail cannot
  // prevent another product's missing detail from being repaired.
  const details = await Promise.allSettled(targets.map((previous) =>
    runTransaction(db, async (tx) => {
      trace(`detail-tx-enter product=${previous.id}`);
      const current = await currentProduct(tx, previous);
      trace(`detail-product-read product=${previous.id} exists=${Boolean(current)}`);
      if (!current?.slug) return;

      trace(`detail-version-read-start store=${store.slug}`);
      const publicStore = await tx.get(doc(db, "publicStores", store.slug));
      const activeVersion = publicStore.get("catalogVersion");
      trace(`detail-version-read-done version=${typeof activeVersion === "string" ? activeVersion : "legacy"}`);
      const detailId = typeof activeVersion === "string"
        ? publicProductVersionId(store.id, current.slug, activeVersion)
        : publicProductId(store.id, current.slug);
      const detailRef = doc(db, "publicProducts", detailId);
      trace(`detail-document-read-start id=${detailId}`);
      const detail = await tx.get(detailRef);
      trace(`detail-public-read product=${previous.id} exists=${detail.exists()}`);
      if (!detail.exists()) {
        const activeStore = await currentStore(tx);
        trace(`detail-store-read product=${previous.id} exists=${Boolean(activeStore)}`);
        if (activeStore) tx.set(detailRef, {
          ...projectPublicProductDetail(current, activeStore.slug, categories, activeStore),
          ...(typeof activeVersion === "string" ? { catalogVersion: activeVersion } : {}),
        });
      } else {
        const patch = publicStockPatch(current, detail.data(), store.type);
        if (Object.keys(patch).length) tx.update(detailRef, patch);
      }
    })
  ));
  trace(`detail-settled statuses=${details.map((detail) => detail.status).join(",")}`);
  const detailFailure = details.find((detail) => detail.status === "rejected");
  if (detailFailure) throw detailFailure.reason;

  // Read the current catalog and changed stock in one transaction. A retry
  // must not rewind pricing, categories, or products from a newer publication.
  const catalogRef = doc(db, "publicCatalogs", store.slug);
  const recoveryCatalog = await getDoc(catalogRef);
  const recoveryData = recoveryCatalog.data();
  if (!Array.isArray(recoveryData?.segments) && !Array.isArray(recoveryData?.products)) {
    // A missing legacy array cannot be recovered as one growing catalog
    // document. Reuse the versioned segmented publisher so every summary
    // stays within its segment budget and the complete projection activates
    // atomically. Total reads still scale with the published candidate set.
    const canonicalStore = await getDoc(doc(db, "stores", store.id));
    if (!canonicalStore.exists() || canonicalStore.get("slug") !== store.slug) return;
    await projectPublicForStore({ ...canonicalStore.data(), id: canonicalStore.id } as Store, products, categories);
    trace("catalog-recovered-segmented");
    return;
  }
  trace("catalog-start");
  await runTransaction(db, async (tx) => {
    const [activeStore, catalog] = await Promise.all([currentStore(tx), tx.get(catalogRef)]);
    trace(`catalog-base-read store=${Boolean(activeStore)} catalog=${catalog.exists()}`);
    if (!activeStore) return;
    const summaries = catalog.data()?.products as Array<Record<string, unknown>> | undefined;
    const segmentMetas = catalog.data()?.segments as Array<{ id: string; index: number }> | undefined;

    if (Array.isArray(segmentMetas)) {
      // #547 r2 (revisión): a SEGMENTED manifest keeps its summaries in
      // publicCatalogSegments — rebuilding a legacy inline doc here would
      // REPLACE the manifest (losing version/segments) and a large catalog
      // would run into the document-size limit again on the next update.
      // Availability refresh rewrites the ACTIVE version's segments in place;
      // a summary missing from the manifest waits for the next full
      // publication (repacking mid-transaction is not size-safe).
      const current = await Promise.all(targets.map((previous) => currentProduct(tx, previous)));
      const currentBySlug = new Map(current.flatMap((product) => (product?.slug ? [[product.slug, product] as const] : [])));
      const segmentOf = catalog.data()?.segmentOf as Record<string, number> | undefined;
      const affectedIndexes = new Set([...currentBySlug.keys()]
        .map((slug) => segmentOf?.[slug])
        .filter((index): index is number => Number.isInteger(index)));
      const affectedMetas = segmentMetas.filter((meta) => affectedIndexes.has(meta.index));
      const segmentSnaps = await Promise.all(affectedMetas.map((meta) =>
        tx.get(doc(db, "publicCatalogSegments", meta.id))
      ));
      const segmentUpdates: Array<{ ref: ReturnType<typeof doc>; products: Array<Record<string, unknown>> }> = [];
      for (const segmentSnap of segmentSnaps) {
        const segmentRef = segmentSnap.ref;
        const segmentProducts = segmentSnap.get("products") as Array<Record<string, unknown>> | undefined;
        if (!Array.isArray(segmentProducts)) continue;
        let touched = false;
        const next = segmentProducts.map((summary) => {
          const product = typeof summary.productSlug === "string" ? currentBySlug.get(summary.productSlug) : undefined;
          if (!product) return summary;
          const patch = publicStockPatch(product, summary, store.type);
          if (!Object.keys(patch).length) return summary;
          touched = true;
          return { ...summary, ...patch };
        });
        if (touched) segmentUpdates.push({ ref: segmentRef, products: next });
      }
      for (const update of segmentUpdates) tx.update(update.ref, { products: update.products });
      return;
    }

    if (!Array.isArray(summaries)) {
      // candidates ⊆ published; orphans extend the rebuild set beyond memory.
      const rebuildFrom = [...published, ...orphans];
      const current = await Promise.all(rebuildFrom.map((previous) => currentProduct(tx, previous)));
      tx.set(catalogRef, buildPublicCatalogDoc(activeStore, current.filter((p): p is Product => p !== null), categories));
      return;
    }

    const current = await Promise.all(targets.map((previous) => currentProduct(tx, previous)));
    trace(`catalog-products-read count=${current.filter(Boolean).length}`);
    const currentBySlug = new Map(current.flatMap((product) => product?.slug ? [[product.slug, product] as const] : []));
    const present = new Set(summaries.map((summary) => summary.productSlug));
    const next = summaries.map((summary) => {
      const product = typeof summary.productSlug === "string" ? currentBySlug.get(summary.productSlug) : undefined;
      if (!product) return summary;
      const patch = publicStockPatch(product, summary, store.type);
      return Object.keys(patch).length ? { ...summary, ...patch } : summary;
    });
    current.forEach((product, index) => {
      if (product?.slug && !present.has(product.slug) && details[index].status === "fulfilled") {
        // Insert at its sortOrder position, not at the end: the public grid
        // renders the array as-is, and a repaired summary must not jump to the
        // last row until the next full rebuild (#353 review, MENOR 1).
        const summary = projectPublicProductSummary(product, activeStore.slug, activeStore) as Record<string, unknown>;
        const order = typeof summary.sortOrder === "number" ? summary.sortOrder : 0;
        let at = next.length;
        for (let i = next.length - 1; i >= 0; i--) {
          const previous = next[i] as Record<string, unknown>;
          const previousOrder = typeof previous.sortOrder === "number" ? previous.sortOrder : 0;
          if (previousOrder <= order) break;
          at = i;
        }
        next.splice(at, 0, summary);
      }
    });
    if (next.length !== summaries.length || next.some((summary, index) => summary !== summaries[index])) {
      tx.update(catalogRef, { products: next });
      trace(`catalog-update count=${next.length}`);
    }
  });
  trace("catalog-committed");

  const failed = details.find((detail) => detail.status === "rejected");
  if (failed) throw failed.reason;
}

/** #547: stage labels for the publication progress the UI narrates. */
export type PublicationStage = "origen" | "detalles" | "segmentos" | "verificación" | "activación" | "limpieza";
export type PublicationProgress = (stage: PublicationStage, processed: number, total: number) => void;

/** Process an unbounded catalog in finite request groups without truncating it.
 * The caller supplies the existing publication batch budget; this bounds
 * concurrent reads while preserving complete recovery/convergence. */
async function mapInBatches<T, R>(
  items: readonly T[],
  batchSize: number,
  read: (item: T, index: number) => Promise<R>,
  onBatch?: (processed: number, total: number) => void
): Promise<R[]> {
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error("El tamaño de lote de publicación debe ser un entero positivo.");
  }
  const results: R[] = [];
  for (let start = 0; start < items.length; start += batchSize) {
    const end = Math.min(start + batchSize, items.length);
    results.push(...await Promise.all(items.slice(start, end).map((item, offset) => read(item, start + offset))));
    onBatch?.(end, items.length);
  }
  return results;
}

export type PublicationOptions = {
  onProgress?: PublicationProgress;
  /** Tighter budgets for tests — the emulator does NOT enforce Firestore's
   * real limits, so the guards here are the ones that must fail closed. */
  limits?: SegmentLimits;
  /** #547 AC: inject a mid-publication failure to prove the previous version
   * keeps serving and a retry of the same execution converges. */
  injectFaults?: { failAt?: "details" | "segments" | "activation"; afterVerify?: () => Promise<void> };
  /** Retry of a lost-response run: the SAME version id rewrites the same
   * deterministic doc ids (idempotent batches). */
  versionId?: string;
};

/** #547 — segmented, versioned publication with ATOMIC activation.
 *
 * Phases (each bounded by the injected limits): read the canonical origin →
 * pack summaries into byte-budgeted segments (an oversized piece fails BEFORE
 * any write) → write details and candidate segments in batched sets → verify
 * the readback (counts, tenant, sizes) → flip the manifest pointer in ONE
 * transaction → clean the previous version and stale details afterwards. A
 * failure at ANY point before activation leaves the active version serving;
 * the candidates stay inert (rules deny anonymous reads of non-active
 * versions) until the next successful run reuses or replaces them. */
export async function projectPublicForStore(
  store: Store,
  products: Product[],
  categories: Category[],
  options: PublicationOptions = {}
): Promise<void> {
  const { db } = getFirebase();
  const limits = options.limits ?? DEFAULT_SEGMENT_LIMITS;
  const onProgress = options.onProgress ?? (() => {});
  const readOwnedDocuments = (
    collectionName: "publicProducts" | "publicCatalogSegments",
    ownerField: "storeSlug" | "storeId",
    ownerId: string,
  ) => readAllPages<QueryDocumentSnapshot<DocumentData>>(limits.maxBatchWrites, async (cursor, pageSize) => {
    const source = collection(db, collectionName);
    const owner = where(ownerField, "==", ownerId);
    const order = orderBy(documentId());
    const page = cursor
      ? await getDocs(query(source, owner, order, startAfter(cursor), limit(pageSize)))
      : await getDocs(query(source, owner, order, limit(pageSize)));
    return page.docs;
  });

  // 0. #374 r2: the projection create rules demand the store's OWN slug
  // reservation. Claiming is idempotent (one extra read when it exists) and
  // repairs legacy stores that predate reservations; a slug taken by another
  // store fails closed here instead of half-publishing.
  await claimSlug(store.slug, store.id);

  // 1. ORIGIN: canonical product docs decide existence, route and stock (#353)
  // — the in-memory list only nominates candidates.
  const published = products.filter((p) => p.storeId === store.id && isPublished(p));
  onProgress("origen", 0, published.length);
  const snaps = await mapInBatches(
    published,
    limits.maxBatchWrites,
    (p) => getDoc(doc(db, "products", p.id)),
    (processed, total) => onProgress("origen", processed, total)
  );
  const current = published
    .map((p, index) => {
      const snap = snaps[index];
      if (!snap.exists()) return null;
      const candidate = { ...snap.data(), id: p.id } as Product;
      // A canonical rename/unpublish since the snapshot must not resurrect
      // the remembered route; that product's own save republishes it.
      return candidate.storeId === store.id && candidate.slug === p.slug && isPublished(candidate)
        ? candidate
        : null;
    })
    .filter((p): p is Product => p !== null);
  const storeCategories = categories.filter((category) => category.storeId === store.id);
  const fingerprint = originFingerprint(current, storeCategories);
  const version = options.versionId ?? `v${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;

  // 3. PACK: byte-budgeted segments; an oversized piece aborts BEFORE writing.
  const summaries = current.map((p) => projectPublicProductSummary(p, store.slug, store) as Record<string, unknown>);
  const segments = packCatalogSegments(summaries, limits);
  let manifest = buildCatalogManifest({
    storeSlug: store.slug,
    storeId: store.id,
    version,
    categories: storeCategories
      .filter((c) => c.active)
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((c) => ({ id: c.id, name: c.name, slug: c.slug, description: c.description ?? null, imageUrl: c.imageUrl ?? null, sortOrder: c.sortOrder })),
    segments,
    fingerprint,
    publishedAt: new Date().toISOString(),
  });

  // The pointer's expected predecessor: captured BEFORE writing candidates so
  // a concurrent publication that activates in between loses nobody silently.
  const priorSnap = await getDoc(doc(db, "publicCatalogs", store.slug));
  const priorData = priorSnap.data() as (CatalogManifest & { products?: Array<Record<string, unknown>> }) | undefined;
  const priorVersion = typeof priorSnap.get("version") === "string" ? (priorSnap.get("version") as string) : null;
  const priorSegmentIds = Array.isArray(priorSnap.get("segments"))
    ? (priorSnap.get("segments") as Array<{ id: string }>).map((meta) => meta.id)
    : [];
  let rollbackDetailIds = new Set<string>();
  if (priorData) {
    const { rollback: _previousRollback, ...snapshot } = priorData;
    manifest = { ...manifest, rollback: snapshot as CatalogVersionSnapshot };
    const priorSlugs = Object.keys(priorData.segmentOf ?? {});
    const legacySlugs = Array.isArray(priorData.products)
      ? priorData.products.map((item) => item.productSlug).filter((slug): slug is string => typeof slug === "string")
      : [];
    rollbackDetailIds = new Set((priorSlugs.length ? priorSlugs : legacySlugs).map((slug) =>
      priorVersion ? publicProductVersionId(store.id, slug, priorVersion) : publicProductId(store.id, slug)
    ));
  }

  // 4. DETAILS in bounded batches (idempotent sets: retrying the same version
  // rewrites the same docs).
  const keepIds = new Set<string>();
  const candidateDetailIds = new Set<string>();
  const candidateSegmentIds = new Set<string>();
  try {
  for (let start = 0; start < current.length; start += limits.maxBatchWrites) {
    const batch = writeBatch(db);
    for (const p of current.slice(start, start + limits.maxBatchWrites)) {
      const id = publicProductVersionId(store.id, p.slug!, version); // staged detail stays invisible until activation
      keepIds.add(id);
      candidateDetailIds.add(id);
      batch.set(doc(db, "publicProducts", id), {
        ...projectPublicProductDetail(p, store.slug, categories, store),
        catalogVersion: version,
      });
    }
    await batch.commit();
    onProgress("detalles", Math.min(start + limits.maxBatchWrites, current.length), current.length);
    if (options.injectFaults?.failAt === "details" && start === 0 && current.length > limits.maxBatchWrites) {
      throw new Error("FALLO INYECTADO (#547): detalles a mitad de publicación.");
    }
  }

  // 5. CANDIDATE SEGMENTS (versioned ids, inert until activation).
  for (let start = 0; start < segments.length; start += limits.maxBatchWrites) {
    const batch = writeBatch(db);
    for (const segment of segments.slice(start, start + limits.maxBatchWrites)) {
      const id = segmentDocId(store.slug, version, segment.index);
      candidateSegmentIds.add(id);
      batch.set(doc(db, "publicCatalogSegments", id), {
        index: segment.index,
        storeId: store.id,
        storeSlug: store.slug,
        version,
        products: segment.products,
      });
    }
    await batch.commit();
    onProgress("segmentos", Math.min(start + limits.maxBatchWrites, segments.length), segments.length);
    if (options.injectFaults?.failAt === "segments" && start === 0 && segments.length > 1) {
      throw new Error("FALLO INYECTADO (#547): segmentos a mitad de publicación.");
    }
  }

  // 6. VERIFY the readback before touching the pointer.
  onProgress("verificación", 0, segments.length);
  const readSegments = await mapInBatches(
    manifest.segments,
    limits.maxBatchWrites,
    async (meta) => {
      const snap = await getDoc(doc(db, "publicCatalogSegments", meta.id));
      return { id: meta.id, data: (snap.data() ?? {}) as Record<string, unknown> };
    },
    (processed, total) => onProgress("verificación", processed, total)
  );
  verifySegmentReadback(manifest, readSegments, limits);
  await options.injectFaults?.afterVerify?.();

  // 7. ACTIVATE in ONE transaction: the pointer flips only if the prior
  // version is still the one this publication started from.
  if (options.injectFaults?.failAt === "activation") {
    throw new Error("FALLO INYECTADO (#547): justo antes de activar.");
  }
  onProgress("activación", 0, 1);
  await runTransaction(db, async (tx) => {
    const live = await tx.get(doc(db, "publicCatalogs", store.slug));
    // Keep every canonical read in this same transaction before any writes,
    // but avoid an unbounded fan-out when validating a large recovery.
    const productSnaps = await mapInBatches(current, limits.maxBatchWrites, (product) =>
      tx.get(doc(db, "products", product.id))
    );
    const storeCategories = categories.filter((category) => category.storeId === store.id);
    const categorySnaps = await mapInBatches(storeCategories, limits.maxBatchWrites, (category) =>
      tx.get(doc(db, "categories", category.id))
    );
    const liveVersion = typeof live.get("version") === "string" ? (live.get("version") as string) : null;
    if (liveVersion !== priorVersion) {
      throw new PublicCatalogConflictError([]);
    }
    const latestProducts = productSnaps
      .filter((snapshot) => snapshot.exists())
      .map((snapshot) => ({ ...snapshot.data(), id: snapshot.id } as Product))
      .filter((product) => product.storeId === store.id && isPublished(product));
    const latestCategories = categorySnaps
      .filter((snapshot) => snapshot.exists())
      .map((snapshot) => ({ ...snapshot.data(), id: snapshot.id } as Category))
      .filter((category) => category.storeId === store.id);
    if (originFingerprint(latestProducts, latestCategories) !== fingerprint) {
      const initialIds = new Set(current.map((product) => product.id));
      const changedSlugs = latestProducts
        .filter((product) => !initialIds.has(product.id) || current.find((initial) => initial.id === product.id)?.updatedAt !== product.updatedAt)
        .map((product) => product.slug ?? product.id);
      throw new PublicCatalogConflictError(changedSlugs);
    }
    // #547 (Code review r8): a concurrent publication's sweep can delete this
    // attempt's staged segments between the readback verification and this
    // transaction. The pointer must never flip to a manifest whose segments
    // are gone — re-verify each staged segment here, inside the transaction
    // (the rules allow a signed-in get of a missing segment to answer
    // exists()==false cleanly). On failure the catch below cleans this
    // attempt up and the operator republishes (fail closed, the previous
    // version keeps serving).
    const segmentSnaps = await Promise.all(
      manifest.segments.map((meta) => tx.get(doc(db, "publicCatalogSegments", meta.id)))
    );
    if (segmentSnaps.some((snap) => !snap.exists())) {
      throw new PublicCatalogConflictError([]);
    }
    tx.set(doc(db, "publicStores", store.slug), {
      ...projectPublicStore(store),
      catalogVersion: version,
    });
    tx.set(doc(db, "publicCatalogs", store.slug), manifest as unknown as Record<string, unknown>);
  });
  } catch (publicationError) {
    // Remove only this attempt's deterministic IDs. Check the live pointer
    // first so a lost activation response cannot delete a now-active version.
    try {
      const live = await getDoc(doc(db, "publicCatalogs", store.slug));
      const liveData = live.data() as CatalogManifest | undefined;
      const retained = new Set([
        ...(liveData?.segments ?? []).map((meta) => meta.id),
        ...(liveData?.rollback?.segments ?? []).map((meta) => meta.id),
      ]);
      if (liveData?.version !== version && liveData?.rollback?.version !== version) {
        const [storedDetails, storedSegments] = await Promise.all([
          readOwnedDocuments("publicProducts", "storeSlug", store.slug),
          readOwnedDocuments("publicCatalogSegments", "storeId", store.id),
        ]);
        for (const snapshot of storedDetails) {
          if (snapshot.get("catalogVersion") === version) candidateDetailIds.add(snapshot.id);
        }
        for (const snapshot of storedSegments) {
          if (snapshot.get("version") === version) candidateSegmentIds.add(snapshot.id);
        }
        const cleanup = writeBatch(db);
        let count = 0;
        // #547 (Code review r8): only delete docs that still exist — a
        // concurrent sweep may have already removed some candidates, and
        // deleting a missing doc trips the rules' null resource.
        const existing = new Set([...storedDetails, ...storedSegments].map((snapshot) => snapshot.id));
        for (const id of [...candidateDetailIds, ...candidateSegmentIds]) {
          if (retained.has(id) || !existing.has(id)) continue;
          cleanup.delete(doc(db, candidateSegmentIds.has(id) ? "publicCatalogSegments" : "publicProducts", id));
          count++;
          if (count >= limits.maxBatchWrites) { await cleanup.commit(); count = 0; }
        }
        if (count) await cleanup.commit();
      }
    } catch (cleanupError) {
      throw new Error(`La publicación falló y la limpieza de candidatos también: ${String(cleanupError)}; causa: ${String(publicationError)}`);
    }
    throw publicationError;
  }

  // 8. Keep only the active and immediately previous versions. This is the
  // rollback window; the next successful publication retires the older one.
  // #547 (Code review r8): a concurrent publication's candidates caught by
  // this sweep are NOT lost corruption — the activation transaction
  // re-verifies every staged segment, so the losing publication fails closed
  // (previous version keeps serving) and its same-version retry converges.
  onProgress("limpieza", 0, priorSegmentIds.length);
  const deletes = new Map<string, { collectionName: string; id: string }>();
  const retainedSegmentIds = new Set([...manifest.segments.map((meta) => meta.id), ...priorSegmentIds]);
  const retiredSegmentIds = (priorData?.rollback?.segments ?? []).map((meta) => meta.id);
  for (const id of retiredSegmentIds) if (!retainedSegmentIds.has(id)) {
    deletes.set(`publicCatalogSegments/${id}`, { collectionName: "publicCatalogSegments", id });
  }
  const [staleSnap, segmentSnap] = await Promise.all([
    readOwnedDocuments("publicProducts", "storeSlug", store.slug),
    readOwnedDocuments("publicCatalogSegments", "storeId", store.id),
  ]);
  for (const d of staleSnap) {
    if (!keepIds.has(d.id) && !rollbackDetailIds.has(d.id)) {
      deletes.set(d.ref.path, { collectionName: "publicProducts", id: d.id });
    }
  }
  for (const d of segmentSnap) {
    if (!retainedSegmentIds.has(d.id)) {
      deletes.set(d.ref.path, { collectionName: "publicCatalogSegments", id: d.id });
    }
  }
  const deleteEntries = [...deletes.values()];
  for (let start = 0; start < deleteEntries.length; start += limits.maxBatchWrites) {
    const batch = writeBatch(db);
    for (const entry of deleteEntries.slice(start, start + limits.maxBatchWrites)) {
      batch.delete(doc(db, entry.collectionName, entry.id));
    }
    await batch.commit();
  }
  onProgress("limpieza", priorSegmentIds.length, priorSegmentIds.length);
}

/** #547: read the active manifest (null when the store never published or the
 * doc is legacy — callers fall back to the legacy in-doc products array). */
export async function readActiveCatalogManifest(storeSlug: string): Promise<CatalogManifest | null> {
  const { db } = getFirebase();
  const snap = await getDoc(doc(db, "publicCatalogs", storeSlug));
  if (!snap.exists() || !Array.isArray(snap.get("segments"))) return null;
  return { ...(snap.data() as CatalogManifest), storeSlug };
}

/** Atomically switch the public readers back to the last retained catalog. */
export async function rollbackPublicCatalog(storeSlug: string): Promise<void> {
  const { db } = getFirebase();
  const manifestRef = doc(db, "publicCatalogs", storeSlug);
  const storeRef = doc(db, "publicStores", storeSlug);
  await runTransaction(db, async (tx) => {
    const [manifestSnap, storeSnap] = await Promise.all([tx.get(manifestRef), tx.get(storeRef)]);
    if (!manifestSnap.exists() || !storeSnap.exists()) throw new PublicCatalogVerifyError("no existe una publicación activa que pueda revertirse");
    const active = manifestSnap.data() as CatalogManifest;
    if (!active.rollback) throw new PublicCatalogVerifyError("no hay una versión anterior disponible para revertir");
    const { rollback: previous, ...activeSnapshot } = active;
    const restoredStore = { ...storeSnap.data() };
    if (typeof previous.version === "string") restoredStore.catalogVersion = previous.version;
    else delete restoredStore.catalogVersion;
    tx.set(storeRef, restoredStore);
    tx.set(manifestRef, { ...previous, rollback: activeSnapshot });
  });
}

/** Remove a store's entire public projection (storefront + manifest + segments + details + slug). */
export async function unprojectPublicForStore(store: Store): Promise<void> {
  const { db } = getFirebase();
  const writes: Promise<unknown>[] = [];
  // #375: swallowing already-deleted docs keeps the store-deletion retry
  // convergent (rules deny re-deleting a missing doc; the seal must still run).
  writes.push(deleteDoc(doc(db, "publicStores", store.slug)).catch(() => {}));
  writes.push(deleteDoc(doc(db, "publicCatalogs", store.slug)).catch(() => {}));
  writes.push(releaseSlug(store.slug));
  const [details, segments] = await Promise.all([
    getDocs(query(collection(db, "publicProducts"), where("storeSlug", "==", store.slug))),
    getDocs(query(collection(db, "publicCatalogSegments"), where("storeId", "==", store.id))),
  ]);
  for (const d of details.docs) writes.push(deleteDoc(d.ref).catch(() => {}));
  for (const segment of segments.docs) writes.push(deleteDoc(segment.ref).catch(() => {}));
  await Promise.all(writes);
}

/** Upsert one product's detail and summary. Versioned catalogs update both in
 * the same transaction; legacy catalogs retain their compatibility path. */
export async function upsertPublicProduct(
  product: Product,
  storeSlug: string,
  allStoreProducts: Product[],
  categories: Category[],
  pricing?: PublicPricingSource
): Promise<void> {
  const { db } = getFirebase();
  const id = product.slug ? publicProductId(product.storeId, product.slug) : null;
  let versionedDetailDeferred = false;

  if (!isPublished(product)) {
    if (id) {
      const publicStore = await getDoc(doc(db, "publicStores", storeSlug));
      const version = publicStore.get("catalogVersion");
      const detailIds = [id];
      if (typeof version === "string") detailIds.push(publicProductVersionId(product.storeId, product.slug!, version));
      await Promise.all(detailIds.map((detailId) => deleteDoc(doc(db, "publicProducts", detailId)).catch(() => {})));
    }
  } else if (id) {
    // #353: project the detail from the CANONICAL product doc, re-read inside
    // a transaction. The caller's copy may be stale; canonical already holds
    // this save (persistEntity ran first) plus any fresher stock a concurrent
    // reception wrote on another device.
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(doc(db, "products", product.id));
      if (!snap.exists()) return;
      const current = { ...snap.data(), id: snap.id } as Product;
      if (current.storeId !== product.storeId || current.slug !== product.slug || !isPublished(current)) return;
      const [publicStore, manifest] = await Promise.all([
        tx.get(doc(db, "publicStores", storeSlug)),
        tx.get(doc(db, "publicCatalogs", storeSlug)),
      ]);
      const version = publicStore.get("catalogVersion");
      if (typeof version === "string" && manifest.get("version") === version
        && Array.isArray(manifest.get("segments"))
        && typeof (manifest.get("segmentOf") as Record<string, unknown> | undefined)?.[current.slug!] === "number") {
        versionedDetailDeferred = true;
        return;
      }
      const detailId = typeof version === "string"
        ? publicProductVersionId(product.storeId, product.slug!, version)
        : id;
      tx.set(doc(db, "publicProducts", detailId), {
        ...projectPublicProductDetail(current, storeSlug, categories, pricing),
        ...(typeof version === "string" ? { catalogVersion: version } : {}),
      });
    });
  }

  // Refresh the catalog summaries for this store.
  await rebuildPublicCatalog(
    storeSlug,
    product.storeId,
    allStoreProducts,
    pricing,
    [product.id],
    versionedDetailDeferred ? categories : undefined
  );
}

/** Remove one product's public detail doc by store + slug. Best-effort. */
export async function removePublicProductDoc(storeId: string, productSlug: string): Promise<void> {
  const { db } = getFirebase();
  const canonicalStore = await getDoc(doc(db, "stores", storeId));
  const slug = canonicalStore.exists() ? canonicalStore.get("slug") : undefined;
  const publicStore = typeof slug === "string" ? await getDoc(doc(db, "publicStores", slug)) : null;
  const version = publicStore?.get("catalogVersion");
  const ids = [publicProductId(storeId, productSlug)];
  if (typeof version === "string") ids.push(publicProductVersionId(storeId, productSlug, version));
  await Promise.all(ids.map((id) => deleteDoc(doc(db, "publicProducts", id)).catch(() => {})));
}

/** Update catalog summaries after a product change. Stable product edits and
 * removals touch only their existing segments; structural changes use the
 * compatibility rebuild path.
 */
export async function rebuildPublicCatalog(
  storeSlug: string,
  storeId: string,
  products: Product[],
  pricing?: PublicPricingSource,
  touchedProductIds: string[] = [],
  detailCategories?: Category[]
): Promise<void> {
  const { db } = getFirebase();
  const published = products.filter((p) => p.storeId === storeId && isPublished(p));
  const touched = new Set(touchedProductIds);
  const catalogRef = doc(db, "publicCatalogs", storeSlug);
  const existingManifest = await getDoc(catalogRef);
  if (existingManifest.exists() && Array.isArray(existingManifest.data().segments)) {
    const initial = existingManifest.data() as CatalogManifest;
    const publishedSlugs = new Set(published.map((product) => product.slug).filter((slug): slug is string => !!slug));
    const removedSlugs = Object.keys(initial.segmentOf ?? {}).filter((slug) => !publishedSlugs.has(slug));
    const incrementalProducts = published.filter((product) => touched.has(product.id));
    const canUpdateInPlace = incrementalProducts.every((product) =>
      !!product.slug && typeof initial.segmentOf?.[product.slug] === "number"
    );
    const affectedIndexes = new Set<number>([
      ...incrementalProducts.map((product) => initial.segmentOf[product.slug!]),
      ...removedSlugs.map((slug) => initial.segmentOf[slug]),
    ]);
    if (canUpdateInPlace && affectedIndexes.size > 0) {
      await runTransaction(db, async (tx) => {
        const manifestSnap = await tx.get(catalogRef);
        if (!manifestSnap.exists() || manifestSnap.data().version !== initial.version) {
          throw new PublicCatalogConflictError([]);
        }
        const currentManifest = manifestSnap.data() as CatalogManifest;
        const affectedMeta = currentManifest.segments.filter((segment) => affectedIndexes.has(segment.index));
        const segmentSnaps = await Promise.all(affectedMeta.map((segment) => tx.get(doc(db, "publicCatalogSegments", segment.id))));
        const productSnaps = await Promise.all(incrementalProducts.map((product) => tx.get(doc(db, "products", product.id))));
        const canonicalBySlug = new Map<string, Product>();
        incrementalProducts.forEach((candidate, index) => {
          const snapshot = productSnaps[index];
          if (!snapshot.exists()) return;
          const canonical = { ...snapshot.data(), id: snapshot.id } as Product;
          if (canonical.storeId === storeId && canonical.slug === candidate.slug && isPublished(canonical)) {
            canonicalBySlug.set(candidate.slug!, canonical);
          }
        });
        if (detailCategories) {
          for (const [slug, canonical] of canonicalBySlug) {
            tx.set(doc(db, "publicProducts", publicProductVersionId(storeId, slug, currentManifest.version)), {
              ...projectPublicProductDetail(canonical, storeSlug, detailCategories, pricing),
              catalogVersion: currentManifest.version,
            });
          }
        }
        const nextSegmentOf = { ...(currentManifest.segmentOf ?? {}) };
        const nextMetas = [...currentManifest.segments];
        for (const slug of removedSlugs) delete nextSegmentOf[slug];
        for (const [index, segmentSnap] of segmentSnaps.entries()) {
          const meta = affectedMeta[index];
          if (!segmentSnap.exists()) throw new PublicCatalogVerifyError(`falta el segmento activo ${meta.id}`);
          const currentSegment = segmentSnap.data();
          if (!Array.isArray(currentSegment.products)) throw new PublicCatalogVerifyError(`el segmento activo ${meta.id} no contiene fichas`);
          const nextProducts = currentSegment.products
            .filter((item: Record<string, unknown>) => !removedSlugs.includes(String(item.productSlug)))
            .map((item: Record<string, unknown>) => {
              const slug = typeof item.productSlug === "string" ? item.productSlug : "";
              const canonical = canonicalBySlug.get(slug);
              return canonical ? projectPublicProductSummary(canonical, storeSlug, pricing) as Record<string, unknown> : item;
            });
          if (nextProducts.length === 0) {
            tx.delete(segmentSnap.ref);
            nextMetas.splice(nextMetas.findIndex((candidate) => candidate.id === meta.id), 1);
            continue;
          }
          const [packed] = packCatalogSegments(nextProducts, {
            ...DEFAULT_SEGMENT_LIMITS,
            targetBytes: DEFAULT_SEGMENT_LIMITS.maxBytes,
          });
          if (!packed || packed.products.length !== nextProducts.length) {
            throw new PublicCatalogVerifyError(`no se pudo actualizar el segmento ${meta.id} sin mover otras fichas`);
          }
          tx.set(segmentSnap.ref, { ...currentSegment, products: nextProducts });
          nextMetas[nextMetas.findIndex((candidate) => candidate.id === meta.id)] = {
            ...meta, count: nextProducts.length, bytes: packed.bytes,
          };
        }
        tx.set(catalogRef, {
          ...currentManifest,
          publishedAt: new Date().toISOString(),
          segmentOf: nextSegmentOf,
          segments: nextMetas,
        });
      });
      return;
    }
    await runTransaction(db, async (tx) => {
      const manifestSnap = await tx.get(catalogRef);
      if (!manifestSnap.exists() || manifestSnap.data().version !== initial.version) {
        throw new PublicCatalogConflictError([]);
      }
      const currentManifest = manifestSnap.data() as CatalogManifest;
      const [segmentSnaps, productSnaps] = await Promise.all([
        Promise.all(currentManifest.segments.map((meta) => tx.get(doc(db, "publicCatalogSegments", meta.id)))),
        Promise.all(published.filter((p) => touched.has(p.id)).map((p) => tx.get(doc(db, "products", p.id)))),
      ]);
      const prior = new Map<string, Record<string, unknown>>();
      for (const snap of segmentSnaps) {
        if (!snap.exists()) throw new PublicCatalogVerifyError(`falta el segmento activo ${snap.id}`);
        const summaries = snap.data().products;
        if (!Array.isArray(summaries)) throw new PublicCatalogVerifyError(`el segmento activo ${snap.id} no contiene fichas`);
        for (const summary of summaries) {
          if (summary && typeof summary.productSlug === "string") prior.set(summary.productSlug, summary);
        }
      }
      const canonical = new Map<string, Product>();
      published.filter((p) => touched.has(p.id)).forEach((candidate, index) => {
        const snapshot = productSnaps[index];
        if (!snapshot.exists()) return;
        const current = { ...snapshot.data(), id: snapshot.id } as Product;
        if (current.storeId === storeId && current.slug === candidate.slug && isPublished(current)) canonical.set(candidate.id, current);
      });
      const next = published
        .filter((p) => !touched.has(p.id) || canonical.has(p.id))
        .map((p) => {
          const source = touched.has(p.id) ? canonical.get(p.id)! : p;
          const summary = projectPublicProductSummary(source, storeSlug, pricing) as Record<string, unknown>;
          const existing = prior.get(source.slug!);
          return !touched.has(p.id) && existing ? preservePublicAvailability(summary, existing, pricing?.type) : summary;
        })
        .sort((a, b) => Number(a.sortOrder ?? 0) - Number(b.sortOrder ?? 0));
      const packed = packCatalogSegments(next);
      const updatedManifest = buildCatalogManifest({
        storeSlug,
        storeId,
        version: currentManifest.version,
        categories: currentManifest.categories,
        segments: packed,
        fingerprint: currentManifest.fingerprint,
        publishedAt: new Date().toISOString(),
      });
      const nextIds = new Set(updatedManifest.segments.map((meta) => meta.id));
      for (const segment of packed) {
        const id = segmentDocId(storeSlug, currentManifest.version, segment.index);
        tx.set(doc(db, "publicCatalogSegments", id), {
          index: segment.index,
          storeId,
          storeSlug,
          version: currentManifest.version,
          products: segment.products,
        });
      }
      for (const meta of currentManifest.segments) {
        if (!nextIds.has(meta.id)) tx.delete(doc(db, "publicCatalogSegments", meta.id));
      }
      tx.set(catalogRef, updatedManifest);
    });
    return;
  }
  // #353: availability (stockSignal, per-variant signals) must never regress to
  // a stale in-memory snapshot. Content comes from the caller's list; untouched
  // products carry their availability over from the live public catalog, and
  // touched products re-read their canonical doc inside the transaction —
  // canonical Firestore is the single source of truth.
  await runTransaction(db, async (tx) => {
    const catalogSnap = await tx.get(catalogRef);
    const prior = new Map<string, Record<string, unknown>>();
    const priorProducts = catalogSnap.data()?.products;
    if (Array.isArray(priorProducts)) {
      for (const summary of priorProducts) {
        if (summary && typeof summary.productSlug === "string") prior.set(summary.productSlug, summary);
      }
    }

    const canonical = new Map<string, Product>();
    for (const p of published) {
      if (!touched.has(p.id)) continue;
      const snap = await tx.get(doc(db, "products", p.id));
      if (!snap.exists()) continue;
      const current = { ...snap.data(), id: p.id } as Product;
      if (current.storeId !== storeId || !isPublished(current)) continue;
      canonical.set(p.id, current);
    }

    const next = published
      // A touched product deleted or unpublished concurrently is dropped, not
      // resurrected from the caller's snapshot.
      .filter((p) => !(touched.has(p.id) && !canonical.has(p.id)))
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
      .map((p) => {
        if (touched.has(p.id)) return projectPublicProductSummary(canonical.get(p.id)!, storeSlug, pricing);
        const summary = projectPublicProductSummary(p, storeSlug, pricing) as Record<string, unknown>;
        const existing = prior.get(p.slug!);
        return existing ? preservePublicAvailability(summary, existing, pricing?.type) : summary;
      });
    tx.set(catalogRef, { storeId, storeSlug, products: next }, { merge: true });
  });
}

// --- #461: assisted conversion of separated fichas into one design ----------

/** The shelf moved or the ficha vanished since the preview — nothing was
 * written; re-open the conversion on fresh data. */
export class ConversionStaleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConversionStaleError";
  }
}

/** Pending movements or structural problems — the conversion stops WHOLE and
 * names what to resolve. */
export class ConversionBlockedError extends Error {
  constructor(readonly reasons: string[]) {
    super(reasons.join(" "));
    this.name = "ConversionBlockedError";
  }
}

/**
 * #461: one transaction moves every origin's shelf onto its exact combination
 * in the main design and retires the origins from sale (archived + fusion
 * note). Blockers and freshness are re-verified against the FRESH store data
 * inside the transaction — a stale preview can never move pieces. Reads: main
 * + origins + candidate orders + purchases (incidents ride inside orders);
 * writes: the unified ficha, retired origins and affected order reservations.
 * The public side (origin links withdrawn,
 * unified ficha republished) is finished by convertProductVariants —
 * idempotently, so a retry after a failed publish never re-moves stock.
 */
export async function convertProductVariantsTx(params: {
  storeId: string;
  mainId: string;
  mappings: ConversionMapping[];
  allStoreProducts: Product[];
  allStorePointEntries?: PointEntry[];
  expected: Record<string, { physical?: number; quarantine: number }>;
}): Promise<ConversionResult> {
  const { db } = getFirebase();
  return runTransaction(db, async (tx) => {
    const mainSnap = await tx.get(doc(db, "products", params.mainId));
    if (!mainSnap.exists()) throw new ConversionStaleError("La ficha principal ya no existe; vuelve a abrir la conversión.");
    const freshMain = { ...mainSnap.data(), id: mainSnap.id } as Product;
    const freshSources: Product[] = [];
    for (const mapping of params.mappings) {
      const snap = await tx.get(doc(db, "products", mapping.productId));
      if (!snap.exists()) throw new ConversionStaleError("Una ficha origen ya no existe; vuelve a abrir la conversión.");
      freshSources.push({ ...snap.data(), id: snap.id } as Product);
    }
    // Freshness: the existence the preview showed must still be the existence now.
    for (const source of freshSources) {
      const seen = params.expected[source.id];
      if (!seen) continue;
      const physical = typeof source.quantityOnHand === "number" ? source.quantityOnHand : undefined;
      if (physical !== seen.physical || (source.quantityQuarantined ?? 0) !== seen.quarantine) {
        throw new ConversionStaleError(`${source.name} cambió de existencia desde la vista previa; revisa la conversión de nuevo.`);
      }
    }
    // Re-read the catalog entries that could hold a conflicting clave inside
    // this transaction, then give the preview the same store-wide view as the
    // operator saw. The prior preview checked these keys, but this transaction
    // used to omit `products` and could silently admit an existing collision.
    const sourceIds = new Set([params.mainId, ...params.mappings.map((mapping) => mapping.productId)]);
    const freshStoreProducts: Product[] = [freshMain, ...freshSources];
    for (const candidate of params.allStoreProducts) {
      if (candidate.storeId !== params.storeId || sourceIds.has(candidate.id)) continue;
      const snap = await tx.get(doc(db, "products", candidate.id));
      if (snap.exists()) {
        const current = { ...snap.data(), id: snap.id } as Product;
        if (current.storeId === params.storeId) freshStoreProducts.push(current);
      }
    }
    const freshPointEntries: PointEntry[] = [];
    for (const entry of params.allStorePointEntries ?? []) {
      if (entry.storeId !== params.storeId || !sourceIds.has(entry.productId) || entry.productId === params.mainId) continue;
      const snap = await tx.get(doc(db, "pointEntries", entry.id));
      if (snap.exists()) {
        const current = { ...snap.data(), id: snap.id } as PointEntry;
        if (current.storeId === params.storeId) freshPointEntries.push(current);
      }
    }
    // Find candidate reservations with a store query, then re-read each
    // affected order in the transaction before routing it. Purchases and
    // incidents remain blockers; order reservations have an explicit mapping.
    const ordersSnap = await getDocs(query(collection(db, "orders"), where("storeId", "==", params.storeId)));
    const purchasesSnap = await getDocs(query(collection(db, "purchases"), where("storeId", "==", params.storeId)));
    let orders = ordersSnap.docs.map((d) => ({ ...d.data(), id: d.id })) as Order[];
    const purchases = purchasesSnap.docs.map((d) => ({ ...d.data(), id: d.id })) as Purchase[];
    const initialPreview = buildConversionPreview(freshMain, freshSources, params.mappings, {
      orders, purchases, incidents: orders.flatMap((order) => order.incidents ?? []), products: freshStoreProducts, pointEntries: freshPointEntries,
    });
    const routeOrderIds = [...new Set(initialPreview.reservationRoutes.map((route) => route.orderId))];
    const freshRoutedOrders = new Map<string, Order>();
    for (const orderId of routeOrderIds) {
      const orderSnap = await tx.get(doc(db, "orders", orderId));
      if (!orderSnap.exists()) throw new ConversionStaleError("Un pedido con piezas comprometidas cambió desde la vista previa; vuelve a abrir la conversión.");
      freshRoutedOrders.set(orderId, migrateOrder({ ...orderSnap.data(), id: orderId }));
    }
    orders = orders.map((order) => freshRoutedOrders.get(order.id) ?? order);
    const preview = buildConversionPreview(freshMain, freshSources, params.mappings, {
      orders, purchases, incidents: orders.flatMap((order) => order.incidents ?? []), products: freshStoreProducts, pointEntries: freshPointEntries,
    });
    if (!preview.canConvert) throw new ConversionBlockedError(preview.blockers);

    const result = applyConversion(freshMain, freshSources, params.mappings);
    const routedOrderIds = new Set(preview.reservationRoutes.map((route) => route.orderId));
    if (routedOrderIds.size + result.sources.length + 1 > 500) {
      throw new ConversionBlockedError([
        "La conversión excede el límite técnico de 500 documentos por operación debido a sus pedidos activos. Divide el trabajo con una ruta segura antes de continuar.",
      ]);
    }
    for (const orderId of routedOrderIds) {
      const order = freshRoutedOrders.get(orderId);
      if (!order) throw new ConversionStaleError("Un pedido con piezas comprometidas cambió desde la vista previa; vuelve a abrir la conversión.");
      const routed = routeReservationsForConversion(order, result.main, params.mappings);
      const { id, ...data } = routed;
      tx.update(doc(db, "orders", id), stripUndefined({
        items: data.items,
        ...(data.deliveries ? { deliveries: data.deliveries } : {}),
        revision: data.revision,
        updatedAt: data.updatedAt,
      }) as Record<string, unknown>);
    }
    const { id: mainId, ...mainData } = result.main;
    tx.set(doc(db, "products", mainId), stripUndefined(mainData) as Record<string, unknown>, { merge: true });
    for (const source of result.sources) {
      const { id, ...data } = source;
      const clean = stripUndefined(data) as Record<string, unknown>;
      // The tracked shelf moved to the unified ficha — none stays here (an
      // untracked origin keeps its untracked state, never zero).
      clean.quantityOnHand = typeof source.quantityOnHand === "number" ? 0 : deleteField();
      tx.set(doc(db, "products", id), clean, { merge: true });
    }
    return result;
  });
}

/**
 * #461 wrapper: transaction + public side. The public withdrawal of the
 * absorbed fichas' links and the republication of the unified one are
 * idempotent — after a failed publish, RETRYING finishes them without
 * re-running the stock transaction (already-merged origins are detected and
 * skipped). No silent partial states: a failure here leaves the inventory
 * correct and names exactly what remains to finish.
 */
export async function convertProductVariants(params: {
  store: Pick<Store, "id" | "slug"> & PublicPricingSource;
  categories: Category[];
  allStoreProducts: Product[];
  allStorePointEntries?: PointEntry[];
  mainId: string;
  mappings: ConversionMapping[];
  expected: Record<string, { physical?: number; quarantine: number }>;
}): Promise<ConversionResult> {
  const { db } = getFirebase();
  // Retry detection: read the origins fresh.
  const originSnaps = await Promise.all(params.mappings.map((m) => getDoc(doc(db, "products", m.productId))));
  const origins = originSnaps.map((snap) => (snap.exists() ? ({ ...snap.data(), id: snap.id } as Product) : null));
  const allMerged = origins.every((o) => o?.mergedInto);
  let result: ConversionResult;
  let freshMain: Product;
  if (allMerged) {
    // Stock already moved (a previous run committed the transaction): finish
    // the public side only — never move pieces twice.
    const mainSnap = await getDoc(doc(db, "products", params.mainId));
    if (!mainSnap.exists()) throw new ConversionStaleError("La ficha principal ya no existe.");
    freshMain = { ...mainSnap.data(), id: mainSnap.id } as Product;
    result = { main: freshMain, sources: origins.filter((o): o is Product => !!o) };
  } else {
    if (origins.some((o) => o?.mergedInto)) {
      throw new ConversionStaleError("La conversión quedó a medias (algunas fichas ya están fusionadas). Vuelve a abrir la conversión desde la ficha principal.");
    }
    result = await convertProductVariantsTx({
      storeId: params.store.id,
      mainId: params.mainId,
      mappings: params.mappings,
      allStoreProducts: params.allStoreProducts,
      allStorePointEntries: params.allStorePointEntries,
      expected: params.expected,
    });
    const mainSnap = await getDoc(doc(db, "products", params.mainId));
    freshMain = mainSnap.exists() ? ({ ...mainSnap.data(), id: mainSnap.id } as Product) : result.main;
  }
  // Public side — idempotent: delete is a no-op when the doc is gone.
  const mergedById = new Map(result.sources.map((s) => [s.id, s]));
  const nextProducts = params.allStoreProducts.map((p) => (p.id === freshMain.id ? freshMain : mergedById.get(p.id) ?? p));
  try {
    for (const source of result.sources) {
      if (source.slug) await removePublicProductDoc(source.storeId, source.slug);
    }
    await upsertPublicProduct(freshMain, params.store.slug, nextProducts, params.categories, params.store);
  } catch {
    // The inventory side is already committed and stays right. Name the one
    // step left instead of surfacing a raw error that invites unifying again
    // (review 23-nov: the sheet no longer offers the merged origins).
    throw new ConversionStaleError(
      "Las fichas quedaron unificadas, pero el catálogo público no se actualizó. En Tienda → configuración, «Republicar catálogo» termina el paso (solo la dueña o la administración pueden hacerlo); no hace falta volver a unificar estas fichas."
    );
  }
  return { ...result, main: freshMain };
}

/**
 * #203: open an incident on an order — appends the incident (with its
 * `opened` event) atomically. No inventory effect yet: the piece is still
 * with the clienta. Idempotent by incident id.
 */
async function ensureIncidentCommitmentSnapshot(orderRef: ReturnType<typeof doc>, storeId: string): Promise<void> {
  const snapshot = await getDocFromServer(orderRef);
  if (!snapshot.exists()) throw new Error("No se encontró el pedido.");
  const saved = snapshot.data();
  if ((saved.storeId ?? "") !== storeId) throw new Error("El pedido pertenece a otra tienda.");
  // Check before the Admin callable: it may write the legacy commitment snapshot.
  assertOrderNotConverted(saved);
  if (Object.prototype.hasOwnProperty.call(saved, "incidentRefundCommittedCents")) return;
  await httpsCallable(functionsInstance(), "ensureOrderIncidentCommitmentSnapshot")({
    orderId: snapshot.id,
    storeId,
  });
}

export async function openIncidentTx(params: {
  orderId: string;
  storeId: string;
  incident: OrderIncident;
}): Promise<Order> {
  const { db } = getFirebase();
  const { orderId, storeId, incident } = params;
  const orderRef = doc(db, "orders", orderId);
  await ensureIncidentCommitmentSnapshot(orderRef, storeId);
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists()) throw new Error("No se encontró el pedido.");
    const data = snap.data() as Record<string, unknown>;
    if ((data.storeId ?? "") !== storeId) throw new Error("El pedido pertenece a otra tienda.");
    if (data.partner) throw new Error("Las devoluciones de partner requieren confirmar el ajuste de comisión.");
    if (data.orderStatus === "cancelled") throw new Error("Un pedido cancelado no admite incidencias.");
    // #563: a converted order's merchandise moves live in the point's cut.
    assertOrderNotConverted(data);
    const migrated = migrateOrder({ ...data, id: orderId });
    const incidents = incidentTermsOnly(migrated.incidents ?? []);
    if (incidents.some((existing) => existing.id === incident.id)) return migrateOrder({ ...data, id: orderId });
    if (!incident.events?.some((event) => event.kind === "opened")) {
      throw new Error("La incidencia debe abrirse con su evento de registro.");
    }
    const openingEvent = incident.events.find((event) => event.kind === "opened");
    if (!openingEvent) throw new Error("La incidencia debe incluir su evento de registro.");
    const storedIncident = incidentTermsOnly([incident])[0];
    incidents.push(storedIncident);
    const incidentEvents = [
      ...incidentEventRows(data, migrated.incidents ?? []),
      { incidentId: incident.id, event: openingEvent },
    ];
    const updatedAt = new Date().toISOString();
    tx.update(orderRef, { incidents: stripUndefined(incidents), incidentEvents: stripUndefined(incidentEvents), updatedAt });
    return migrateOrder({ ...data, id: orderId, incidents, incidentEvents, updatedAt });
  });
}

/**
 * #203: append ONE event to an incident and apply its effects atomically.
 * Validity is derived from the FRESH order document (the incident's own
 * history), so a repeated or out-of-order action aborts instead of inventing
 * state. Inventory effects, when the event has them, land in the SAME commit:
 * - confirmed: the damaged piece enters quarantine (not sellable) and the
 *   replacement leaves stock at its real cost (shortage aborts the event).
 * - repaired / provider_replacement / returned_to_sale: quarantine → sellable.
 * - written_off: the piece leaves quarantine (identifiable loss, no cash).
 * - refund_executed / provider_compensation: evidence only (money and its
 *   valuation belong to #123/#128-#129, never duplicated here).
 * - closed_no_change (#560): evidence only (mandatory motive) — the clienta
 *   backed out before any fact; rejected once anything was executed.
 * `resolution`/`replacement` ride along ONLY for resolution_agreed.
 */
export async function applyIncidentEventTx(params: {
  orderId: string;
  storeId: string;
  incidentId: string;
  event: OrderIncidentEvent;
  resolution?: OrderIncident["resolution"];
  replacement?: OrderIncident["replacement"];
}): Promise<{ order: Order; changedProductIds: string[] }> {
  const { db } = getFirebase();
  const { orderId, storeId, incidentId, event, resolution, replacement } = params;
  const orderRef = doc(db, "orders", orderId);
  if (event.kind === "resolution_agreed" || event.kind === "closed_no_change") {
    // The callable writes financial state, so reject converted history before
    // invoking it. The callable repeats this check transactionally for races.
    const preflight = await getDocFromServer(orderRef);
    if (!preflight.exists()) throw new Error("No se encontró el pedido.");
    const orderData = preflight.data() as Record<string, unknown>;
    if ((orderData.storeId ?? "") !== storeId) throw new Error("El pedido pertenece a otra tienda.");
    assertOrderNotConverted(orderData);
    await httpsCallable(functionsInstance(), "applyOrderIncidentFinancialEvent")({
      orderId, storeId, incidentId, event, resolution, replacement,
    });
    const saved = await getDocFromServer(orderRef);
    if (!saved.exists()) throw new Error("No se encontró el pedido.");
    return { order: migrateOrder({ ...saved.data(), id: orderId }), changedProductIds: [] };
  }
  await ensureIncidentCommitmentSnapshot(orderRef, storeId);
  const result = await runTransaction(db, async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists()) throw new Error("No se encontró el pedido.");
    const data = snap.data() as Record<string, unknown>;
    if ((data.storeId ?? "") !== storeId) throw new Error("El pedido pertenece a otra tienda.");
    // #563: a converted order is history — this transaction is closed for it.
    assertOrderNotConverted(data);
    const migrated = migrateOrder({ ...data, id: orderId });
    const incidents = [...(migrated.incidents ?? [])];
    const index = incidents.findIndex((existing) => existing.id === incidentId);
    if (index < 0) throw new Error("No se encontró la incidencia.");
    const existingEventRows = incidentEventRows(data, incidents);
    if (existingEventRows.some((saved) => saved.event.id === event.id)) {
      return { order: migrateOrder({ ...data, id: orderId }), changedProductIds: [] }; // idempotent retry
    }
    const incident = incidents[index];
    const state = incidentState(incident);
    const quantity = Math.max(1, Math.round(incident.quantity || 1));
    // ── Validity from derived state (fail closed on nonsense sequences). ──
    const kind = event.kind;
    // #560: a closed-without-change incident is history — no further actions.
    if (state.closedNoChange && kind !== "closed_no_change") {
      throw new Error("Esta incidencia está cerrada sin cambio y no admite más acciones.");
    }
    if (kind === "closed_no_change") {
      if (state.closedNoChange) {
        throw new Error("Esta incidencia ya está cerrada sin cambio.");
      }
      // Only a NOTHING-happened incident may close this way: any executed
      // fact (piece received, replacement delivered, refund handed back)
      // keeps its protections and its own flow.
      if (state.confirmed) {
        throw new Error("Esta incidencia ya tiene hechos ejecutados (recepción de la pieza, reemplazo o reembolso). No se puede cerrar sin cambio.");
      }
      if (!String(event.detail?.reason ?? "").trim()) {
        throw new Error("Escribe el motivo del cierre: la clienta desistió del cambio antes de que ocurriera algo.");
      }
    }
    if (kind === "resolution_agreed" && state.resolution && !state.confirmed) {
      // Review 23-nov (#461): an agreement that gets superseded leaves the
      // terms it replaced on the new event — the history keeps what was
      // agreed before. Runs before the re-agreement validation below so the
      // superseded evidence rides the event that survives it.
      const superseded = incident.replacement;
      event.detail = {
        ...(event.detail ?? {}),
        supersededResolution: state.resolution.kind,
        ...(superseded
          ? {
              supersededReplacementPriceCents: superseded.unitPriceCents,
              supersededReplacementChargeDifference: superseded.chargeDifference ? 1 : 0,
              ...(superseded.productId ? { supersededReplacementProductId: superseded.productId } : {}),
              ...(superseded.variantId ? { supersededReplacementColorId: superseded.variantId } : {}),
              ...(superseded.variantSizeId ? { supersededReplacementSizeId: superseded.variantSizeId } : {}),
            }
          : {}),
      };
    }
    if (kind === "resolution_agreed" && (state.resolution || !state.opened)) {
      // #461 (review 23-nov): a solution that can no longer be handed over —
      // the ficha changed after it was agreed — may be agreed again, read from
      // the FRESH product doc. A solution that can is append-only, as always.
      let stuck = false;
      if (state.opened && state.resolution && !state.confirmed) {
        const target = incident.resolution?.kind === "wait_restock"
          ? { productId: incident.productId }
          : { productId: incident.replacement?.productId };
        if (target?.productId) {
          const targetSnap = await tx.get(doc(db, "products", target.productId));
          stuck = agreedSolutionStuckReason(incident, targetSnap.exists() ? [{ ...targetSnap.data(), id: targetSnap.id } as Product] : []) !== null;
        } else {
          stuck = agreedSolutionStuckReason(incident, []) !== null;
        }
      }
      if (!state.opened || !stuck) throw new Error("Esta incidencia ya tiene una resolución acordada.");
    }
    // #203 r2: the AUTHORITATIVE money reconciliation happens HERE, against
    // the fresh order doc — the UI's numbers are only an estimate. The stored
    // resolution carries the sale adjustment (piece/difference at historical
    // price) and the reconciled refund obligation; refunds already committed
    // by other incidents reduce this one, so the same balance is never
    // committed twice.
    if (kind === "resolution_agreed" && resolution) {
      // F1 (r3 review): the HISTORICAL unit price is persisted on EVERY
      // resolution — sibling adjustments (upgrades included) must enter every
      // reconciliation, and orderMoney already prefers this field.
      resolution.saleAdjustmentUnitCents = incident.originalUnitPriceCents;
    }
    const needsDestination = kind === "resolution_agreed"
      && (resolution?.kind === "refund"
        || (resolution?.kind === "replacement_with_difference"
          && (replacement?.chargeDifference ?? false)
          && (replacement?.unitPriceCents ?? 0) < incident.originalUnitPriceCents));
    if (needsDestination) {
      // The clienta's explicit choice is REQUIRED server-side (r3): a refund
      // or a charged difference in her favor never defaults silently. An
      // ABSORBED difference moves no money to her — no destination needed.
      if (resolution?.destination !== "refund_pending" && resolution?.destination !== "credit_accepted") {
        throw new Error("Elige con la clienta el destino del importe: reembolso pendiente o crédito para sus pedidos.");
      }
      const destination = resolution.destination;
      const draft = { ...incident, resolution: { ...resolution, kind: resolution.kind }, ...(replacement ? { replacement } : {}) };
      const money = reconcileIncidentMoney(migrateOrder({ ...data, id: orderId }), draft);
      // Both operations carry the HISTORICAL unit price; how it enters the
      // sale adjustment depends on the kind (orderMoney decides).
      resolution.saleAdjustmentUnitCents = incident.originalUnitPriceCents;
      // #742: the residual is destination-independent — refund_pending books
      // it as cash-to-hand, credit_accepted reserves it as pending credit
      // (refundOwedCents stays 0, #189 intact) until the confirmation
      // releases it.
      const residual = money.refundOwedCents("refund_pending");
      if (destination === "credit_accepted") {
        resolution.refundOwedCents = 0;
        resolution.creditPendingCents = residual;
      } else {
        resolution.refundOwedCents = residual;
        resolution.creditPendingCents = undefined;
      }
      resolution.destination = destination;
    }
    // #212 F2 defense in depth: a replacement resolution MUST name the real
    // piece leaving stock — no stock-less defaults, no invented costs.
    if (kind === "resolution_agreed" && (resolution?.kind === "replacement_equivalent" || resolution?.kind === "replacement_with_difference")
      && !replacement?.productId) {
      throw new Error("Elige la pieza que entregas como reemplazo.");
    }
    if (kind === "confirmed" && (!state.resolution || state.confirmed)) {
      throw new Error("Confirma la resolución con la clienta antes de registrar recepción y entrega.");
    }
    if (kind === "repaired" && !state.confirmed) {
      throw new Error("Confirma la recepción de la pieza antes de repararla.");
    }
    if (["provider_replacement", "returned_to_sale", "written_off"].includes(kind)
      && state.pieceLocation !== "quarantined" && state.pieceLocation !== "repaired_held") {
      throw new Error("La pieza no está en cuarentena; registra primero su recepción.");
    }
    if (kind === "refund_executed") {
      if (!state.confirmed) throw new Error("Confirma la recepción de la pieza y entrega del reembolso antes de liquidarlo.");
      // Committed GROSS (never the pending remainder — returned is subtracted
      // exactly once below). Legacy transition: unit price × quantity.
      const owed = typeof incident.resolution?.refundOwedCents === "number"
        ? Math.max(0, incident.resolution.refundOwedCents)
        : (typeof incident.resolution?.refundUnitPriceCents === "number" && incident.resolution.refundUnitPriceCents > 0
          ? incident.resolution.refundUnitPriceCents * Math.max(1, Math.round(incident.quantity || 1))
          : 0);
      const returned = incidentsReturnedCentsOf(incident);
      const amount = typeof event.detail?.refundExecutedCents === "number" ? event.detail.refundExecutedCents : 0;
      if (amount <= 0) throw new Error("El importe devuelto debe ser mayor que cero.");
      if (amount > owed - returned) {
        throw new Error(`Solo quedan ${Math.max(0, owed - returned) / 100} pesos por devolver de este reembolso.`);
      }
    }
    if (kind === "provider_compensation" && !state.confirmed) {
      throw new Error("Confirma la incidencia antes de registrar al proveedor.");
    }
    if (kind === "provider_compensation" && (incident.events ?? []).some((saved) => saved.kind === "provider_compensation")) {
      throw new Error("La compensación del proveedor ya está registrada en esta incidencia.");
    }
    // #203 r2-criterio 1 / #380: at confirm, the applied credit that covered
    // the reconciled value is restituted to its origins AFTER this commit,
    // through the TRUSTED releaseCredit callable (the rules deny client
    // writes to the credit fields). See restituteIncidentCredit below — the
    // release is idempotent per event id and self-heals on retry.

    // ── Inventory effects (same commit; shortages abort the whole event).
    // Firestore requires EVERY read before ANY write: both product reads
    // happen first, then both writes.
    // #364: a piece of a design sold per color moves ITS COLOR's shelf
    // (variants[].quantityOnHand). The design-level quantityOnHand is dead for
    // those designs — writing it there makes pieces invisible (panel, alerts,
    // public catalog). Fail closed when a color is missing: never guess one.
    const changedProductIds: string[] = [];
    const quarantineProduct = incident.productId ? doc(db, "products", incident.productId) : null;
    if (kind === "confirmed") {
      // The PERSISTED resolution/replacement drive the confirm (parameters
      // only ride along with resolution_agreed) — the fresh doc is the truth
      // (review #212 F9: doc-first, never the incoming parameter).
      const agreed = incident.resolution ?? resolution;
      const target = agreed && agreed.kind !== "refund"
        ? (incident.replacement ?? replacement)
        : undefined;
      // #212 F4: wait_restock hands the restocked piece over at confirm — the
      // SAME piece leaves stock at its real stored cost, shortage included.
      // #364: the SAME COLOR when the incident is on a color line.
      // #461: the restocked piece is the incident's exact combination.
      const effectiveTarget = agreed?.kind === "wait_restock"
        ? (target ?? {
            productId: incident.productId, productName: incident.productName,
            unitPriceCents: incident.originalUnitPriceCents, unitCostCents: 0, chargeDifference: false,
            ...(incident.variantId ? { variantId: incident.variantId } : {}),
            ...(incident.variantSizeId ? { variantSizeId: incident.variantSizeId } : {}),
          })
        : target;
      if (quarantineProduct) {
        const productSnap = await tx.get(quarantineProduct);
        if (productSnap.exists() && (productSnap.data().storeId ?? "") !== storeId) {
          throw new Error("El producto pertenece a otra tienda.");
        }
      }
      let replacementRef: ReturnType<typeof doc> | null = null;
      let replacementVariants: Product["variants"] | null = null;
      if (effectiveTarget?.productId) {
        replacementRef = doc(db, "products", effectiveTarget.productId);
        const replacementSnap = await tx.get(replacementRef);
        if (!replacementSnap.exists()) throw new Error("No se encontró el producto de reemplazo.");
        if ((replacementSnap.data().storeId ?? "") !== storeId) throw new Error("El reemplazo pertenece a otra tienda.");
        const replacementData = replacementSnap.data() as Record<string, unknown>;
        const variants = replacementData.variants as Product["variants"];
        if (isVariantProduct({ variants })) {
          const variantId = effectiveTarget.variantId ?? (agreed?.kind === "wait_restock" ? incident.variantId : undefined);
          const variant = variants?.find((v) => v.id === variantId);
          if (!variantId || !variant) {
            // Legacy incident (agreed before colors) or a vanished color —
            // actionable error, no movement, never another color.
            throw new Error("El reemplazo se vende por color y esta resolución no dice cuál. Ajusta la existencia del color desde el catálogo y registra esta entrega manualmente.");
          }
          // #461: a color that sells by size hands over ONE combination — the
          // talla is required (never guessed) and the shelf it leaves is its own.
          const sizeId = effectiveTarget.variantSizeId ?? (agreed?.kind === "wait_restock" ? incident.variantSizeId : undefined);
          const sellsBySize = variantHasSizes(variant);
          if (sellsBySize && !sizeId) {
            throw new Error(
              `Esta solución se acordó sin talla y el color ${variant.color} ahora se vende por talla: no se puede confirmar así. Vuelve a acordar la solución eligiendo la talla que entregas.`
            );
          }
          if (!sellsBySize && sizeId) {
            throw new Error("Esa talla ya no se vende en ese color; revisa la incidencia.");
          }
          let nextVariants: Product["variants"] | null;
          if (sizeId) {
            const size = variant.sizes?.find((candidate) => candidate.id === sizeId);
            if (!size) throw new Error(`La talla elegida ya no existe en el color ${variant.color}.`);
            const onHand = typeof size.quantityOnHand === "number" ? size.quantityOnHand : 0;
            if (onHand < quantity) {
              throw new Error(`Solo hay ${onHand} pieza(s) disponible(s) de la talla ${size.size} del color ${variant.color}.`);
            }
            nextVariants = applyCombinationDelta({ variants }, variant.id, sizeId, -quantity, event.at);
          } else {
            const onHand = typeof variant.quantityOnHand === "number" ? variant.quantityOnHand : 0;
            if (onHand < quantity) throw new Error(`Solo hay ${onHand} pieza(s) disponible(s) del color ${variant.color}.`);
            nextVariants = applyVariantDelta({ variants }, variant.id, -quantity, event.at);
          }
          if (!nextVariants) throw new Error("El color del reemplazo ya no existe en este diseño.");
          replacementVariants = nextVariants;
        } else {
          if (effectiveTarget.variantId) throw new Error("Esa pieza ya no se vende por color; revisa el pedido.");
          const onHand = typeof replacementData.quantityOnHand === "number" ? replacementData.quantityOnHand : 0;
          if (onHand < quantity) throw new Error(`Solo hay ${onHand} pieza(s) disponible(s) del reemplazo.`);
        }
      }
      if (quarantineProduct) {
        tx.update(quarantineProduct, { quantityQuarantined: increment(quantity), updatedAt: event.at });
      }
      if (replacementRef && replacementVariants) {
        tx.update(replacementRef, { variants: replacementVariants, updatedAt: event.at });
        changedProductIds.push(effectiveTarget!.productId!);
      } else if (replacementRef) {
        tx.update(replacementRef, { quantityOnHand: increment(-quantity), updatedAt: event.at });
        changedProductIds.push(effectiveTarget!.productId!);
      }
    }
    // #203 r2: repairing does NOT release the piece — it stays in quarantine
    // until Fer explicitly authorizes the return to sale (or writes it off).
    // #364: the sellable return lands on the COLOR's shelf when the design
    // sells per color (or the incident names one) — the design-level shelf is
    // invisible there. A vanished/unresolvable color aborts with an
    // actionable error: never another color, never a silent design-level +1.
    if ((kind === "provider_replacement" || kind === "returned_to_sale") && quarantineProduct) {
      const productSnap = await tx.get(quarantineProduct);
      const data = (productSnap.exists() ? productSnap.data() : {}) as Record<string, unknown>;
      const variants = data.variants as Product["variants"];
      // #461: a piece sold with talla returns to ITS combination; one sold
      // without talla on a color that now sells by size returns «sin talla» to
      // the color (the ficha asks to distribute it) — never an invented talla.
      const nextVariants = incident.variantSizeId
        ? applyCombinationDelta({ variants }, incident.variantId!, incident.variantSizeId, quantity, event.at)
        : incident.variantId
          ? applyVariantDelta({ variants }, incident.variantId, quantity, event.at)
          : null;
      if (incident.variantId || isVariantProduct({ variants })) {
        if (!nextVariants) {
          throw new Error(
            incident.variantSizeId
              ? `La talla ${incident.variantSize ?? "registrada"} del color ${incident.variantColor ?? "registrado"} ya no existe en este diseño. No se puede devolver la pieza a la venta automáticamente: ajusta la existencia de la talla desde el catálogo y da de baja la pieza aquí.`
              : `El diseño se vende por color y ${incident.variantId ? `el color ${incident.variantColor ?? "registrado"} ya no existe` : "esta incidencia no tiene color"}. No se puede devolver la pieza a la venta automáticamente: ajusta la existencia del color desde el catálogo y da de baja la pieza aquí.`
          );
        }
        tx.update(quarantineProduct, { variants: nextVariants, quantityQuarantined: increment(-quantity), updatedAt: event.at });
      } else {
        tx.update(quarantineProduct, { quantityQuarantined: increment(-quantity), quantityOnHand: increment(quantity), updatedAt: event.at });
      }
      changedProductIds.push(incident.productId!);
    }
    if (kind === "written_off" && quarantineProduct) {
      tx.update(quarantineProduct, { quantityQuarantined: increment(-quantity), updatedAt: event.at });
    }
    // #203 r2: an executed refund at confirm can never exceed the committed
    // obligation (authoritative, recomputed above at agreement time).
    if (kind === "confirmed" && typeof event.detail?.refundExecutedCents === "number") {
      if (!Number.isSafeInteger(event.detail.refundExecutedCents) || event.detail.refundExecutedCents < 0) {
        throw new Error("El importe devuelto no es válido.");
      }
      const owed = typeof incident.resolution?.refundOwedCents === "number"
        ? Math.max(0, incident.resolution.refundOwedCents)
        : (typeof incident.resolution?.refundUnitPriceCents === "number" && incident.resolution.refundUnitPriceCents > 0
          ? incident.resolution.refundUnitPriceCents * Math.max(1, Math.round(incident.quantity || 1))
          : 0);
      if (event.detail.refundExecutedCents > owed) {
        throw new Error(`El reembolso comprometido es de ${owed / 100} pesos; no se puede devolver más.`);
      }
    }

    // #380 QA r3 (MAYOR-1): FREEZE the restitution obligation into the confirm
    // event itself. Recomputing it later reads a creditAppliedCents the
    // callable already decremented, so a retry after a partial release
    // under-counted (releasing obligation−2·partial and then "succeeding"
    // with the clienta short). The frozen figure is what the callable is
    // capped with and what completeness is judged against — forever.
    if (kind === "confirmed") {
      const restitutionCents = reconcileIncidentMoney(migrateOrder({ ...data, id: orderId }), incident).restitutionCents;
      // Stamped UNCONDITIONALLY (zero included): a hand-crafted figure can
      // never become a fabricated cap, and zero-obligation confirms are
      // frozen too (review r3 residuals 2–3).
      event.detail = { ...(event.detail ?? {}), restitutionCents: Math.max(0, restitutionCents) };
    }

    // ── Order doc: append the event (and the agreed resolution, once). ──
    // Review 23-nov: a new agreement that hands over no replacement piece
    // (refund, wait for restock) drops the stored one — keeping it left the
    // incident pointing at a piece that can no longer be delivered.
    const replacesAgreement = kind === "resolution_agreed" && !!resolution;
    const updated: OrderIncident = {
      ...incident,
      ...(replacesAgreement ? { resolution } : {}),
      ...(replacesAgreement && replacement ? { replacement } : {}),
      ...(replacesAgreement && !replacement ? { replacement: undefined } : {}),
      events: [...(incident.events ?? []), event],
    };
    const nextIncidents = incidents.map((existing, i) => (i === index ? updated : existing));
    const incidentEvents = [...existingEventRows, { incidentId, event }];
    const updatedAt = event.at;
    tx.update(orderRef, { incidentEvents: stripUndefined(incidentEvents), updatedAt });
    return { order: migrateOrder({ ...data, id: orderId, incidents: nextIncidents, incidentEvents, updatedAt }), changedProductIds };
  });
  // #380: the confirm's credit restitution runs post-commit. When it cannot
  // complete, the incident IS confirmed and this throws loudly — the retry
  // path above (idempotent on the event id) re-runs the release until the
  // clienta's saldo a favor is whole again.
  if (event.kind === "confirmed") {
    await restituteIncidentCredit({ orderId, storeId, incidentId, event });
    // #742: an accepted-credit incident's reservation releases with the
    // confirmation — the saldo a favor is now real. The commitment fields are
    // money (rules deny client writes), so the release rides the trusted,
    // idempotent callable; a failure here is loud and the retry only frees
    // the missing remainder (same discipline as the restitution above).
    const confirmedIncident = (result.order.incidents ?? []).find((saved) => saved.id === incidentId);
    if (typeof confirmedIncident?.resolution?.creditPendingCents === "number" && confirmedIncident.resolution.creditPendingCents > 0) {
      await httpsCallable(functionsInstance(), "releaseIncidentCreditReservation")({ storeId, orderId, incidentId });
    }
  }
  return result;
}

/**
 * #203 r2 / #380: restitute, through the TRUSTED releaseCredit callable, the
 * applied credit that a CONFIRMED incident must hand back to its origins.
 * Runs after the incident event commits; idempotent per event id (the
 * callable tags its entries `rel_<eventId>_`, and a ledger that already
 * carries them makes this a no-op), so the transaction's idempotent retry of
 * a confirmed event self-heals a restitution that failed mid-flight. The cap
 * is the incident's own obligation (reconciled exactly as the pre-#380
 * in-transaction code did: against the incident WITHOUT this confirm event).
 * A shortfall — an origin missing, foreign, or not mirroring the credit it
 * should return — is never silent: it throws with an actionable Spanish
 * message, mirroring the pre-#380 fail-closed aborts.
 */
async function restituteIncidentCredit(params: {
  orderId: string;
  storeId: string;
  incidentId: string;
  event: OrderIncidentEvent;
}): Promise<void> {
  const { db } = getFirebase();
  const { orderId, storeId, incidentId, event } = params;
  const snap = await getDoc(doc(db, "orders", orderId));
  if (!snap.exists()) return;
  const data = snap.data() as Record<string, unknown>;
  if ((data.storeId ?? "") !== storeId) return;
  const incidents = migrateOrder({ ...data, id: orderId }).incidents ?? [];
  const stored = incidents.find((existing) => existing.id === incidentId);
  if (!stored) return;
  const ledger = Array.isArray(data.creditLedger) ? (data.creditLedger as OrderCreditLedgerEntry[]) : [];
  // The FROZEN obligation stamped into the confirm event at confirmation
  // time (QA r3 MAYOR-1). Hand-seeded legacy docs without it fall back to a
  // fresh reconcile — the best available figure, exact for the first run.
  const storedConfirm = (stored.events ?? []).find((saved) => saved.id === event.id);
  const frozen = storedConfirm?.detail?.restitutionCents;
  const pre = { ...stored, events: (stored.events ?? []).filter((saved) => saved.id !== event.id) };
  // A frozen 0 is a FROZEN zero (no obligation ever) — only the absence of
  // the stamp (hand-seeded legacy docs) falls back to a fresh reconcile.
  const capCents = typeof frozen === "number" && Number.isSafeInteger(frozen) && frozen >= 0
    ? frozen
    : Math.max(0, reconcileIncidentMoney(migrateOrder({ ...data, id: orderId }), pre).restitutionCents);
  if (capCents <= 0) return;
  // The callable's budget is capCents − its own already-released tally, so
  // passing the FROZEN total makes each attempt release exactly the missing
  // remainder. Completeness is tagged (already landed) vs the frozen figure.
  const tagged = restitutionReleasedCents(ledger, event.id);
  if (tagged >= capCents) return; // whole — idempotent
  try {
    const result = await releaseCreditTrusted({ storeId, orderId, intentId: event.id, capCents, idPrefix: "rel_" });
    if (tagged + result.released < capCents) {
      throw new Error(
        `La incidencia quedó confirmada, pero solo se restituyeron ${(tagged + result.released) / 100} de los ${capCents / 100} pesos de saldo a favor que debían volver a la clienta. Revisa los pedidos origen del saldo (pueden faltar o no reflejar el crédito consumido) y reintenta la restitución desde la ficha de la incidencia.`
      );
    }
  } catch (error) {
    if (error instanceof Error && /solo se restituyeron/.test(error.message)) throw error;
    // Transport failure (callable down / network): the incident IS confirmed
    // and the release did not land — say so in Spanish with the pending
    // figure instead of leaking a raw `internal` at the operator (#413 UX).
    throw new Error(
      `La incidencia quedó confirmada, pero el movimiento del saldo a favor no se completó (quedan ${(capCents - tagged) / 100} pesos por devolver). Inténtalo de nuevo con el botón «Reintentar restitución» de la ficha.`
    );
  }
}

/** Σ money actually handed back (executed refunds) for this incident. */
function incidentsReturnedCentsOf(incident: OrderIncident): number {
  return (incident.events ?? []).reduce(
    (sum: number, event: OrderIncidentEvent) =>
      sum + ((event.kind === "confirmed" || event.kind === "refund_executed") && typeof event.detail?.refundExecutedCents === "number" && Number.isSafeInteger(event.detail.refundExecutedCents) ? event.detail.refundExecutedCents : 0),
    0
  );
}


/**
 * #184: assign part of a loose expense to a purchase or an order, atomically.
 * Validation against FRESH docs: the pending balance must cover the amount;
 * a purchase target must be OPEN (a received purchase's historical cost
 * allocations are never silently recalculated — asignar allí exige #202);
 * an order target must belong to the same store. Order assignments charge
 * the order via append-only `saleExpenses` (profit-only, never the sale
 * total nor the clienta's balance) in the SAME commit as the expense doc.
 * Idempotent by assignment id.
 */
export async function assignExpenseTx(params: {
  expenseId: string;
  storeId: string;
  assignment: ExpenseAssignment;
  /** For purchase targets: the purchase expense entry to append (native
   * sourcing path reuses the existing allocation machinery). */
  purchaseExpense?: { id: string; category: "sourcing_transport" | "other"; amount: number; description?: string; includeInInventoryCost?: boolean };
}): Promise<void> {
  const { db } = getFirebase();
  const { expenseId, storeId, assignment, purchaseExpense } = params;
  const expenseRef = doc(db, "expenses", expenseId);
  await runTransaction(db, async (tx) => {
    const expenseSnap = await tx.get(expenseRef);
    if (!expenseSnap.exists()) throw new Error("No se encontró el gasto.");
    const data = expenseSnap.data() as Record<string, unknown>;
    if ((data.storeId ?? "") !== storeId) throw new Error("El gasto pertenece a otra tienda.");
    const expense = { ...data, id: expenseId } as LooseExpense;
    const assignments = [...(expense.assignments ?? [])];
    if (assignments.some((existing) => existing.id === assignment.id)) return; // idempotent
    const { pendingAssignmentCents } = await import("../../lib/expenses");
    if (assignment.amountCents <= 0 || !Number.isSafeInteger(assignment.amountCents)) {
      throw new Error("El importe de la asignación debe ser mayor que cero.");
    }
    if (expense.supply) {
      throw new Error("Los suministros se distribuyen consumiéndolos, no asignándolos a compras o pedidos.");
    }
    if (pendingAssignmentCents(expense) < assignment.amountCents) {
      throw new Error(`Solo quedan ${pendingAssignmentCents(expense) / 100} pesos por asignar de este gasto.`);
    }
    const updatedAt = assignment.at;
    if (assignment.target.kind === "purchase") {
      const purchaseRef = doc(db, "purchases", assignment.target.purchaseId);
      const purchaseSnap = await tx.get(purchaseRef);
      if (!purchaseSnap.exists()) throw new Error("No se encontró la compra.");
      const purchaseData = purchaseSnap.data() as Record<string, unknown>;
      if ((purchaseData.storeId ?? "") !== storeId) throw new Error("La compra pertenece a otra tienda.");
      if (purchaseData.status === "received" || effectivePurchaseStatus(purchaseData as Purchase) === "received") {
        throw new Error("La compra ya está recibida: su costo histórico no se recalcula. Asigna el gasto por la vía de venta o registra el ajuste del periodo.");
      }
      const existingExpenses = Array.isArray(purchaseData.sourcingExpenses) ? (purchaseData.sourcingExpenses as unknown[]) : [];
      const nextExpenses = [...existingExpenses, ...(purchaseExpense ? [purchaseExpense] : [])];
      tx.update(purchaseRef, { sourcingExpenses: nextExpenses, updatedAt });
    } else {
      const orderRef = doc(db, "orders", assignment.target.orderId);
      const orderSnap = await tx.get(orderRef);
      if (!orderSnap.exists()) throw new Error("No se encontró el pedido.");
      const orderData = orderSnap.data() as Record<string, unknown>;
      if ((orderData.storeId ?? "") !== storeId) throw new Error("El pedido pertenece a otra tienda.");
      // #563: a converted order is history — this transaction is closed for it.
      assertOrderNotConverted(orderData);
      const charge: OrderSaleExpense = {
        id: `asg_${assignment.id}`,
        at: assignment.at,
        by: assignment.by,
        amountCents: assignment.amountCents,
        description: expense.description,
        expenseId,
        ...(assignment.allocations?.length ? { allocations: assignment.allocations } : {}),
      };
      tx.update(orderRef, { saleExpenses: arrayUnion(stripUndefined(charge)), updatedAt: assignment.at });
    }
    assignments.push(assignment);
    tx.update(expenseRef, { assignments: stripUndefined(assignments), updatedAt });
  });
}

/**
 * #184: consume supply units and charge the linked order, atomically.
 * Availability is validated against the FRESH expense doc (quantity can never
 * go negative); the charge is quantity × unit cost in exact cents and lands
 * on the order as append-only `saleExpenses` evidence. Idempotent by
 * consumption id.
 */
export async function consumeSupplyTx(params: {
  expenseId: string;
  storeId: string;
  consumption: SupplyConsumption;
  description?: string;
}): Promise<void> {
  const { db } = getFirebase();
  const { expenseId, storeId, consumption, description } = params;
  const expenseRef = doc(db, "expenses", expenseId);
  await runTransaction(db, async (tx) => {
    const expenseSnap = await tx.get(expenseRef);
    if (!expenseSnap.exists()) throw new Error("No se encontró el suministro.");
    const data = expenseSnap.data() as Record<string, unknown>;
    if ((data.storeId ?? "") !== storeId) throw new Error("El suministro pertenece a otra tienda.");
    const expense = { ...data, id: expenseId } as LooseExpense;
    if (!expense.supply) throw new Error("Este gasto no es un suministro.");
    if ((expense.supply.consumptions ?? []).some((existing) => existing.id === consumption.id)) return; // idempotent
    const { supplyAvailableQuantity, supplyChargeCents } = await import("../../lib/expenses");
    const { supplyEstimateCents } = await import("../../lib/packaging");
    if (consumption.quantity <= 0 || !Number.isSafeInteger(consumption.quantity)) {
      throw new Error("La cantidad a consumir debe ser mayor que cero.");
    }
    // #840 N1 (devolución Testing 13-dic): the lot's charge-relevant cost must
    // be verifiable BEFORE any write — a negative/non-finite amount or an
    // unreadable quantityInitial would otherwise charge Math.max(0, …) = $0.00
    // for real merchandise («unknown is never zero», «nothing incomplete
    // enables an authorization»). supplyEstimateCents is the shared guard.
    if (supplyEstimateCents(expense) == null) {
      throw new Error("El costo del lote no es verificable — revisa el gasto antes de consumir.");
    }
    if (supplyAvailableQuantity(expense) < consumption.quantity) {
      throw new Error(`Solo quedan ${supplyAvailableQuantity(expense)} disponibles de este suministro.`);
    }
    // Firestore requires every read before any write: the order (when linked)
    // is read first, then both writes land in one commit.
    let orderRef: ReturnType<typeof doc> | null = null;
    if (consumption.orderId) {
      orderRef = doc(db, "orders", consumption.orderId);
      const orderSnap = await tx.get(orderRef);
      if (!orderSnap.exists()) throw new Error("No se encontró el pedido.");
      const orderData = orderSnap.data() as Record<string, unknown>;
      if ((orderData.storeId ?? "") !== storeId) throw new Error("El pedido pertenece a otra tienda.");
      // #563: a converted order is history — this transaction is closed for it.
      assertOrderNotConverted(orderData);
      // #840 B4/N2 (devolución Testing 13-dic): only a sale-committed order
      // admits a physical consumption — the in-tx re-check covers races and
      // the legacy `status` field (asked/quoted/cancelled inherit).
      // #915 inc.1: a DELIVERED order also admits the forgotten packaging —
      // but the saleExpense charge lands on the close's delivery month, so
      // the month must be provable AND open: an authorized close seals the
      // valuation and the correction travels the close-adjustment path.
      const { effectiveOrderStatus } = await import("../../lib/orders");
      const orderStatus = effectiveOrderStatus(orderData);
      if (orderStatus !== "confirmed" && orderStatus !== "preparing" && orderStatus !== "ready") {
        if (orderStatus === "delivered") {
          const deliveryDate = effectiveDeliveryDate(orderData as Order);
          if (!deliveryDate) {
            throw new Error("El pedido está entregado pero su fecha de entrega no es verificable; registra la evidencia de entrega antes de consumir empaques.");
          }
          const period = deliveryDate.slice(0, 7);
          // #917: canonical one-read barrier (legacy scan only as fallback).
          if (await periodHasAuthorizedClose(tx, db, storeId, period)) {
            throw new Error(
              `El pedido se entregó en ${period} y ese mes ya tiene un cierre autorizado: el cargo de empaques se registra por la vía del ajuste de cierre, no aquí.`
            );
          }
        } else {
          throw new Error("Solo un pedido confirmado admite consumo de empaques.");
        }
      }
    }
    const updatedAt = consumption.at;
    const nextSupply = {
      ...expense.supply,
      consumptions: [...(expense.supply.consumptions ?? []), consumption],
    };
    tx.update(expenseRef, { supply: stripUndefined(nextSupply), updatedAt });
    if (orderRef) {
      const charge: OrderSaleExpense = {
        id: `sup_${consumption.id}`,
        at: consumption.at,
        by: consumption.by,
        amountCents: supplyChargeCents(consumption, expense),
        description: description ?? expense.description,
        expenseId,
        supplyConsumptionId: consumption.id,
      };
      tx.update(orderRef, { saleExpenses: arrayUnion(stripUndefined(charge)), updatedAt: consumption.at });
    }
  });
}

/**
 * #333: register ONE delivery event — append-only, id-idempotent evidence of
 * pieces handed to the clienta. Validity derives from the FRESH order doc:
 * an event may never deliver more than the still-pending pieces (concurrent
 * deliveries abort instead of over-delivering), and a cancelled order admits
 * none. The event NEVER touches money or stock: the reservation already took
 * the pieces when the order was confirmed, and cobros keep their own dates.
 * When the event completes the order, the SAME commit moves it to "delivered"
 * — honoring the #165/#168 gate (an uncovered saldo demands the operator's
 * explicit confirmation and is stamped as evidence).
 */
export async function registerDeliveryTx(params: {
  orderId: string;
  storeId: string;
  delivery: OrderDelivery;
  confirmDeliveredWithBalance?: boolean;
}): Promise<Order> {
  const { db } = getFirebase();
  const { orderId, storeId, delivery } = params;
  const user = getFirebase().auth.currentUser;
  if (!user) throw new Error("Se necesita sesión para registrar entregas.");
  const orderRef = doc(db, "orders", orderId);
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists()) throw new Error("No se encontró el pedido.");
    const data = snap.data() as Record<string, unknown>;
    if ((data.storeId ?? "") !== storeId) throw new Error("El pedido pertenece a otra tienda.");
    // #563: a converted order is history — this transaction is closed for it.
    assertOrderNotConverted(data);
    if (data.orderStatus === "cancelled") throw new Error("Un pedido cancelado no admite entregas.");
    const deliveries = Array.isArray(data.deliveries) ? [...(data.deliveries as OrderDelivery[])] : [];
    // Idempotent retry: the same intent id already landed — nothing to do.
    if (deliveries.some((existing) => existing.id === delivery.id)) {
      return migrateOrder({ ...data, id: orderId });
    }
    const fresh = migrateOrder({ ...data, id: orderId });
    const validation = deliveryValidationError(fresh, delivery);
    if (validation) throw new Error(validation);
    // #918: seal each delivered line's HISTORICAL cost at delivery time —
    // the close reads the cost from this append-only evidence (backend
    // truth), never from the mutable `items[].cost` a direct SDK write could
    // recost. Unknown cost stays absent, never invented as zero.
    const sealedLines = delivery.lines.map((line) => {
      const item = deliveryValuationItem(orderItems(fresh), line);
      const cost = item && typeof item.cost === "number" && Number.isFinite(item.cost) && item.cost >= 0 ? item.cost : undefined;
      return cost === undefined ? line : { ...line, unitCostCents: orderAmountCents(cost, 1) };
    });
    deliveries.push({ ...delivery, lines: sealedLines });
    const next: Record<string, unknown> = {
      deliveries: stripUndefined(deliveries),
      updatedAt: new Date().toISOString(),
      // Bump the revision so a form opened BEFORE this delivery cannot save
      // its stale status over the evidence (it aborts stale and reloads) —
      // same discipline as any other order transition.
      revision: (typeof data.revision === "number" ? data.revision : 0) + 1,
    };
    const becomesDelivered =
      orderFullyDelivered({ ...fresh, deliveries: [...deliveries] }) &&
      effectiveOrderStatus(fresh) !== "delivered";
    if (orderFullyDelivered({ ...fresh, deliveries: [...deliveries] })) {
      next.orderStatus = "delivered";
    }
    // The saldo gate fires on the TRANSITION to delivered (like the save
    // path) — an already-delivered order keeps its original authorization.
    if (becomesDelivered) {
      const docMoney = {
        accumulatorCents: fresh.paymentsReceivedCents ?? 0,
        receivedCents: docReceivedCents(fresh),
      };
      if (deliveryWithBalanceBlocked(fresh, docMoney)) {
        if (!params.confirmDeliveredWithBalance) {
          throw new DeliveryWithBalanceError(uncoveredBalanceCents(fresh, docMoney));
        }
        next.deliveredWithBalanceCents = uncoveredBalanceCents(fresh, docMoney);
        next.deliveredWithBalanceConfirmedAt = new Date().toISOString();
        next.deliveredWithBalanceConfirmedBy = user.uid;
      }
    }
    tx.update(orderRef, next);
    return migrateOrder({ ...data, id: orderId, ...next });
  });
}

// ── #373: patch-based writes (never a stale full document) ──────────────────

/** One membership change, applied as a FIELD PATCH on the live docs. */
export type MembershipChange =
  | { kind: "invite"; email: string }
  | { kind: "remove"; memberUid: string }
  | { kind: "transfer"; memberUid: string };

/**
 * #373 (corte Membresías): invite/remove/transfer used to persist the WHOLE
 * store from the clone the tab opened with — a concurrent member add was
 * silently expelled and storefront/pricing edits reverted (the 2026-08
 * incident class). This transaction touches ONLY the membership fields, with
 * arrayUnion/arrayRemove (atomic per field) on BOTH planes (stores +
 * adminStores — the control plane the rules read), validating against the
 * FRESH docs. Returns the post-change membership so the local dispatch does
 * not replay a stale list.
 */
export async function applyMembershipChangeTx(
  storeId: string,
  change: MembershipChange
): Promise<{ memberUids?: string[]; pendingInvites?: string[]; ownerUid?: string }> {
  const { db } = getFirebase();
  const storeRef = doc(db, "stores", storeId);
  const adminRef = doc(db, "adminStores", storeId);
  const at = new Date().toISOString();
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(storeRef);
    if (!snap.exists()) throw new Error("No se encontró la tienda.");
    const fresh = snap.data() as { memberUids?: string[]; ownerUid?: string; pendingInvites?: string[] };
    const members = fresh.memberUids ?? [];
    if (change.kind === "invite") {
      const canonical = normalizeEmail(change.email.trim().toLowerCase());
      tx.update(storeRef, { pendingInvites: arrayUnion(canonical), updatedAt: at });
      tx.update(adminRef, { pendingInvites: arrayUnion(canonical), updatedAt: at });
      return { pendingInvites: Array.from(new Set([...(fresh.pendingInvites ?? []), canonical])) };
    }
    if (change.kind === "remove") {
      if (fresh.ownerUid === change.memberUid) {
        throw new Error("La dueña de la tienda no puede salir de ella; transfiere la propiedad primero.");
      }
      if (!members.includes(change.memberUid)) return {}; // already gone — idempotent
      tx.update(storeRef, { memberUids: arrayRemove(change.memberUid), updatedAt: at });
      tx.update(adminRef, { memberUids: arrayRemove(change.memberUid), updatedAt: at });
      return { memberUids: members.filter((uid) => uid !== change.memberUid) };
    }
    if (!members.includes(change.memberUid)) {
      throw new Error("Esa persona debe ser miembro de la tienda antes de recibirla.");
    }
    if (fresh.ownerUid === change.memberUid) return {}; // already the owner
    tx.update(storeRef, { ownerUid: change.memberUid, updatedAt: at });
    tx.update(adminRef, { ownerUid: change.memberUid, updatedAt: at });
    return { ownerUid: change.memberUid };
  });
}

/**
 * #373 (backfill): normalize legacy pendingInvites against the FRESH list
 * (never the cached clone), writing both planes only when something really
 * changed. A concurrent invite added since the local snapshot survives.
 */
export async function normalizePendingInvitesTx(storeId: string): Promise<string[] | null> {
  const { db } = getFirebase();
  const storeRef = doc(db, "stores", storeId);
  const adminRef = doc(db, "adminStores", storeId);
  const at = new Date().toISOString();
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(storeRef);
    if (!snap.exists()) return null;
    const invites = (snap.data().pendingInvites as string[] | undefined) ?? [];
    const normalized = Array.from(new Set(invites.map(normalizeEmail)));
    if (normalized.length === invites.length && invites.every((e, i) => e === normalized[i])) return null;
    tx.update(storeRef, { pendingInvites: normalized, updatedAt: at });
    tx.update(adminRef, { pendingInvites: normalized, updatedAt: at });
    return normalized;
  });
}

/**
 * #373 (corte Productos): the editor's save lands as a MERGE against the
 * FRESH doc — untouched operational fields (stock, cost, quarantine) carry
 * the concurrent reception/order movements, intentional edits land as
 * deltas (see lib/productMerge). Tombstone intents (#355 color transitions)
 * map to deleteField. Returns the merged product for the local dispatch.
 */
export async function saveProductPreservingConcurrentTx(
  baseline: Product | undefined,
  next: Product,
  /** #335: who saves — enables the atomic price-change trail. */
  user?: { uid: string; email?: string | null },
  updatedAt?: string
): Promise<Product> {
  const { db } = getFirebase();
  const ref = doc(db, "products", next.id);
  const at = updatedAt ?? new Date().toISOString();
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists() && (snap.data().storeId ?? "") !== next.storeId) {
      throw new Error("El producto pertenece a otra tienda.");
    }
    const fresh = snap.exists() ? ({ ...snap.data(), id: next.id } as Product) : undefined;
    const merged = mergeProductOperational(baseline, next, fresh);
    const clean = stripUndefined({ ...merged, updatedAt: at }) as Record<string, unknown>;
    // Tombstones: an explicit undefined (own property) is a delete intent —
    // merge alone would keep the stale side alive forever (#355 discipline).
    for (const key of ["quantityOnHand", "variants"] as const) {
      if (Object.prototype.hasOwnProperty.call(merged, key) && merged[key] === undefined) {
        clean[key] = deleteField();
      }
    }
    tx.set(ref, clean, { merge: true });
    // #335 ∩ #373 (merge): price events land in the SAME transaction — the
    // trail can never diverge from the price, and the concurrent-safe merge
    // decides the write. Baseline prices are the "previous" the operator saw.
    if (user) {
      for (const event of buildManualPriceEvents({
        storeId: next.storeId,
        productId: next.id,
        updatedAt: at,
        uid: user.uid,
        email: user.email,
        previous: { prices: fresh?.prices ?? baseline?.prices },
        next: { prices: next.prices },
      })) {
        tx.set(doc(db, "priceEvents", event.id), event as unknown as Record<string, unknown>);
      }
    }
    return { ...merged, updatedAt: at };
  });
}

/** #373: the purchase changed elsewhere since this tab loaded it. */
export class StalePurchaseError extends Error {
  constructor() {
    super("La compra cambió en otra pestaña o dispositivo. Vuelve a abrirla antes de guardar.");
  }
}

/**
 * #373 (corte Compras): purchases get the orders' revision contract — a save
 * from a stale clone is REJECTED instead of silently winning, and append-only
 * evidence assigned concurrently (sourcing expenses) plus the receive flow's
 * own fields (status, receivedAt) carry verbatim from the fresh doc.
 */
export async function savePurchaseTx(
  purchase: Purchase,
  expectedRevision: number | null,
  baseline?: Purchase
): Promise<Purchase> {
  const { db } = getFirebase();
  const ref = doc(db, "purchases", purchase.id);
  const at = new Date().toISOString();
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists() && (snap.data().storeId ?? "") !== purchase.storeId) {
      throw new Error("La compra pertenece a otra tienda.");
    }
    const freshRevision = typeof snap.data()?.revision === "number" ? (snap.data()!.revision as number) : undefined;
    if (!snap.exists()) {
      if (expectedRevision != null) throw new StalePurchaseError();
      const saved: Purchase = { ...purchase, revision: 1, updatedAt: at };
      tx.set(ref, stripUndefined(saved) as Record<string, unknown>);
      return saved;
    }
    if (freshRevision !== undefined || expectedRevision != null) {
      if (expectedRevision !== (freshRevision ?? null)) throw new StalePurchaseError();
    }
    const freshData = snap.data() as Record<string, unknown>;
    // #373 r2: `sourcingExpenses` is OWNED by the purchase form (add/edit/
    // remove via «+ Agregar gasto») — a verbatim carry silently reverted the
    // operator's own second save (review bloqueante). With the form's
    // BASELINE, the form's list is the intent and anything the baseline never
    // saw (a concurrent assignExpenseTx append, another tab) rides along.
    // Without a baseline (other callers), it stays verbatim — untouched.
    const freshExpenses = freshData.sourcingExpenses as Purchase["sourcingExpenses"] | undefined;
    let sourcingExpenses: Purchase["sourcingExpenses"];
    if (baseline) {
      const known = new Set((baseline.sourcingExpenses ?? []).map((expense) => expense.id));
      const unseen = (freshExpenses ?? []).filter((expense) => !known.has(expense.id));
      sourcingExpenses = unseen.length
        ? [...(purchase.sourcingExpenses ?? []), ...unseen]
        : purchase.sourcingExpenses;
    } else {
      sourcingExpenses = freshExpenses ?? purchase.sourcingExpenses;
    }
    // Verbatim carry: fields owned by the receive flow, never by the form.
    const carried: Record<string, unknown> = {};
    for (const key of ["status", "receivedAt"]) {
      if (freshData[key] !== undefined) carried[key] = freshData[key];
    }
    if (sourcingExpenses !== undefined) carried.sourcingExpenses = sourcingExpenses;
    const saved: Purchase = {
      ...purchase,
      ...carried,
      revision: (freshRevision ?? 0) + 1,
      updatedAt: at,
    };
    tx.set(ref, stripUndefined(saved) as Record<string, unknown>, { merge: true });
    return saved;
  });
}

/**
 * #211: persist ONE confirmed supplier-code → product association. The doc id
 * encodes the full identity, so a retry (same intent) is a plain overwrite of
 * the same doc — never a duplicate. Store-scoped; future captures only.
 */
export async function confirmSupplierLinkTx(params: {
  storeId: string;
  supplierId: string;
  code: string;
  productId: string;
  productName: string;
  confirmedBy: string;
}): Promise<SupplierProductLink> {
  const { db } = getFirebase();
  // #211 r2 M3: «/» cannot travel in a Firestore doc id — reject the code
  // BEFORE the SDK throws an opaque invalid-reference error.
  if (params.code.includes("/")) {
    throw new Error("El código del ticket contiene un carácter no válido («/»). Quita la diagonal e inténtalo de nuevo.");
  }
  const link: SupplierProductLink = {
    id: linkDocId(params.storeId, params.supplierId, params.code),
    storeId: params.storeId,
    supplierId: params.supplierId,
    code: params.code,
    // #211 r2 M1: derive from the code itself — splitting the doc id broke
    // codes that themselves contain «__» (the suggestion never fired).
    normalizedCode: normalizeSupplierCode(params.code),
    productId: params.productId,
    productName: params.productName,
    confirmedAt: new Date().toISOString(),
    confirmedBy: params.confirmedBy,
  };
  await setDoc(doc(db, "supplierLinks", link.id), link);
  return link;
}

/** #211: forget an association (the operator removed it) — future captures
 * stop suggesting; purchases that already used it keep their product. */
export async function revokeSupplierLinkTx(storeId: string, supplierId: string, code: string): Promise<void> {
  const { db } = getFirebase();
  await deleteDoc(doc(db, "supplierLinks", linkDocId(storeId, supplierId, code)));
}

/**
 * #129 (etapa lista): read the payment records of SEVERAL orders on demand —
 * the monthly close preview collects cobros by their real date. One getDocs
 * per order (no listener); only the preview's own action pays for it.
 */
// ─── #630 r2: adopted (frozen) transition cost bases ─────────────────────────

/** #630: a store's ADOPTED transition cost base for one (product, variant)
 * dimension — the catalog cost that governed when the recognized line first
 * adopted it. Deterministic id `${storeId}__${productId}__${variantId ?? "-"}`;
 * create-only and immutable by rule: the base never tracks the live catalog
 * afterwards (a later catalog edit must not rewrite historical utility). */
export type AdoptedCostBaseDoc = {
  id: string;
  storeId: string;
  productId: string;
  variantId: string | null;
  unitCost: number;
  provenance: "catalog_at_adoption";
  adoptedAt: string;
  adoptedBy: string;
};

export function adoptedCostBaseDocId(storeId: string, productId: string, variantId?: string): string {
  return `${storeId}__${productId}__${variantId ?? "-"}`;
}

export async function loadAdoptedCostBases(storeId: string, fromServer = false): Promise<Array<AdoptedCostBaseDoc & { id: string }>> {
  const { db } = getFirebase();
  const snap = await (fromServer ? getDocsFromServer : getDocs)(query(collection(db, "costBases"), where("storeId", "==", storeId)));
  if (fromServer && snap.metadata.hasPendingWrites) throw new CloseSourcesConflict();
  return snap.docs.map((entry) => ({ ...(entry.data() as AdoptedCostBaseDoc), id: entry.id }));
}

/** Seal the adoption ONCE — idempotent: when the doc already exists (another
 * session raced) the EXISTING frozen base returns untouched, never edited. */
export async function adoptCostBase(base: AdoptedCostBaseDoc): Promise<AdoptedCostBaseDoc & { id: string }> {
  const { db } = getFirebase();
  const ref = doc(db, "costBases", base.id);
  return runTransaction(db, async (tx) => {
    const current = await tx.get(ref);
    if (current.exists()) return { ...(current.data() as AdoptedCostBaseDoc), id: current.id };
    tx.set(ref, base as unknown as Record<string, unknown>);
    return base;
  });
}

export async function loadOrderPaymentsDocs(orderIds: string[], fromServer = false): Promise<Record<string, OrderPayment[]>> {
  const { db } = getFirebase();
  const result: Record<string, OrderPayment[]> = {};
  const batchSize = fromServer ? 8 : 1;
  for (let start = 0; start < orderIds.length; start += batchSize) {
    await Promise.all(orderIds.slice(start, start + batchSize).map(async (orderId) => {
      const snap = await (fromServer ? getDocsFromServer : getDocs)(collection(db, "orders", orderId, "payments"));
      if (fromServer && snap.metadata.hasPendingWrites) throw new CloseSourcesConflict();
      result[orderId] = snap.docs.map((doc) => ({ ...(doc.data() as OrderPayment), id: doc.id }));
    }));
  }
  return result;
}

/**
 * #132 (FER-17): persist Fer's CONFIRMED monthly ranking. Append-only by
 * construction — the doc id encodes store+month+revision, so a late-refund
 * re-confirmation is a NEW doc and confirmed history is never rewritten.
 */
export async function saveRankingConfirmationTx(confirmation: RankingConfirmation): Promise<void> {
  const { db } = getFirebase();
  await setDoc(doc(db, "rankingConfirmations", confirmation.id), confirmation as unknown as Record<string, unknown>);
}

/** #132: the latest confirmation stored for a store+month (highest revision). */
export async function loadRankingConfirmation(
  storeId: string,
  year: number,
  month: number
): Promise<RankingConfirmation | null> {
  const { db } = getFirebase();
  const snap = await getDocs(
    query(
      collection(db, "rankingConfirmations"),
      where("storeId", "==", storeId),
      where("year", "==", year),
      where("month", "==", month)
    )
  );
  const docs = snap.docs.map((d) => d.data() as RankingConfirmation);
  if (docs.length === 0) return null;
  return docs.sort((a, b) => b.revision - a.revision)[0];
}

/** Deterministic doc id: store + month + revision (append-only versions). */
export function rankingConfirmationId(storeId: string, year: number, month: number, revision: number): string {
  return `${storeId}__${year}-${String(month).padStart(2, "0")}${revision > 1 ? `__r${revision}` : ""}`;
}

/**
 * #524: convert a confirmed order into a point's first surtido
 * («Usar como surtido inicial»). The TRUSTED convertOrderToFirstSurtido
 * callable owns the whole movement in one Admin transaction (order link,
 * point entries with exact cents, operation evidence); this wrapper only
 * checks the call shape so an obvious client bug fails fast with a clear
 * message instead of a callable round-trip. Idempotent per intentId: a
 * retry after success reports alreadyConverted and writes nothing.
 * #568 (PO 28-nov): when the order carries a delivery ledger, the callable
 * requires Fer's explicit confirmation that every piece stayed at the point.
 */
export async function convertOrderToFirstSurtidoTx(params: {
  storeId: string;
  pointId: string;
  orderId: string;
  physicalDate: string;
  intentId: string;
  piecesStayedAtPoint?: boolean;
}): Promise<ConvertOrderResult> {
  const { storeId, pointId, orderId, physicalDate, intentId, piecesStayedAtPoint } = params;
  if (!storeId || !pointId || !orderId || !intentId) {
    throw new Error("La conversión necesita tienda, punto, pedido e identificador de intento.");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(physicalDate)) {
    throw new Error("La fecha física de entrega no es válida.");
  }
  return convertOrderTrusted({
    storeId,
    pointId,
    orderId,
    physicalDate,
    intentId,
    ...(piecesStayedAtPoint === undefined ? {} : { piecesStayedAtPoint }),
  });
}

/** #631: load the period's reconciliation (null = sin cotejar todavía). */
export async function loadCloseReconciliation(
  storeId: string,
  period: string,
  fromServer = false,
): Promise<CloseReconciliationDoc | null> {
  const { db } = getFirebase();
  const snap = await (fromServer ? getDocFromServer : getDoc)(doc(db, "closeReconciliations", closeReconciliationDocId(storeId, period)));
  if (fromServer && snap.metadata.hasPendingWrites) throw new CloseSourcesConflict();
  if (!snap.exists()) return null;
  return { ...(snap.data() as CloseReconciliationDoc), id: snap.id };
}

/** #631: save the reconciliation with optimistic concurrency (#373 idiom) —
 * a save from a stale clone throws a typed conflict instead of silently
 * winning. Rules enforce owner-only writes for the store. */
export async function saveCloseReconciliation(
  doc_: CloseReconciliationDoc & { deleteFields?: Array<"observed" | "personalCardCharges" | "priorDistributionTransfers"> }
): Promise<CloseReconciliationDoc> {
  const { db } = getFirebase();
  const ref = doc(db, "closeReconciliations", doc_.id);
  const saved = await runTransaction(db, async (tx) => {
    const current = await tx.get(ref);
    if (current.exists() && (current.get("revision") as number) !== doc_.revision) {
      throw new Error("CONFLICT: la conciliación cambió en otra sesión; recarga y vuelve a intentar.");
    }
    // #632: an older build (e.g. the one still serving production during a
    // deploy) saves from ITS OWN document shape — a full replace would erase
    // fields it does not know about, like the statement confirmation. Merge:
    // keep every stored key this build does not manage, then overlay ours.
    const currentData = current.exists() ? ((current.data() as Record<string, unknown>) ?? {}) : {};
    const { deleteFields = [], ...document } = doc_;
    const next: Record<string, unknown> = { ...currentData, ...document, revision: doc_.revision + 1 };
    // A known field can be intentionally cleared. Keep forward-compatible
    // unknown keys by default, but honor explicit deletions from this editor.
    for (const field of deleteFields) delete next[field];
    tx.set(ref, next as unknown as Record<string, unknown>);
    return next;
  });
  return saved as CloseReconciliationDoc;
}

/** #632: every reconciliation of the store (for the card-cycle view: personal
 * charges and statement confirmations across periods). */
export async function loadCloseReconciliations(
  storeId: string
): Promise<Array<CloseReconciliationDoc>> {
  const { db } = getFirebase();
  const snap = await getDocs(
    query(collection(db, "closeReconciliations"), where("storeId", "==", storeId))
  );
  return snap.docs.map((d) => ({ ...(d.data() as CloseReconciliationDoc), id: d.id }));
}

/** #654: save the statement-import draft/confirmation built by the pure
 * model. The doc id is deterministic (store + file fingerprint), so a
 * re-import of the same file lands on the same document — structural
 * dedupe, no retries duplicating evidence. */
export async function saveStatementImport(doc_: StatementImportDoc): Promise<StatementImportDoc> {
  const { db } = getFirebase();
  const ref = doc(db, "statementImports", doc_.id);
  const current = await getDoc(ref);
  // A confirmed import is immutable evidence: a retry after confirmation is
  // rejected instead of rewriting (append-only, like every money record).
  if (current.exists() && current.get("status") === "confirmada") {
    throw new Error("Ese estado ya fue confirmado; la evidencia confirmada no se reescribe.");
  }
  // The rules seal the transition borrador → confirmada as two writes: a
  // draft create, then the owner-signed confirmation update. A single create
  // of a `confirmada` doc would bypass that signature contract.
  const { confirmedBy: _sealed, ...draftRest } = doc_;
  await setDoc(ref, { ...draftRest, status: "borrador" } as unknown as Record<string, unknown>);
  await setDoc(ref, doc_ as unknown as Record<string, unknown>, { merge: true });
  return doc_;
}

/** #654: the store's statement imports (drafts + confirmed evidence). */
export async function loadStatementImports(
  storeId: string,
): Promise<Array<StatementImportDoc>> {
  const { db } = getFirebase();
  const snap = await getDocs(
    query(collection(db, "statementImports"), where("storeId", "==", storeId))
  );
  return snap.docs.map((d) => ({ ...(d.data() as StatementImportDoc), id: d.id }));
}

/** #654: discard a temporary draft (retention). Confirmed evidence is never
 * deleted; the model already refuses non-drafts. */
export async function deleteStatementImportDraft(doc_: StatementImportDoc): Promise<void> {
  if (!canDeleteImport(doc_)) {
    throw new Error("Sólo un borrador se puede descartar; la evidencia confirmada se conserva.");
  }
  const { db } = getFirebase();
  await deleteDoc(doc(db, "statementImports", doc_.id));
}

/** #866 QA: signature of the period's close EVIDENCE — the reconciliation's
 * revision/updatedAt plus the latest close's identity/version. Pure; used to
 * tell an external write (another session sealing the period or saving the
 * reconciliation) from a no-op re-delivery of the same state. */
export function closeEvidenceSignature(
  reconciliation: Pick<CloseReconciliationDoc, "revision" | "updatedAt"> | null | undefined,
  close: { id: string; version?: number } | null | undefined,
): string {
  return `recon:${reconciliation?.revision ?? "none"}:${reconciliation?.updatedAt ?? "none"}`
    + `|close:${close?.id ?? "none"}:${close?.version ?? "none"}`;
}

/** #866 QA: watch the period's close evidence for EXTERNAL writes while the
 * close screen stays mounted — a period sealed in another session must not
 * keep rendering as a preliminary estimate, and a reconciliation saved
 * elsewhere must not stay hidden behind the session cache. Bounded: one
 * document plus one per-period closes query, unsubscribed by the caller.
 * Snapshots with local pending writes (this session's own saves) are
 * ignored; this session's acknowledged saves may cost one redundant
 * server-directed reload, never a stale figure. */
export function watchCloseEvidence(
  storeId: string,
  period: string,
  onExternalChange: () => void,
): () => void {
  const { db } = getFirebase();
  let reconPart = "recon:none:none";
  let closePart = "close:none:none";
  let reconReady = false;
  let closeReady = false;
  let baseline = "";
  const reconcileSig = () => {
    // Arm only after BOTH listeners delivered their initial snapshot —
    // otherwise the second one's arrival would read as a change.
    if (!reconReady || !closeReady) return;
    const signature = `${reconPart}|${closePart}`;
    if (!baseline) {
      baseline = signature;
      return;
    }
    if (signature !== baseline) {
      baseline = signature;
      onExternalChange();
    }
  };
  const unsubs = [
    onSnapshot(
      doc(db, "closeReconciliations", closeReconciliationDocId(storeId, period)),
      { includeMetadataChanges: true },
      (snap) => {
        if (snap.metadata.hasPendingWrites) return;
        const data = snap.exists() ? (snap.data() as CloseReconciliationDoc) : null;
        reconPart = `recon:${data?.revision ?? "none"}:${data?.updatedAt ?? "none"}`;
        reconReady = true;
        reconcileSig();
      },
    ),
    onSnapshot(
      query(collection(db, "closes"), where("storeId", "==", storeId), where("period", "==", period)),
      { includeMetadataChanges: true },
      (snap) => {
        if (snap.metadata.hasPendingWrites) return;
        const latest = snap.docs
          .map((d) => ({ ...(d.data() as { version?: number }), id: d.id }))
          .sort((a, b) => (b.version ?? 0) - (a.version ?? 0))[0];
        closePart = `close:${latest?.id ?? "none"}:${latest?.version ?? "none"}`;
        closeReady = true;
        reconcileSig();
      },
    ),
  ];
  return () => unsubs.forEach((unsub) => unsub());
}
