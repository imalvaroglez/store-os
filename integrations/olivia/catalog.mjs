// Public documents only. Never forward OAuth headers or accept a project/path.
const root =
  "https://firestore.googleapis.com/v1/projects/store-os-f7cf8/databases/(default)/documents/";
const slug = "olivia",
  store = "store_olivia";
const pageSize = 40;
function requireValue(ok) {
  if (!ok) throw Error("Invalid projection");
}
function scope(d) {
  requireValue(d.storeId === store && d.storeSlug === slug);
}
function decode(v) {
  if (v.arrayValue) return (v.arrayValue.values ?? []).map(decode);
  if (v.mapValue) return fields(v.mapValue);
  if ("integerValue" in v) return Number(v.integerValue);
  return v.stringValue ?? v.timestampValue ?? null;
}
function fields(doc) {
  return Object.fromEntries(
    Object.entries(doc.fields).map(([key, v]) => [key, decode(v)]),
  );
}
async function read(path, mask, consume) {
  await consume();
  const url = new URL(root + path);
  for (const key of mask.split(" "))
    url.searchParams.append("mask.fieldPaths", key);
  const response = await fetch(url, {
    method: "GET",
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
    signal: AbortSignal.timeout(6000),
  });
  requireValue(response.ok);
  const doc = await response.json();
  requireValue(
    typeof doc.updateTime === "string" &&
      Number.isFinite(Date.parse(doc.updateTime)),
  );
  return { data: fields(doc), updated: doc.updateTime };
}
function photo(value) {
  const url = new URL(value);
  requireValue(
    url.origin === "https://firebasestorage.googleapis.com" &&
      !url.username &&
      !url.password &&
      !url.hash &&
      decodeURIComponent(url.pathname).startsWith(
        "/v0/b/store-os-f7cf8.firebasestorage.app/o/products/store_olivia/",
      ),
  );
  return url.href;
}
function project(p, names) {
  scope(p);
  requireValue(
    typeof p.productSlug === "string" &&
      /^[a-z0-9-]+$/.test(p.productSlug) &&
      p.name?.trim(),
  );
  const categoria = (p.categoryIds ?? []).map((key) => {
    const name = names.get(key);
    requireValue(name?.trim());
    return name;
  });
  requireValue(
    categoria.length &&
      ["disponible", "pocas", "agotado"].includes(p.stockSignal),
  );
  return {
    id: "olivia/" + p.productSlug,
    nombre: p.name,
    categoria,
    fotografias: p.imageUrl ? [photo(p.imageUrl)] : [],
    disponibilidad:
      p.stockSignal === "agotado" ? "sin_disponibilidad" : "disponible",
  };
}
export async function catalog(args, consume) {
  const manifest = () =>
    read(
      "publicCatalogs/olivia",
      "storeId storeSlug products categories segments version catalogRevision",
      consume,
    );
  const { data: d, updated } = await manifest();
  requireValue(
    d.storeId === store && (d.storeSlug === undefined || d.storeSlug === slug),
  );
  const names = new Map(d.categories.map((c) => [c.id, c.name]));
  requireValue(names.size === d.categories.length);
  const parts = d.segments ?? [];
  requireValue(Array.isArray(parts) && parts.length <= 12);
  let rows = d.products;
  const revisions = [updated];
  if (parts.length) {
    requireValue(
      !rows?.length &&
        typeof d.version === "string" &&
        /^[a-zA-Z0-9_-]+$/.test(d.version),
    );
    rows = [];
    for (const [i, s] of parts.entries()) {
      requireValue(
        s.index === i &&
          s.id === "olivia__" + d.version + "__" + String(i).padStart(3, "0"),
      );
      const { data: part, updated: segmentTime } = await read(
        "publicCatalogSegments/" + s.id,
        "storeId storeSlug version index products",
        consume,
      );
      scope(part);
      revisions.push(segmentTime);
      requireValue(
        part.version === d.version &&
          part.index === i &&
          part.products.length === s.count,
      );
      rows.push(...part.products);
    }
  }
  requireValue(
    Array.isArray(rows) &&
      rows.length > 0 &&
      new Set(rows.map((p) => p.productSlug)).size === rows.length,
  );
  // A stock-only update may leave the manifest unchanged.
  const revision = revisions.join("|");
  const start = args.offset ?? 0;
  requireValue(start < rows.length && (!start || args.revision === revision));
  let productos;
  if (args.id) {
    const p = rows.find((p) => "olivia/" + p.productSlug === args.id);
    const item = project(p, names);
    const { data: detail } = await read(
      "publicProducts/" +
        store +
        "__" +
        p.productSlug +
        (parts.length ? "__" + d.version : ""),
      "storeId storeSlug productSlug images",
      consume,
    );
    scope(detail);
    requireValue(detail.productSlug === p.productSlug);
    item.fotografias = [
      ...new Set([
        ...item.fotografias,
        ...detail.images.map((img) => photo(img.url)),
      ]),
    ];
    productos = [item];
  } else
    productos = rows
      .slice(start, start + pageSize)
      .map((p) => project(p, names));
  if (parts.length || args.id)
    requireValue((await manifest()).updated === updated);
  const next = start + productos.length;
  return {
    revision,
    actualizado: revisions.reduce((a, b) =>
      Date.parse(a) > Date.parse(b) ? a : b,
    ),
    catalogRevision: Number.isSafeInteger(d.catalogRevision)
      ? d.catalogRevision
      : null,
    total: rows.length,
    siguiente:
      !args.id && next < rows.length ? { offset: next, revision } : null,
    productos,
  };
}
