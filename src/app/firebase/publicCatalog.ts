import type { StoreType, Storefront } from "../../types";
import { FIREBASE_DEV_PROJECT_ID } from "./projectIds";
import { FIREBASE_EMULATOR_ENABLED } from "./environment";

/** Coarse stock signal — never an exact count. */
export type PublicStockSignal = "agotado" | "pocas" | "disponible";

/** Public tier as seen by visitors: label, order and informative minimums. */
export type PublicPriceTier = {
  id: string;
  label: string;
  order: number;
  minPieces?: number;
  minAmount?: number;
};

// Anonymous public-catalog loader over the Firestore REST API — the public
// storefront entry must not ship the Firebase SDK (the admin entry keeps it).
// A visitor at /catalogo/:slug has NO session; they read the three public
// projection collections, which carry only public-safe fields. Errors
// propagate to the caller — this is a user-facing path and silent failures
// are wrong.
//
// Read budget per visit: storefront + catalog = 2 reads. Opening a product = +1.

export type PublicCategory = {
  id: string;
  name: string;
  slug: string;
  description?: string | null;
  imageUrl?: string | null;
  sortOrder: number;
};

/** #124: one color of a design, public view — name + photo + a coarse
 * availability signal (never counts, never costs). #461: colors that sell by
 * size list their public sizes with a coarse signal per combination. */
export type PublicProductVariant = {
  id: string;
  color: string;
  imageUrl: string | null;
  stockSignal: PublicStockSignal;
  /** Per-level prices for this color, restricted to levels visible in the store. */
  prices?: Record<string, number>;
  sizes?: { id: string; size: string; stockSignal: PublicStockSignal }[];
};

export type PublicProductSummary = {
  storeId: string;
  productSlug: string;
  storeSlug: string;
  name: string;
  /** Public Clave; the cart line carries it into the WhatsApp order. */
  sku?: string | null;
  publicDescription?: string | null;
  imageUrl?: string | null;
  images?: Pick<PublicProductImage, "url" | "alt" | "width" | "height">[];
  price?: number;
  /** Prices per visible tier (owner decision 2026-08-29). Absent on stale docs. */
  prices?: Record<string, number>;
  stockSignal?: PublicStockSignal;
  variants?: PublicProductVariant[];
  availability?: string;
  finish?: string | null;
  isFeatured?: boolean;
  isNew?: boolean;
  canInquire?: boolean;
  categoryIds?: string[];
  sortOrder?: number;
};

export type PublicProductImage = {
  url: string;
  alt?: string | null;
  width?: number | null;
  height?: number | null;
  isPrimary: boolean;
};

export type PublicStore = {
  storeId: string;
  slug: string;
  name: string;
  type: StoreType;
  whatsappPhone?: string | null;
  storefront?: Storefront | null;
  /** Visible tiers with informative minimums; null on legacy/stale projections. */
  priceTiers?: PublicPriceTier[] | null;
  defaultTierId?: string | null;
  /** Active public catalog version, updated atomically with its manifest. */
  catalogVersion?: string;
};

export type PublicCatalog = {
  categories: PublicCategory[];
  products: PublicProductSummary[];
};

/** #547 manifest references; old projections still carry inline products. */
export type PublicCatalogSegmentRef = {
  id: string;
  index: number;
  count: number;
  bytes?: number;
};

export type PublicProductDetail = {
  storeId: string;
  storeSlug: string;
  productSlug: string;
  name: string;
  sku: string;
  publicDescription?: string | null;
  images: PublicProductImage[];
  material?: string | null;
  finish?: string | null;
  dimensions?: string | null;
  care?: string | null;
  availability?: string;
  canInquire?: boolean;
  isFeatured?: boolean;
  isNew?: boolean;
  price?: number;
  /** Prices per visible tier. Absent on stale projections. */
  prices?: Record<string, number>;
  stockSignal?: PublicStockSignal;
  variants?: PublicProductVariant[];
  categories: { id: string; name: string; slug: string }[];
};

