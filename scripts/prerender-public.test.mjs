// Regression tests for the public prerender pipeline (#388).
//
// Tenant-controlled identifiers (publicStores doc ids) reach the prerendered
// HTML, the sitemap and the build output path. These tests pin the guard that
// keeps hostile identifiers out of attribute/XML/path contexts WITHOUT encoding
// any exploit detail: they assert that anything outside the slugify contract
// (`^[a-z0-9][a-z0-9-]{0,59}$`) is rejected, and that accepted output contains
// no injection-capable characters.
import { describe, expect, it } from "vitest";
import { isPrerenderSlug, renderShell, sitemapFor } from "./prerender-public.mjs";

describe("isPrerenderSlug (#388)", () => {
  it("accepts the slugify contract: lowercase alphanumerics and hyphens, ≤60 chars",
    () => {
      expect(isPrerenderSlug("olivia")).toBe(true);
      expect(isPrerenderSlug("tienda-42-sur")).toBe(true);
      expect(isPrerenderSlug("a".repeat(60))).toBe(true);
    });

  it("rejects identifiers outside the slug contract (quotes, brackets, dots, spaces, case)",
    () => {
      // Each payload stays opaque: only membership in the reject set matters.
      for (const hostile of [
        'x" onmouseover="alert(1)',
        "x'><img src=x>",
        "..",
        "../escape",
        "a b",
        "CamelCase",
        "-leading",
        "trailing-",
        "",
        "a".repeat(61),
        "under_score",
      ]) {
        expect(isPrerenderSlug(hostile), JSON.stringify(hostile)).toBe(false);
      }
    });
});

describe("renderShell (#388)", () => {
  const template = "<html><head><title>x</title></head><body></body></html>";

  it("emits canonical/og:url strictly from a validated slug", () => {
    const html = renderShell(template, "olivia", { name: "Olivia" }, "https://example.com");
    expect(html).toContain('<link rel="canonical" href="https://example.com/catalogo/olivia" />');
    expect(html).toContain('<meta property="og:url" content="https://example.com/catalogo/olivia" />');
  });

  it("escapes tenant text in meta tags", () => {
    const store = { name: 'A "quoted" <name>', storefront: { seo: { title: "t<", description: 'd">' } } };
    const html = renderShell(template, "olivia", store, "https://example.com");
    expect(html).toContain("t&lt;");
    expect(html).not.toContain("t<");
    expect(html).not.toContain('d">');
  });
});

describe("sitemapFor (#388)", () => {
  it("XML-escapes every locator", () => {
    const xml = sitemapFor(["olivia"], "https://example.com/exa<mple");
    expect(xml).toContain("https://example.com/exa&lt;mple/catalogo/olivia");
    // No raw < > " inside any <loc> body: escaped entities are &…; sequences.
    for (const loc of xml.matchAll(/<loc>([\s\S]*?)<\/loc>/g)) {
      expect(loc[1]).not.toMatch(/[<>"]/);
    }
  });
});
