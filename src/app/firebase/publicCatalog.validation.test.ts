import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadPublicCatalog,
  loadPublicProduct,
  PublicCatalogNotFoundError,
  PublicProductNotFoundError,
  sanitizePublicImageUrl,
} from "./publicCatalog";

// #387: the public catalog loaders consume route inputs and world-readable
// documents. Both must be validated before any byte reaches a sink: a hostile
// route identifier never builds a REST path, and a public document URL that is
// not an absolute web URL never reaches an <img src>/og:image.

const fetchMock = vi.fn();

function restDoc(fields: Record<string, unknown>) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ fields }),
  };
}

function wireString(value: string) {
  return { stringValue: value };
}

afterEach(() => {
  fetchMock.mockReset();
  vi.unstubAllEnvs();
});

describe("#387 route identifiers are validated before any REST read", () => {
  it("a slug with path/query/fragment metacharacters reads as absent, without fetching", async () => {
    vi.stubGlobal("fetch", fetchMock);
    for (const slug of ["a?b", "a#b", "a/b", "A", "a b", "..", "a<b>", "-a", "a-"]) {
      await expect(loadPublicCatalog(slug)).rejects.toBeInstanceOf(PublicCatalogNotFoundError);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("an invalid product slug reads as absent, without fetching", async () => {
    vi.stubGlobal("fetch", fetchMock);
    await expect(loadPublicProduct("olivia", 'x"?query=1')).rejects.toBeInstanceOf(PublicProductNotFoundError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a contract-valid slug still reaches the network (regression)", async () => {
    fetchMock.mockResolvedValueOnce(
      restDoc({ name: wireString("Olivia"), storeId: wireString("s1") }),
    ).mockResolvedValueOnce(
      restDoc({
        storeId: wireString("s1"),
        categories: { arrayValue: { values: [] } },
        products: { arrayValue: { values: [] } },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { store } = await loadPublicCatalog("olivia");
    expect(store.name).toBe("Olivia");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("#387 public document URLs are scheme-allowlisted at the loader boundary", () => {
  it("non-web image URLs in store/product/category/variant docs read as absent", async () => {
    const hostile = "javascript:alert(1)";
    fetchMock.mockResolvedValueOnce(
      restDoc({
        name: wireString("Olivia"),
        storeId: wireString("s1"),
        storefront: {
          mapValue: {
            fields: {
              logoUrl: wireString(hostile),
              hero: {
                mapValue: {
                  fields: {
                    imageUrl: wireString("data:text/html;base64,SGk="),
                    mobileImageUrl: wireString("/relative/path.jpg"),
                  },
                },
              },
            },
          },
        },
      }),
    ).mockResolvedValueOnce(
      restDoc({
        storeId: wireString("s1"),
        categories: {
          arrayValue: {
            values: [
              {
                mapValue: {
                  fields: {
                    id: wireString("s1__anillos"),
                    name: wireString("Anillos"),
                    slug: wireString("anillos"),
                    imageUrl: wireString(hostile),
                    sortOrder: { integerValue: "1" },
                  },
                },
              },
            ],
          },
        },
        products: {
          arrayValue: {
            values: [
              {
                mapValue: {
                  fields: {
                    storeId: wireString("s1"),
                    productSlug: wireString("anillo-luna"),
                    storeSlug: wireString("olivia"),
                    name: wireString("Anillo Luna"),
                    imageUrl: wireString(hostile),
                    images: {
                      arrayValue: {
                        values: [
                          {
                            mapValue: {
                              fields: {
                                url: wireString("https://example.test/a.jpg"),
                                isPrimary: { booleanValue: true },
                              },
                            },
                          },
                          {
                            mapValue: {
                              fields: {
                                url: wireString(hostile),
                                isPrimary: { booleanValue: false },
                              },
                            },
                          },
                        ],
                      },
                    },
                    variants: {
                      arrayValue: {
                        values: [
                          {
                            mapValue: {
                              fields: {
                                id: wireString("v1"),
                                color: wireString("Plata"),
                                imageUrl: wireString(hostile),
                                stockSignal: wireString("disponible"),
                              },
                            },
                          },
                        ],
                      },
                    },
                  },
                },
              },
            ],
          },
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { store, catalog } = await loadPublicCatalog("olivia");
    expect(store.storefront?.logoUrl).toBeFalsy();
    expect(store.storefront?.hero?.imageUrl).toBeFalsy();
    expect(store.storefront?.hero?.mobileImageUrl).toBeFalsy();
    expect(catalog.categories[0].imageUrl).toBeNull();
    const product = catalog.products[0];
    expect(product.imageUrl).toBeFalsy();
    expect(product.images).toHaveLength(1);
    expect(product.images?.[0].url).toBe("https://example.test/a.jpg");
    expect(product.variants?.[0].imageUrl).toBeNull();
  });

  it("inline data:image URLs are preserved (e2e gallery contract); other data: schemes are not", () => {
    const svg = `data:image/svg+xml,${encodeURIComponent("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>")}`;
    expect(sanitizePublicImageUrl(svg)).toBe(svg);
    expect(sanitizePublicImageUrl("data:image/png;base64,iVBORw0KGgo=")).toBe("data:image/png;base64,iVBORw0KGgo=");
    expect(sanitizePublicImageUrl("data:text/html;base64,SGk=")).toBeNull();
    expect(sanitizePublicImageUrl("javascript:alert(1)")).toBeNull();
  });

  it("product detail images and variant URLs are allowlisted too", async () => {
    fetchMock.mockResolvedValueOnce(
      restDoc({ name: wireString("Olivia"), storeId: wireString("s1") }),
    ).mockResolvedValueOnce(
      restDoc({
        storeId: wireString("s1"),
        productSlug: wireString("anillo-luna"),
        storeSlug: wireString("olivia"),
        name: wireString("Anillo Luna"),
        sku: wireString("AL-1"),
        images: {
          arrayValue: {
            values: [
              {
                mapValue: {
                  fields: {
                    url: wireString("javascript:alert(1)"),
                    isPrimary: { booleanValue: true },
                  },
                },
              },
            ],
          },
        },
        categories: { arrayValue: { values: [] } },
        variants: {
          arrayValue: {
            values: [
              {
                mapValue: {
                  fields: {
                    id: wireString("v1"),
                    color: wireString("Plata"),
                    imageUrl: wireString("ftp://evil.test/x"),
                    stockSignal: wireString("disponible"),
                  },
                },
              },
            ],
          },
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { product } = await loadPublicProduct("olivia", "anillo-luna");
    expect(product.images).toHaveLength(0);
    expect(product.variants?.[0].imageUrl).toBeNull();
  });
});
