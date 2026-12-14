import { afterEach, expect, it, vi } from "vitest";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import mcp, { Budget } from "./mcp.mjs";
const { publicKey, privateKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "k" };
const env = {
  RESOURCE: "https://example.org/mcp",
  ISSUER: "https://issuer.example/",
  SUBJECT: "fer",
  CLIENT_ID: "only",
  ENABLED: "true",
  BUDGET: new Budget(),
};
const token = (extra = {}) =>
  new SignJWT({
    iss: env.ISSUER,
    sub: "fer",
    azp: "only",
    aud: env.RESOURCE,
    scope: "catalog:read",
    ...extra,
  })
    .setProtectedHeader({ alg: "RS256", kid: "k" })
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
const rpc = async (method, params = {}, jwt, config = env) =>
  mcp.fetch(
    new Request(env.RESOURCE, {
      method: "POST",
      headers: {
        authorization: "Bearer " + (jwt ?? (await token())),
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 }),
    }),
    config,
  );
const storeId = "store_olivia",
  storeSlug = "olivia";
const product = {
  storeId,
  storeSlug,
  productSlug: "abc",
  name: "Uno",
  categoryIds: ["c"],
  stockSignal: "agotado",
  price: 123,
  secret: "redacted",
};
const catalog = {
  storeId,
  categories: [{ id: "c", name: "Oro" }],
  products: [product],
};
function pack(x) {
  if (Array.isArray(x)) return { arrayValue: { values: x.map(pack) } };
  if (typeof x === "object")
    return {
      mapValue: {
        fields: Object.fromEntries(
          Object.entries(x).map(([k, v]) => [k, pack(v)]),
        ),
      },
    };
  return typeof x === "number"
    ? { integerValue: String(x) }
    : { stringValue: x };
}
const fake = (d = catalog, other) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url, opt) => {
      if (String(url) === "https://issuer.example/.well-known/jwks.json")
        return Response.json({ keys: [jwk] });
      expect(opt.method).toBe("GET");
      expect(opt.headers).toBeUndefined();
      return Response.json({
        ...pack(String(url).includes("/publicCatalogs/") ? d : other).mapValue,
        updateTime: "2026-12-14T00:00:00Z",
      });
    }),
  );
afterEach(() => vi.unstubAllGlobals());
const call = async (args = {}) =>
  (
    await rpc("tools/call", { name: "catalogo_olivia", arguments: args })
  ).json();
