#!/usr/bin/env node
// Prerender the public storefronts' social/SEO shell at build time.
//
// Reads the anonymous public projections over the Firestore REST API (same
// apiKey the client bundle already carries; anonymous reads are allowed by
// firestore.rules) and rewrites dist/public.html per store into
// dist/catalogo/<slug>/index.html — full title/description/canonical/og +
// JSON-LD. Static files win over the vercel.json rewrite, so crawlers and
// social previews get real content, while the SPA still hydrates on the same
// URL and revalidates data from Firestore at runtime (freshness is bounded by
// the deploy cadence, not by this file).
//
// Zero cost: 1 + 2 reads per store per deploy, well inside the free tier.
// Skipped silently (exit 0) on local builds without a Firebase config or
// PUBLIC_SITE_URL.
import { readFileSync, writeFileSync, mkdirSync, realpathSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// #388: publicStores doc ids are tenant-influenced and reach three injection
// contexts (HTML attributes, sitemap XML, and the dist write path). The client
// only ever produces slugs via slugify (src/lib/catalog.ts: lowercase a-z0-9
// and hyphens, ≤60 chars); anything else is not a storefront route this
// pipeline is willing to materialize — it is skipped loudly, never rendered.
export function isPrerenderSlug(slug) {
  return typeof slug === "string" && /^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/.test(slug) && slug.length <= 60;
}

export function escapeHtml(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function escapeXml(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

// Same priority order the screens pass to useSeo — one source of truth per tag.
function metaFor(store) {
  const sf = store.storefront ?? {};
  return {
    title: sf.seo?.title || `${store.name} — Catálogo`,
    description: sf.seo?.description || sf.hero?.body || "Explora el catálogo, elige tus piezas y prepara tu pedido por WhatsApp.",
    ogImage: sf.seo?.ogImageUrl || sf.hero?.imageUrl || null,
  };
}

export function renderShell(template, slug, store, siteUrl) {
  // slug is pre-validated by isPrerenderSlug at the single call site; the URL
  // is still attribute-escaped because SITE_URL is environment-controlled.
  const url = `${String(siteUrl).replace(/\/$/, "")}/catalogo/${slug}`;
  const meta = metaFor(store);
  const tags = [
    `<meta name="description" content="${escapeHtml(meta.description)}" />`,
    `<link rel="canonical" href="${escapeHtml(url)}" />`,
    `<meta property="og:title" content="${escapeHtml(meta.title)}" />`,
    `<meta property="og:description" content="${escapeHtml(meta.description)}" />`,
    `<meta property="og:url" content="${escapeHtml(url)}" />`,
    ...(meta.ogImage ? [`<meta property="og:image" content="${escapeHtml(meta.ogImage)}" />`] : []),
    // Tenant content is untrusted on a multi-tenant platform: escape "<" so a
    // store name like "</script><script>…" can never break out of the JSON-LD
    // block and execute in a visitor's browser. (\u003c is JSON-safe.)
    `<script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@type": "Store", name: store.name, url }).replace(/</g, "\\u003c")}</script>`,
  ].join("\n    ");
  return template
    .replace(/<title>[^<]*<\/title>/, `<title>${escapeHtml(meta.title)}</title>`)
    .replace(/<meta name="description"[^>]*\/>/, `<meta name="description" content="${escapeHtml(meta.description)}" />`)
    .replace("</head>", `    ${tags}\n  </head>`);
}

export function sitemapFor(slugs, siteUrl) {
  const base = String(siteUrl).replace(/\/$/, "");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${slugs
    .map((slug) => `  <url>\n    <loc>${escapeXml(`${base}/catalogo/${slug}`)}</loc>\n  </url>`)
    .join("\n")}\n</urlset>\n`;
}

// CI passes real env vars; local builds fall back to the .env file Vite
// itself reads (those values never reach process.env on their own).
function envOrDotenv(name) {
  if (process.env[name]) return process.env[name];
  try {
    const dotEnv = readFileSync(join(root, ".env"), "utf8");
    const match = dotEnv.match(new RegExp(`^${name}=(.*)$`, "m"));
    return match?.[1]?.trim() || "";
  } catch {
    return "";
  }
}

// Minimal REST decoder for the storefront fields we read. Firestore sends
// integers as strings; everything else maps 1:1. Unknown shapes still fail
// loudly — a silently mis-rendered meta tag is worse than a skipped store.
function decodeValue(value) {
  if ("stringValue" in value) return value.stringValue;
  if ("mapValue" in value) return decodeFields(value.mapValue.fields ?? {});
  if ("nullValue" in value) return null;
  if ("booleanValue" in value) return value.booleanValue;
  if ("integerValue" in value) return Number(value.integerValue);
  if ("doubleValue" in value) return value.doubleValue;
  if ("arrayValue" in value) return (value.arrayValue.values ?? []).map(decodeValue);
  throw new Error(`campo prerender inesperado: ${Object.keys(value).join(",")}`);
}
function decodeFields(fields) {
  const out = {};
  for (const [key, value] of Object.entries(fields)) out[key] = decodeValue(value);
  return out;
}

async function getJson(url) {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`REST ${res.status} en ${url.slice(0, 120)}`);
  return res.json();
}

// The listing needs credentials: firestore.rules denies anonymous LIST on the
// public collections (no tenant enumeration with the public apiKey). In CI the
// deploy job provides a service account via GOOGLE_APPLICATION_CREDENTIALS and
// firebase-admin reads it (admin access bypasses rules). Without credentials
// the prerender degrades loudly to the static public/sitemap.xml — it never
// blocks a deploy and never silently ships a wrong sitemap.
async function listPublicStoreSlugs(projectId) {
  if (!process.env.GOOGLE_APPLICATION_CREDENTIALS) return null;
  const { initializeApp, applicationDefault } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");
  const app = initializeApp({ projectId, credential: applicationDefault() }, "prerender-public");
  // Namespaced API: firebase-admin/firestore does NOT export the modular
  // collection()/getDocs() helpers (those live in the client SDK) — the first
  // production run failed with "collection is not a function" and degraded
  // to the static sitemap fallback.
  const snap = await getFirestore(app).collection("publicStores").get();
  return snap.docs.map((d) => d.id);
}

async function main() {
  const API_KEY = envOrDotenv("VITE_FIREBASE_API_KEY");
  const PROJECT_ID = envOrDotenv("VITE_FIREBASE_PROJECT_ID");
  const SITE_URL = envOrDotenv("PUBLIC_SITE_URL");

  if (!API_KEY || !PROJECT_ID || !SITE_URL) {
    console.log("[prerender-public] sin configuración de build (apiKey/projectId/PUBLIC_SITE_URL) — omitido (build local).");
    process.exit(0);
  }

  const DOCS = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;

  let slugs = null;
  try {
    slugs = await listPublicStoreSlugs(PROJECT_ID);
  } catch (error) {
    console.warn(`[prerender-public] falló el listing autenticado: ${error.message}`);
  }
  if (!slugs) {
    console.warn(
      "[prerender-public] sin credenciales de servicio — se conserva el sitemap estático de public/ y NO se prerendera (el SPA sirve todas las rutas). Deploy continúa.",
    );
    process.exit(0);
  }

  // #388: hostile identifiers are quarantined here — before any HTML, XML or
  // filesystem context. They never reach renderShell/sitemapFor/writeFileSync.
  const unsafe = slugs.filter((slug) => !isPrerenderSlug(slug));
  for (const slug of unsafe) {
    console.warn(`[prerender-public] identificador de vitrina fuera del contrato de slug — omitido: ${JSON.stringify(slug).slice(0, 40)}`);
  }
  slugs = slugs.filter((slug) => isPrerenderSlug(slug));

  if (!slugs.length) {
    console.log("[prerender-public] sin tiendas publicadas (o ninguna con slug válido) — nada que prerender.");
    process.exit(0);
  }

  const template = readFileSync(join(root, "dist", "public.html"), "utf8");
  let written = 0;
  for (const slug of slugs) {
    try {
      const doc = await getJson(`${DOCS}/publicStores/${slug}?key=${API_KEY}`);
      const store = decodeFields(doc.fields ?? {});
      const target = join(root, "dist", "catalogo", slug, "index.html");
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, renderShell(template, slug, store, SITE_URL));
      written++;
    } catch (error) {
      // One broken store must never block the deploy; the SPA fallback still
      // serves its route.
      console.warn(`[prerender-public] omitiendo "${slug}": ${error.message}`);
    }
  }

  writeFileSync(join(root, "dist", "sitemap.xml"), sitemapFor(slugs, SITE_URL));

  console.log(`[prerender-public] ${written}/${slugs.length} vitrinas prerender + sitemap → dist/sitemap.xml`);
}

// Run as a build step, not on import (the #388 regression tests import the
// pure helpers without touching Firestore or the filesystem).
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await main();
}