/** Thrown when no public storefront exists for a slug. */
export class PublicCatalogNotFoundError extends Error {
  constructor(public slug: string) {
    super(`No hay catálogo público para "${slug}".`);
    this.name = "PublicCatalogNotFoundError";
  }
}

/** Thrown when the storefront exists but its catalog projection hasn't been
 *  written yet (#286): an honest "not available yet" state, never a fake
 *  connection failure with a useless retry loop. */
export class PublicCatalogUnpublishedError extends Error {
  constructor(public slug: string) {
    super(`El catálogo de "${slug}" aún no está publicado.`);
    this.name = "PublicCatalogUnpublishedError";
  }
}

/** #387: the only identifiers that can exist in publicStores/publicCatalogs/
 *  publicProducts are slugify outputs (src/lib/catalog.ts). Anything else on
 *  the route is hostile input: it reads as absent BEFORE any network read, so
 *  it can never alter the REST document path. */
const PUBLIC_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/;

export function isPublicSlug(value: string): boolean {
  return PUBLIC_SLUG_PATTERN.test(value);
}

/** #387: public projection docs are world-readable and written by store
 *  members; a URL that is not absolute https (or loopback under the emulator)
 *  never reaches an <img src>/og:image — it reads as absent, not rendered.
 *  Inline data:image URLs are allowed: an <img> context never executes
 *  scripts, and data:text/html or any non-image scheme stays rejected. */
export function sanitizePublicImageUrl(url: unknown): string | null {
  if (typeof url !== "string") return null;
  if (/^https:\/\/\S+$/i.test(url)) return url;
  if (/^data:image\/[a-z0-9.+-]+[;,]/i.test(url)) return url;
  // Emulator-only loopback: local Storage/Hosting previews served over http.
  if (EMULATOR && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/\S+$/i.test(url)) return url;
  return null;
}

function sanitizeStorefrontSection(
  section: import("../../types").StorefrontSection | null | undefined,
): import("../../types").StorefrontSection | undefined {
  if (!section) return undefined;
  return {
    ...section,
    imageUrl: sanitizePublicImageUrl(section.imageUrl) ?? undefined,
    mobileImageUrl: sanitizePublicImageUrl(section.mobileImageUrl) ?? undefined,
  };
}

function sanitizeStorefront(storefront: import("../../types").Storefront | null | undefined):
  import("../../types").Storefront | null | undefined {
  // Sections may arrive as null from stale docs; normalized to undefined.
  if (!storefront) return storefront;
  return {
    ...storefront,
    logoUrl: sanitizePublicImageUrl(storefront.logoUrl) ?? undefined,
    hero: sanitizeStorefrontSection(storefront.hero),
    story: sanitizeStorefrontSection(storefront.story),
    resale: sanitizeStorefrontSection(storefront.resale),
    seo: storefront.seo
      ? { ...storefront.seo, ogImageUrl: sanitizePublicImageUrl(storefront.seo.ogImageUrl) ?? undefined }
      : storefront.seo,
  };
}

function sanitizePublicStore(store: PublicStore): PublicStore {
  return {
    ...store,
    storefront: sanitizeStorefront(store.storefront),
  };
}

function sanitizePublicVariant(variant: PublicProductVariant): PublicProductVariant {
  return { ...variant, imageUrl: sanitizePublicImageUrl(variant.imageUrl) };
}

function sanitizePublicCategory(category: PublicCategory): PublicCategory {
  return {
    ...category,
    imageUrl: sanitizePublicImageUrl(category.imageUrl) ?? null,
  };
}

function sanitizePublicSummary(product: PublicProductSummary): PublicProductSummary {
  return {
    ...product,
    imageUrl: sanitizePublicImageUrl(product.imageUrl) ?? undefined,
    images: product.images?.filter((image) => sanitizePublicImageUrl(image.url) !== null) ?? undefined,
    variants: product.variants?.map(sanitizePublicVariant),
  };
}