it("binds OAuth to client, principal, resource and read permission, including revocation", async () => {
  fake();
  for (const claims of [
    { sub: "x" },
    { scope: "write" },
    { scope: "catalog:read admin" },
    { client_id: "wrong" },
    { aud: "other" },
    { azp: "x" },
    { iss: "other" },
  ])
    expect((await rpc("tools/list", {}, await token(claims))).status).toBe(401);
  expect((await rpc("tools/list", {}, "invalid")).status).toBe(401);
  expect(
    (await rpc("tools/list", {}, await token(), { ...env, ENABLED: "false" }))
      .status,
  ).toBe(403);
  expect((await (await rpc("tools/list")).json()).result.tools).toHaveLength(1);
  expect(
    fetch.mock.calls.every(([url]) => String(url).includes("jwks.json")),
  ).toBe(true);
});
it("rejects arbitrary methods, writes and alternate stores before reads", async () => {
  fake();
  expect((await (await rpc("delete_document")).json()).error.code).toBe(-32601);
  expect((await call({ store: "x" })).error.code).toBe(-32602);
  expect((await call({ id: "../other" })).error.code).toBe(-32602);
  expect(
    fetch.mock.calls.every(([url]) => String(url).includes("jwks.json")),
  ).toBe(true);
});
it("projects exactly five fields and rereads stock without exposing reservations", async () => {
  fake();
  const first = await call();
  expect(JSON.parse(first.result.content[0].text).productos).toEqual([
    {
      id: "olivia/abc",
      nombre: "Uno",
      categoria: ["Oro"],
      fotografias: [],
      disponibilidad: "sin_disponibilidad",
    },
  ]);
  fake({
    ...catalog,
    products: [{ ...product, name: "Dos", stockSignal: "pocas" }],
  });
  expect(
    JSON.parse((await call()).result.content[0].text).productos[0],
  ).toMatchObject({
    id: "olivia/abc",
    nombre: "Dos",
    disponibilidad: "disponible",
  });
});
it("fails closed for foreign, duplicate, unknown or missing data", async () => {
  for (const products of [
    [{ ...product, storeId: "x" }],
    [product, product],
    [{ ...product, stockSignal: "x" }],
    [{ ...product, imageUrl: "https://other.example/x" }],
  ]) {
    fake({ ...catalog, products });
    expect((await call()).result.isError).toBe(true);
  }
});
it("limits per-instance upstream reads", async () => {
  const budget = new Budget();
  for (let i = 0; i < 60; i++) expect(budget.consume()).toBe(true);
  expect(budget.consume()).toBe(false);
});
it("supports discovery and challenges unauthenticated calls", async () => {
  const unauth = await mcp.fetch(
    new Request(env.RESOURCE, { method: "POST" }),
    env,
  );
  expect(unauth.status).toBe(401);
  expect(unauth.headers.get("WWW-Authenticate")).toContain(
    "oauth-protected-resource/mcp",
  );
  const meta = await mcp.fetch(
    new Request("https://example.org/.well-known/oauth-protected-resource/mcp"),
    env,
  );
  expect(await meta.json()).toMatchObject({
    resource: env.RESOURCE,
    authorization_servers: [env.ISSUER],
    scopes_supported: ["catalog:read"],
  });
  fake();
  expect(
    (await (await rpc("initialize", { protocolVersion: "2025-06-18" })).json())
      .result.capabilities,
  ).toEqual({ tools: {} });
  expect(
    (
      await rpc("tools/list", {}, await token(), {
        ...env,
        NOT_BEFORE: String(Math.floor(Date.now() / 1000) + 1),
      })
    ).status,
  ).toBe(401);
  for (const method of ["PATCH", "DELETE", "PUT"])
    expect(
      (await mcp.fetch(new Request(env.RESOURCE, { method }), env)).status,
    ).toBe(405);
});
it("only retrieves a gallery through a published Olivia id", async () => {
  const url =
    "https://firebasestorage.googleapis.com/v0/b/store-os-f7cf8.firebasestorage.app/o/products%2Fstore_olivia%2Fa.jpg?alt=media";
  fake(catalog, { ...product, images: [{ url, private: "hidden" }] });
  const result = await call({ id: "olivia/abc" });
  expect(
    JSON.parse(result.result.content[0].text).productos[0].fotografias,
  ).toEqual([url]);
  expect(JSON.stringify(result)).not.toContain("hidden");
  expect((await call({ id: "olivia/nonexistent" })).result.isError).toBe(true);
  fake(catalog, { ...product, storeId: "other", images: [{ url }] });
  expect((await call({ id: "olivia/abc" })).result.isError).toBe(true);
});
it("checks active segments, scoped paths and revision on continuation", async () => {
  const products = Array.from({ length: 41 }, (_, i) => ({
    ...product,
    productSlug: "p" + i,
  }));
  const d = {
    storeId,
    categories: catalog.categories,
    version: "v1",
    segments: [{ index: 0, id: "olivia__v1__000", count: 41 }],
  };
  const part = { storeId, storeSlug, version: "v1", index: 0, products };
  fake(d, part);
  const page = async (args) =>
    JSON.parse((await call(args)).result.content[0].text);
  const first = await page({});
  expect(first.productos.length).toBe(40);
  const last = await page(first.siguiente);
  expect(last.productos.map((p) => p.id)).toEqual(["olivia/p40"]);
  expect(last.siguiente).toBeNull();
  expect(
    (await call({ ...first.siguiente, revision: "stale" })).result.isError,
  ).toBe(true);
  fake(d, { ...part, version: "v2" });
  expect((await call()).result.isError).toBe(true);
  fake({ ...d, segments: [{ ...d.segments[0], id: "foreign" }] }, part);
  expect((await call()).result.isError).toBe(true);
});
it("denies expired and forged credentials, even for the right subject", async () => {
  fake();
  const bad = await new SignJWT({
    iss: env.ISSUER,
    sub: "fer",
    azp: "only",
    aud: env.RESOURCE,
    scope: "catalog:read",
  })
    .setProtectedHeader({ alg: "RS256", kid: "k" })
    .setIssuedAt(Math.floor(Date.now() / 1000) - 40)
    .setExpirationTime(Math.floor(Date.now() / 1000) - 10)
    .sign(privateKey);
  expect((await rpc("tools/list", {}, bad)).status).toBe(401);
  const [h, p, s] = (await token()).split(".");
  expect(
    (
      await rpc(
        "tools/list",
        {},
        h + "." + p + "." + (s.startsWith("A") ? "B" : "A") + s.slice(1),
      )
    ).status,
  ).toBe(401);
});
it("never returns stale data when Firebase is offline or the read budget is exhausted", async () => {
  fake();
  const config = { ...env, BUDGET: { consume: () => false } };
  const res = await rpc(
    "tools/call",
    { name: "catalogo_olivia" },
    await token(),
    config,
  );
  expect((await res.json()).result.isError).toBe(true);
  expect(
    fetch.mock.calls.every(([url]) => String(url).includes("jwks.json")),
  ).toBe(true);
  vi.stubGlobal("fetch", async () => {
    throw Error("sensitive upstream failure");
  });
  const failure = await call();
  expect(failure.result.isError).toBe(true);
  expect(JSON.stringify(failure)).not.toContain("sensitive");
});