/** Thrown when a product slug has no public detail doc. */
export class PublicProductNotFoundError extends Error {
  constructor(public productSlug: string) {
    super(`No hay producto público para "${productSlug}".`);
    this.name = "PublicProductNotFoundError";
  }
}

// Uses the shared environment flag without importing the Firebase SDK, keeping
// the anonymous storefront bundle small. Emulator builds stay on localhost,
// including local production-preview builds.
const EMULATOR = FIREBASE_EMULATOR_ENABLED;

const PROJECT_ID = EMULATOR
  ? FIREBASE_DEV_PROJECT_ID
  : (import.meta.env.VITE_FIREBASE_PROJECT_ID as string | undefined);

const DOCS_BASE = EMULATOR
  // Same standard-variable override as config.ts's SDK connection (1deb117):
  // parallel sessions can point REST reads at a private-port emulator instead
  // of silently reading another session's default-port instance.
  ? `http://${import.meta.env.VITE_FIREBASE_FIRESTORE_EMULATOR_HOST || "127.0.0.1:8080"}/v1/projects/${PROJECT_ID}/databases/(default)/documents`
  : `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;

type RestValue = { [key: string]: unknown };

/** A read that the server answered with a hard NO (rules denial, bad request).
 *  Answers are not retried — only failures are. */
class RestReadError extends Error {
  constructor(readonly status: number, path: string) {
    super(`Firestore REST ${status} al leer "${path}"`);
  }
}

/** Backoff for the single automatic retry (ms). */
const REST_RETRY_DELAY_MS = 400;

/** One anonymous REST document read. Mirrors getDoc's contract: an exists
 *  flag, decoded data, and thrown errors for anything that is not a clean 404
 *  (rules denial, network failure, etc.). A TRANSIENT failure — network blip,
 *  5xx, 429 — is retried once automatically (#282): a clienta on flaky mobile
 *  data must not land on the manual "Reintentar" screen because of one lost
 *  packet, and the e2e emulator under load throws exactly those transients.
 *  Clean 404s and 4xx denials are answers, never retried. */
async function getDocRest(path: string): Promise<{ exists: boolean; data?: Record<string, unknown> }> {
  const attempt = async (): Promise<{ exists: boolean; data?: Record<string, unknown> }> => {
    const key = EMULATOR ? "" : `?key=${import.meta.env.VITE_FIREBASE_API_KEY as string}`;
    let res: Response;
    try {
      // #359: belt against any intermediary/browser layer deciding to cache
      // these reads — catalog data must always hit the network.
      res = await fetch(`${DOCS_BASE}/${path}${key}`, { headers: { accept: "application/json" }, cache: "no-store" });
    } catch {
      throw new RestReadError(0, path); // network-level failure: transient
    }
    if (res.status === 404) return { exists: false };
    if (!res.ok) throw new RestReadError(res.status, path);
    const json = (await res.json()) as { fields?: Record<string, RestValue> };
    return { exists: true, data: decodeFields(json.fields ?? {}) };
  };
  try {
    return await attempt();
  } catch (error) {
    const transient = error instanceof RestReadError && (error.status === 0 || error.status >= 500 || error.status === 429);
    if (!transient) throw error;
    await new Promise((resolve) => setTimeout(resolve, REST_RETRY_DELAY_MS));
    return await attempt();
  }
}

// REST wire format → client values. Gotchas pinned by tests: integerValue
// arrives as a JSON STRING (prices!), timestamps as ISO strings (the public
// types carry no dates, so they pass through). Unknown shapes throw loudly
// instead of silently dropping fields.
function decodeValue(value: RestValue): unknown {
  if ("nullValue" in value) return null;
  if ("stringValue" in value) return value.stringValue;
  if ("booleanValue" in value) return value.booleanValue;
  if ("integerValue" in value) return Number(value.integerValue);
  if ("doubleValue" in value) return value.doubleValue;
  if ("timestampValue" in value) return value.timestampValue;
  if ("arrayValue" in value) {
    const values = (value.arrayValue as { values?: RestValue[] }).values ?? [];
    return values.map((item) => decodeValue(item));
  }
  if ("mapValue" in value) {
    return decodeFields((value.mapValue as { fields?: Record<string, RestValue> }).fields ?? {});
  }
  throw new Error(`Valor REST de Firestore no soportado: ${Object.keys(value).join(", ")}`);
}

function decodeFields(fields: Record<string, RestValue>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) out[key] = decodeValue(value);
  return out;
}

/**
 * Load just the store's public storefront identity (1 read, a tiny doc). The
 * hero paints from this alone while the (much larger) catalog doc is still in
 * flight — progressive rendering for the public critical path.
 */
export async function loadPublicStore(slug: string): Promise<PublicStore> {
  if (!isPublicSlug(slug)) throw new PublicCatalogNotFoundError(slug);
  const storeSnap = await getDocRest(`publicStores/${slug}`);
  if (!storeSnap.exists) throw new PublicCatalogNotFoundError(slug);
  return sanitizePublicStore({ slug, ...(storeSnap.data as Omit<PublicStore, "slug">) });
}

/** Load the catalog projection alone (categories + product summaries). 1 read.
 *  Pair with loadPublicStore for progressive rendering. */
export async function loadPublicCatalogSummary(slug: string): Promise<PublicCatalog> {
  return (await loadPublicCatalogDoc(slug)).catalog;
}

async function loadPublicCatalogDoc(slug: string): Promise<{ catalog: PublicCatalog; storeId?: string }> {
  if (!isPublicSlug(slug)) throw new PublicCatalogNotFoundError(slug);
  const catalogSnap = await getDocRest(`publicCatalogs/${slug}`);
  if (!catalogSnap.exists) throw new PublicCatalogUnpublishedError(slug);
  const data = catalogSnap.data as {
    storeId?: string;
    categories?: PublicCategory[];
    products?: PublicProductSummary[];
    segments?: PublicCatalogSegmentRef[];
  };
  if (Array.isArray(data.segments) && data.segments.length > 0) {
    const refs = [...data.segments].sort((a, b) => a.index - b.index);
    const segmentDocs = await Promise.all(refs.map((ref) =>
      getDocRest(`publicCatalogSegments/${encodeURIComponent(ref.id)}`)
    ));
    const products: PublicProductSummary[] = [];
    segmentDocs.forEach((snapshot, index) => {
      const ref = refs[index];
      if (!snapshot.exists) throw new PublicCatalogUnpublishedError(slug);
      const segment = snapshot.data as { storeId?: string; storeSlug?: string; version?: string; index?: number; products?: PublicProductSummary[] };
      if (segment.storeId !== data.storeId || segment.storeSlug !== slug || segment.version !== (catalogSnap.data as { version?: string }).version || segment.index !== ref.index || !Array.isArray(segment.products) || segment.products.length !== ref.count) {
        throw new PublicCatalogNotFoundError(slug);
      }
      products.push(...segment.products.map(sanitizePublicSummary));
    });
    return {
      catalog: { categories: (data.categories ?? []).map(sanitizePublicCategory), products },
      storeId: data.storeId,
    };
  }
  return {
    catalog: {
      categories: (data.categories ?? []).map(sanitizePublicCategory),
      products: (data.products ?? []).map(sanitizePublicSummary),
    },
    storeId: data.storeId,
  };
}

/**
 * Load a store's public storefront + catalog (categories + product summaries).
 * Anonymous. 2 reads. Throws PublicCatalogNotFoundError if the store isn't
 * published, or PublicCatalogUnpublishedError if the storefront exists but its
 * catalog projection hasn't been written yet. Screens that want progressive rendering
 * (hero from the small store doc, grid from the big catalog doc) call
 * loadPublicStore + their own catalog read instead.
 *
 * SEQUENTIAL on purpose (#282): with Promise.all, an unknown slug 404s BOTH
 * docs and whichever rejection landed first classified the page — the
 * catalog's plain "not published yet" error sometimes beat the store's
 * NotFoundError and an unknown store showed the connection-failure screen
 * (the e2e flake). The STORE doc is the authoritative existence signal: it
 * resolves first, and the catalog is only read when the store exists.
 */
export async function loadPublicCatalog(slug: string): Promise<{
  store: PublicStore;
  catalog: PublicCatalog;
}> {
  const store = await loadPublicStore(slug);
  const doc = await loadPublicCatalogDoc(slug);
  // #374 r2 defense in depth: the storefront and the catalog summary must name
  // the SAME store. A planted/legacy doc pair that disagrees reads as absent —
  // it must never serve another tenant's summaries under this route.
  if (store.storeId && doc.storeId && store.storeId !== doc.storeId) {
    throw new PublicCatalogNotFoundError(slug);
  }
  if (!store.storeId && doc.storeId) {
    return { store: { ...store, storeId: doc.storeId }, catalog: doc.catalog };
  }
  return { store, catalog: doc.catalog };
}

/**
 * Load a single product's public detail by store slug + product slug. Anonymous.
 * The detail doc id is {storeId}__{slug}. storeId comes from publicStores/{slug};
 * a storefront doc published before 390e76a carries no storeId, in which case the
 * loader falls back to publicCatalogs/{slug}. PublicCatalogNotFoundError fires
 * only when NEITHER doc has one (the store was never published). Both sources are
 * anonymous-readable, so no rule change is needed. +2 reads (store + detail); the
 * stale-doc fallback adds +1, and only in that case.
 */
export async function loadPublicProduct(
  storeSlug: string,
  productSlug: string,
  knownStore?: PublicStore
): Promise<{ product: PublicProductDetail; store: PublicStore }> {
  let store = knownStore;
  if (!isPublicSlug(storeSlug)) throw new PublicCatalogNotFoundError(storeSlug);
  if (!isPublicSlug(productSlug)) throw new PublicProductNotFoundError(productSlug);
  if (!store) {
    const storeSnap = await getDocRest(`publicStores/${storeSlug}`);
    if (!storeSnap.exists) throw new PublicCatalogNotFoundError(storeSlug);
    store = sanitizePublicStore({ slug: storeSlug, ...(storeSnap.data as Omit<PublicStore, "slug">) });
  }
  if (!store.storeId) {
    // publicStores anterior a 390e76a no trae storeId; publicCatalogs siempre
    // lo trajo (+1 lectura sólo en el caso estancado).
    const catSnap = await getDocRest(`publicCatalogs/${storeSlug}`);
    const catStoreId = catSnap.exists
      ? (catSnap.data as { storeId?: string }).storeId
      : undefined;
    if (!catStoreId) throw new PublicCatalogNotFoundError(storeSlug);
    store = { ...store, storeId: catStoreId };
  }
  const detailId = store.catalogVersion
    ? `${store.storeId}__${productSlug}__${store.catalogVersion}`
    : `${store.storeId}__${productSlug}`;
  const productSnap = await getDocRest(`publicProducts/${encodeURIComponent(detailId)}`);

  if (!productSnap.exists) throw new PublicProductNotFoundError(productSlug);
  const raw = productSnap.data as PublicProductDetail;
  // #374 defense in depth: only serve details that belong to the store being
  // browsed. A doc planted under this route by another tenant reads as absent.
  if (raw.storeId !== store.storeId) throw new PublicProductNotFoundError(productSlug);
  const product: PublicProductDetail = {
    ...raw,
    images: raw.images.filter((image) => sanitizePublicImageUrl(image.url) !== null),
    variants: raw.variants?.map(sanitizePublicVariant),
  };

  return { product, store };
}
