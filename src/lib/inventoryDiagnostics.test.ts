import { describe, expect, it } from "vitest";
import {
  cancelledWithOrphanCommitment,
  deliveryBeyondItems,
  divergentPublicSignals,
  markStockContradictions,
  negativeOrIncompatibleAvailability,
  runInventoryDiagnostics,
  type InventoryFinding,
  type PublicAvailabilityRecord,
} from "./inventoryDiagnostics";
import type {
  Order,
  OrderDelivery,
  OrderDeliveryLine,
  OrderItem,
  Product,
  Store,
} from "../types";

// #887 increment 2 — pure early-detection detectors over canonical in-memory
// record shapes. No Firestore, no listeners, no production scans, no cost:
// the functions classify anomalies in data the caller already loaded (an
// authorized local export or a test fixture). Every expected figure below is
// hand-computed from the approved business rules, never read from the code
// under test.
//
// The fixtures named `prod_fixture_489_*` are ABSTRACTIONS of the record
// shapes accredited in #489 (sold_out mark with positive recorded quantity;
// low_stock mark with zero quantity). No real product names or production
// identifiers appear in this suite.

const T0 = "2026-12-01T00:00:00.000Z";

const baseProduct = (o: Partial<Product> = {}): Product =>
  ({
    id: "p1",
    storeId: "s1",
    name: "Producto de prueba",
    category: "jewelry",
    isPublic: true,
    createdAt: T0,
    updatedAt: T0,
    ...o,
  }) as Product;

const baseOrder = (o: Partial<Order> = {}): Order =>
  ({
    id: "o1",
    storeId: "s1",
    customerId: "c1",
    items: [],
    deposit: 0,
    orderStatus: "confirmed",
    paymentStatus: "unpaid",
    createdAt: T0,
    updatedAt: T0,
    ...o,
  }) as Order;

const line = (o: Partial<OrderItem> = {}): OrderItem =>
  ({
    productId: "p1",
    productName: "Producto de prueba",
    quantity: 1,
    unitPrice: 100,
    subtotal: 100,
    ...o,
  }) as OrderItem;

const dline = (o: Partial<OrderDeliveryLine> = {}): OrderDeliveryLine => ({
  productId: "p1",
  quantity: 1,
  ...o,
});

const delivery = (
  lines: OrderDeliveryLine[],
  o: Partial<OrderDelivery> = {},
): OrderDelivery => ({
  id: "d1",
  orderId: "o1",
  storeId: "s1",
  deliveredAt: "2026-12-02",
  recordedAt: T0,
  by: "operadora",
  lines,
  ...o,
});

const releaseWitness = (
  o: Partial<NonNullable<Order["reservationRelease"]>> = {},
): NonNullable<Order["reservationRelease"]> => ({
  at: T0,
  by: "trusted-callable",
  revision: 1,
  reason: "cancelled_pending_in_store",
  lines: [],
  ...o,
});

const pub = (o: Partial<PublicAvailabilityRecord> = {}): PublicAvailabilityRecord => ({
  storeId: "s1",
  productSlug: "producto-de-prueba",
  ...o,
});

const storeOf = (type: Store["type"]): Pick<Store, "id" | "type"> => ({ id: "s1", type });

const variant = (o: Partial<NonNullable<Product["variants"]>[number]> = {}) => ({
  id: "v1",
  color: "Rojo",
  createdAt: T0,
  updatedAt: T0,
  ...o,
});

const size = (o: Partial<NonNullable<NonNullable<Product["variants"]>[number]["sizes"]>[number]> = {}) => ({
  id: "s6",
  size: "6",
  createdAt: T0,
  updatedAt: T0,
  ...o,
});

/** Every finding must carry the full actionable contract. */
function expectWellFormed(finding: InventoryFinding): void {
  expect([
    "cancelled_with_orphan_commitment",
    "delivery_beyond_items",
    "negative_availability",
    "committed_untraceable_dimension",
    "mark_stock_contradiction",
    "public_signal_divergence",
    "public_projection_missing",
  ]).toContain(finding.kind);
  expect(["verifiable_logic_anomaly", "requires_physical_evidence", "untraceable_data"]).toContain(
    finding.classification,
  );
  expect(["high", "medium"]).toContain(finding.severity);
  expect(Array.isArray(finding.ids)).toBe(true);
  expect(finding.ids.length).toBeGreaterThan(0);
  for (const id of finding.ids) {
    expect(typeof id).toBe("string");
    expect(id.length).toBeGreaterThan(0);
  }
  for (const field of ["expected", "observed", "evidencePath", "remediation"] as const) {
    expect(typeof finding[field]).toBe("string");
    expect((finding[field] as string).length).toBeGreaterThan(0);
  }
}

describe("cancelledWithOrphanCommitment", () => {
  it("flags a money-backed cancelled order still holding pending pieces with no release witness", () => {
    // Hand-computed: 2 items, no deliveries -> pending 2. Cancelled, money
    // backed (installmentsReservedAt), no reservationRelease witness.
    const order = baseOrder({
      id: "o_orphan",
      orderStatus: "cancelled",
      installmentsReservedAt: T0,
      items: [line({ quantity: 2 })],
    });
    const findings = cancelledWithOrphanCommitment([order]);
    expect(findings).toHaveLength(1);
    const finding = findings[0];
    expectWellFormed(finding);
    expect(finding.kind).toBe("cancelled_with_orphan_commitment");
    expect(finding.classification).toBe("requires_physical_evidence");
    expect(finding.severity).toBe("high");
    expect(finding.ids).toEqual(["o_orphan"]);
    expect(finding.storeId).toBe("s1");
    expect(finding.observed).toContain("2");
    expect(finding.evidencePath).toContain("reservationRelease");
    expect(finding.remediation).toContain("releaseReservation");
  });

  it("zero findings once the release witness exists (#883 auto-release ran)", () => {
    const order = baseOrder({
      orderStatus: "cancelled",
      installmentsReservedAt: T0,
      reservationRelease: releaseWitness(),
      items: [line({ quantity: 2 })],
    });
    expect(cancelledWithOrphanCommitment([order])).toEqual([]);
  });

  it("zero findings for a plain cancellation (no money): release happens in the save transaction", () => {
    const order = baseOrder({ orderStatus: "cancelled", items: [line({ quantity: 2 })] });
    expect(cancelledWithOrphanCommitment([order])).toEqual([]);
  });

  it("zero findings when nothing is pending (every piece was delivered)", () => {
    // holdsPieces is true (money-backed), but the commitment is fully
    // consumed: 2 items, 2 delivered -> pending 0 -> nothing to release.
    const order = baseOrder({
      orderStatus: "cancelled",
      installmentsReservedAt: T0,
      items: [line({ quantity: 2 })],
      deliveries: [delivery([dline({ quantity: 2 })])],
    });
    expect(cancelledWithOrphanCommitment([order])).toEqual([]);
  });

  it("zero findings for open, delivered and converted orders", () => {
    const open = baseOrder({ id: "o_open", items: [line({ quantity: 1 })] });
    const delivered = baseOrder({ id: "o_done", orderStatus: "delivered", items: [line({ quantity: 1 })] });
    const converted = baseOrder({
      id: "o_conv",
      orderStatus: "cancelled",
      installmentsReservedAt: T0,
      convertedToPointId: "point1",
      items: [line({ quantity: 2 })],
    });
    expect(cancelledWithOrphanCommitment([open, delivered, converted])).toEqual([]);
  });
});

describe("deliveryBeyondItems", () => {
  it("zero findings for a normal full delivery (2 ordered, 2 delivered)", () => {
    const order = baseOrder({
      items: [line({ quantity: 2 })],
      deliveries: [delivery([dline({ quantity: 2 })])],
    });
    expect(deliveryBeyondItems([order])).toEqual([]);
  });

  it("zero findings for a partial delivery (2 ordered, 1 delivered)", () => {
    const order = baseOrder({
      items: [line({ quantity: 2 })],
      deliveries: [delivery([dline({ quantity: 1 })])],
    });
    expect(deliveryBeyondItems([order])).toEqual([]);
  });

  it("flags repeated events exceeding the ordered quantity per dimension", () => {
    // Hand-computed: 1 + 2 = 3 delivered against 2 ordered -> excess 1.
    const order = baseOrder({
      items: [line({ quantity: 2 })],
      deliveries: [
        delivery([dline({ quantity: 1 })], { id: "d_first" }),
        delivery([dline({ quantity: 2 })], { id: "d_second" }),
      ],
    });
    const findings = deliveryBeyondItems([order]);
    expect(findings).toHaveLength(1);
    expectWellFormed(findings[0]);
    expect(findings[0].kind).toBe("delivery_beyond_items");
    expect(findings[0].classification).toBe("verifiable_logic_anomaly");
    expect(findings[0].severity).toBe("high");
    expect(findings[0].ids).toEqual(["o1", "p1"]);
    expect(findings[0].dimension).toBe("p1");
    expect(findings[0].observed).toContain("3");
    expect(findings[0].expected).toContain("2");
    expect(findings[0].evidencePath).toContain("deliveries");
  });

  it("flags a ghost line naming a dimension the order never ordered", () => {
    const order = baseOrder({
      items: [line({ productId: "p1", variantId: "v_rojo", quantity: 1 })],
      deliveries: [delivery([dline({ productId: "p1", variantId: "v_azul", quantity: 1 })])],
    });
    const findings = deliveryBeyondItems([order]);
    expect(findings).toHaveLength(1);
    expect(findings[0].dimension).toBe("p1:v_azul");
  });

  it("flags status-implied delivery when explicit events exceed the items", () => {
    // status "delivered" claims the full 2; events prove 3 -> excess 1.
    const order = baseOrder({
      orderStatus: "delivered",
      items: [line({ quantity: 2 })],
      deliveries: [delivery([dline({ quantity: 3 })])],
    });
    const findings = deliveryBeyondItems([order]);
    expect(findings).toHaveLength(1);
    expect(findings[0].observed).toContain("3");
  });

  it("zero findings for a delivered order with no events (status implies exactly the items)", () => {
    const order = baseOrder({ orderStatus: "delivered", items: [line({ quantity: 2 })] });
    expect(deliveryBeyondItems([order])).toEqual([]);
  });

  it("ignores delivery evidence that belongs to another order (same rule as the release path)", () => {
    const order = baseOrder({
      items: [line({ quantity: 1 })],
      deliveries: [delivery([dline({ quantity: 5 })], { orderId: "other-order", id: "d_other" })],
    });
    expect(deliveryBeyondItems([order])).toEqual([]);
  });

  it("checks each stock dimension independently (one color never masks another)", () => {
    const order = baseOrder({
      items: [
        line({ productId: "p1", variantId: "v_rojo", quantity: 2 }),
        line({ productId: "p1", variantId: "v_azul", quantity: 1, lineId: "o1_L2" }),
      ],
      deliveries: [delivery([dline({ productId: "p1", variantId: "v_rojo", quantity: 3 })])],
    });
    const findings = deliveryBeyondItems([order]);
    expect(findings).toHaveLength(1);
    expect(findings[0].dimension).toBe("p1:v_rojo");
  });
});

describe("negativeOrIncompatibleAvailability", () => {
  it("zero findings for the ordinary cycle 10/0/10 -> 6/4/10", () => {
    // Shelf holds 6 after reserving 4 for an open order: committed 4, available 6.
    const product = baseProduct({ quantityOnHand: 6 });
    const order = baseOrder({ items: [line({ quantity: 4 })] });
    expect(negativeOrIncompatibleAvailability([product], [order])).toEqual([]);
  });

  it("zero findings for a pending bajo-pedido capture (#783): the deficit is fully covered by live commitments", () => {
    // Shelf -2, one open order of 2, nothing delivered: committed 2 >= deficit 2.
    // This is a NORMAL operating state (the card already shows "Faltan 2").
    const product = baseProduct({ quantityOnHand: -2 });
    const order = baseOrder({ items: [line({ quantity: 2 })] });
    expect(negativeOrIncompatibleAvailability([product], [order])).toEqual([]);
  });

  it("flags an unexplained deficit: negative stock beyond what live commitments cover", () => {
    // Hand-computed: shelf -2; 2 captured, 1 delivered -> committed 1;
    // deficit 2 - covered 1 = 1 piece the records cannot explain.
    const product = baseProduct({ quantityOnHand: -2 });
    const order = baseOrder({
      items: [line({ quantity: 2 })],
      deliveries: [delivery([dline({ quantity: 1 })])],
    });
    const findings = negativeOrIncompatibleAvailability([product], [order]);
    expect(findings).toHaveLength(1);
    expectWellFormed(findings[0]);
    expect(findings[0].kind).toBe("negative_availability");
    expect(findings[0].classification).toBe("verifiable_logic_anomaly");
    expect(findings[0].severity).toBe("high");
    expect(findings[0].dimension).toBe("p1");
    expect(findings[0].observed).toContain("-2");
    expect(findings[0].observed).toContain("1");
    expect(findings[0].evidencePath).toContain("quantityOnHand");
  });

  it("flags negative stock with no orders at all", () => {
    const product = baseProduct({ quantityOnHand: -1 });
    const findings = negativeOrIncompatibleAvailability([product], []);
    expect(findings).toHaveLength(1);
    expect(findings[0].kind).toBe("negative_availability");
  });

  it("checks combinations independently: a negative talla shelf is flagged, positive siblings are not", () => {
    const product = baseProduct({
      variants: [
        variant({
          sizes: [size({ quantityOnHand: -1 }), size({ id: "s7", size: "7", quantityOnHand: 4 })],
        }),
      ],
    }) as Product;
    const findings = negativeOrIncompatibleAvailability([product], []);
    expect(findings).toHaveLength(1);
    expect(findings[0].dimension).toBe("p1:v1:s6");
    expect(findings[0].evidencePath).toContain("sizes");
  });

  it("does not net a color's deficit against another color's surplus (#124: one shelf per color)", () => {
    const product = baseProduct({
      variants: [
        variant({ id: "v_rojo", color: "Rojo", quantityOnHand: -1 }),
        variant({ id: "v_azul", color: "Azul", quantityOnHand: 5 }),
      ],
    }) as Product;
    const findings = negativeOrIncompatibleAvailability([product], []);
    expect(findings).toHaveLength(1);
    expect(findings[0].dimension).toBe("p1:v_rojo");
  });

  it("flags a live commitment pointing at a dimension that no longer exists (untraceable)", () => {
    const product = baseProduct({
      quantityOnHand: 5,
      variants: [variant({ quantityOnHand: 2 })],
    }) as Product;
    const order = baseOrder({ items: [line({ productId: "p1", variantId: "v_deleted", quantity: 1 })] });
    const findings = negativeOrIncompatibleAvailability([product], [order]);
    expect(findings).toHaveLength(1);
    expectWellFormed(findings[0]);
    expect(findings[0].kind).toBe("committed_untraceable_dimension");
    expect(findings[0].classification).toBe("untraceable_data");
    expect(findings[0].dimension).toBe("p1:v_deleted");
    expect(findings[0].ids).toContain("p1");
  });

  it("flags a legacy design-level commitment on a variant design (the reservation math is fail-closed there)", () => {
    const product = baseProduct({
      variants: [variant({ quantityOnHand: 2 })],
    }) as Product;
    const order = baseOrder({ items: [line({ productId: "p1", quantity: 1 })] }); // no variantId
    const findings = negativeOrIncompatibleAvailability([product], [order]);
    expect(findings).toHaveLength(1);
    expect(findings[0].kind).toBe("committed_untraceable_dimension");
    // Menor qa-20261218-01: production traces the release fail-closed to the
    // DESIGN-level shelf (seeded at 0 when never used, #124/M2) while a new
    // take is rejected. The evidence must acknowledge that destination instead
    // of claiming no shelf exists at all.
    expect(findings[0].observed).toContain("estante de diseño");
  });

  it("does not flag the documented sin-talla line on a color that sells by size (#461)", () => {
    const product = baseProduct({
      variants: [variant({ sizes: [size({ quantityOnHand: 2 })] })],
    }) as Product;
    const order = baseOrder({ items: [line({ productId: "p1", variantId: "v1", quantity: 1 })] }); // no sizeId
    expect(negativeOrIncompatibleAvailability([product], [order])).toEqual([]);
  });

  it("zero findings for untracked merchandise (#353: sin seguimiento never reads as zero)", () => {
    const product = baseProduct({}); // no quantityOnHand anywhere
    expect(negativeOrIncompatibleAvailability([product], [])).toEqual([]);
  });

  it("zero findings for the documented sin-seguimiento modality: untracked simple product holding an open order (#353/#785, qa-20261218-01)", () => {
    // The reviewer's exact scenario: a simple product without tracking plus an
    // open order of 1 piece. Production itself skips the stock write for
    // untracked designs (applyRelativeDeltas "skipped" bucket), so a commitment
    // with no shelf is the documented modality, not lost identity — the same
    // omission criterion the #461 sin-talla lines already follow. A medium
    // finding per pending line here is noise in the documented normal state.
    const product = baseProduct({}); // no quantityOnHand anywhere
    const order = baseOrder({ items: [line({ quantity: 1 })] });
    expect(negativeOrIncompatibleAvailability([product], [order])).toEqual([]);
  });

  it("honors store isolation: commitments from another store do not cover the deficit", () => {
    const product = baseProduct({ quantityOnHand: -1 });
    const order = baseOrder({ storeId: "s2", items: [line({ quantity: 1 })] });
    const findings = negativeOrIncompatibleAvailability([product], [order]);
    expect(findings).toHaveLength(1);
    expect(findings[0].kind).toBe("negative_availability");
    expect(findings[0].storeId).toBe("s1");
  });
});

describe("markStockContradictions", () => {
  it("flags the accredited #489 class: sold_out mark with recorded positive quantity", () => {
    // Abstracted #489 canonical shape: positive registered quantity with a
    // persisted availability=sold_out mark (canonical doc, summary and
    // detail), while the automatic stock signal says disponible.
    const product = baseProduct({
      id: "prod_fixture_489_a",
      slug: "fixture-a",
      status: "published",
      availability: "sold_out",
      quantityOnHand: 3,
    });
    const findings = markStockContradictions([product]);
    expect(findings).toHaveLength(1);
    expectWellFormed(findings[0]);
    expect(findings[0].kind).toBe("mark_stock_contradiction");
    expect(findings[0].classification).toBe("requires_physical_evidence");
    expect(findings[0].severity).toBe("medium");
    expect(findings[0].ids).toEqual(["prod_fixture_489_a"]);
    expect(findings[0].observed).toContain("sold_out");
    expect(findings[0].expected).toContain("3");
    // The deliberate-pause rule (#489) must stay visible in the remediation:
    // republicar no elimina la marca; no se limpia automáticamente.
    expect(findings[0].remediation).toContain("pausa deliberada");
  });

  it("flags the same class on a variant design (the color shelves are the stock)", () => {
    const product = baseProduct({
      id: "prod_fixture_489_b",
      slug: "fixture-b",
      status: "published",
      availability: "sold_out",
      variants: [variant({ quantityOnHand: 4 })],
    }) as Product;
    const findings = markStockContradictions([product]);
    expect(findings).toHaveLength(1);
    expect(findings[0].kind).toBe("mark_stock_contradiction");
    expect(findings[0].observed).toContain("4");
  });

  it("flags low_stock with zero recorded quantity (the mark understates scarcity)", () => {
    const product = baseProduct({
      id: "prod_fixture_489_c",
      slug: "fixture-c",
      status: "published",
      availability: "low_stock",
      quantityOnHand: 0,
    });
    const findings = markStockContradictions([product]);
    expect(findings).toHaveLength(1);
    expect(findings[0].classification).toBe("verifiable_logic_anomaly");
  });

  it("zero findings for consistent marks and ordinary states", () => {
    const consistent = [
      baseProduct({ availability: "sold_out", quantityOnHand: 0 }),
      baseProduct({ availability: "sold_out", quantityOnHand: -2 }), // faltan: consistent with agotado
      baseProduct({ availability: "low_stock", quantityOnHand: 2 }),
      baseProduct({ availability: "available", quantityOnHand: 5 }),
      baseProduct({ quantityOnHand: 5 }), // no mark saved at all
    ];
    expect(markStockContradictions(consistent)).toEqual([]);
  });

  it("zero findings for untracked merchandise: a mark never contradicts an unknown quantity", () => {
    const product = baseProduct({ availability: "sold_out" }); // no quantityOnHand
    expect(markStockContradictions([product])).toEqual([]);
  });
});

describe("divergentPublicSignals", () => {
  it("zero findings when the public projection agrees with the ficha", () => {
    const product = baseProduct({ slug: "producto-de-prueba", status: "published", quantityOnHand: 5 });
    const publicProduct = pub({ stockSignal: "disponible", availability: "available" });
    expect(divergentPublicSignals([product], [publicProduct], [storeOf("inventory_tiered")])).toEqual([]);
  });

  it("flags a stale public availability mark contradicting the ficha's quantities", () => {
    // Ficha: 5 pieces, no low threshold -> derived signal disponible.
    // Public doc: legacy sold_out mark without a stock signal -> agotado.
    const product = baseProduct({ slug: "producto-de-prueba", status: "published", quantityOnHand: 5 });
    const publicProduct = pub({ availability: "sold_out" });
    const findings = divergentPublicSignals([product], [publicProduct], [storeOf("inventory_tiered")]);
    expect(findings).toHaveLength(1);
    expectWellFormed(findings[0]);
    expect(findings[0].kind).toBe("public_signal_divergence");
    expect(findings[0].classification).toBe("verifiable_logic_anomaly");
    expect(findings[0].severity).toBe("medium");
    expect(findings[0].expected).toContain("disponible");
    expect(findings[0].observed).toContain("agotado");
    expect(findings[0].ids).toContain("p1");
  });

  it("flags divergent per-color signals on a variant design", () => {
    const product = baseProduct({
      slug: "producto-de-prueba",
      status: "published",
      variants: [variant({ quantityOnHand: 5 })],
    }) as Product;
    const publicProduct = pub({ variants: [{ stockSignal: "agotado" }] });
    const findings = divergentPublicSignals([product], [publicProduct], [storeOf("inventory_tiered")]);
    expect(findings).toHaveLength(1);
    expect(findings[0].kind).toBe("public_signal_divergence");
    expect(findings[0].observed).toContain("agotado");
  });

  it("zero findings when public per-color signals agree with the shelves", () => {
    const product = baseProduct({
      slug: "producto-de-prueba",
      status: "published",
      variants: [variant({ quantityOnHand: 5 })],
    }) as Product;
    const publicProduct = pub({ stockSignal: "disponible", variants: [{ stockSignal: "disponible" }] });
    expect(divergentPublicSignals([product], [publicProduct], [storeOf("inventory_tiered")])).toEqual([]);
  });

  it("on-demand stores: the availability mark is the truth on both sides", () => {
    const onDemand = storeOf("on_demand");
    const product = baseProduct({ slug: "producto-de-prueba", status: "published", availability: "sold_out" });
    expect(divergentPublicSignals([product], [pub({ availability: "sold_out" })], [onDemand])).toEqual([]);
    const findings = divergentPublicSignals([product], [pub({ availability: "available" })], [onDemand]);
    expect(findings).toHaveLength(1);
    expect(findings[0].kind).toBe("public_signal_divergence");
  });

  it("zero findings for an on_demand store with a tracked shelf (reachable via ProductForm #361, qa-20261218-01)", () => {
    // The reviewer's exact scenario: an on_demand store whose ficha carries an
    // inherited tracked shelf. The projection stores the manual mark in
    // `availability` plus a shelf-derived stockSignal ("agotado" for the shelf
    // at 0). Resolving the observed side from that signal fabricated a
    // divergence whose remediation ("republicar") rewrites the IDENTICAL
    // shelf-derived signal — a dead end — while the mark-vs-quantity relation
    // is markStockContradictions' scope ("available with zero stock" is its
    // documented out-of-scope legacy default). Both sides resolve the mark.
    const onDemand = storeOf("on_demand");
    const empty = baseProduct({ slug: "producto-de-prueba", status: "published", quantityOnHand: 0 });
    expect(
      divergentPublicSignals([empty], [pub({ availability: "available", stockSignal: "agotado" })], [onDemand]),
    ).toEqual([]);
    // A positive inherited shelf with no mark is the same normal state.
    const stocked = baseProduct({ slug: "producto-de-prueba", status: "published", quantityOnHand: 5 });
    expect(
      divergentPublicSignals([stocked], [pub({ availability: "available", stockSignal: "disponible" })], [onDemand]),
    ).toEqual([]);
  });

  it("on_demand divergences cite the mark, not the shelves (qa-20261218-01 text fix)", () => {
    // The only on_demand divergence that survives is a stale public MARK,
    // which republicar actually fixes. Its expected text must therefore cite
    // the availability mark — the mirror for on_demand never reads shelves.
    const onDemand = storeOf("on_demand");
    const product = baseProduct({
      slug: "producto-de-prueba",
      status: "published",
      availability: "sold_out",
      quantityOnHand: 5,
    });
    const findings = divergentPublicSignals(
      [product],
      [pub({ availability: "available", stockSignal: "disponible" })],
      [onDemand],
    );
    expect(findings).toHaveLength(1);
    expect(findings[0].expected).toContain("marca de disponibilidad");
    expect(findings[0].expected).not.toContain("estantes");
  });

  it("flags a published ficha whose public projection is missing entirely", () => {
    const product = baseProduct({ slug: "producto-de-prueba", status: "published", quantityOnHand: 5 });
    const findings = divergentPublicSignals([product], [], [storeOf("inventory_tiered")]);
    expect(findings).toHaveLength(1);
    expect(findings[0].kind).toBe("public_projection_missing");
    expect(findings[0].classification).toBe("untraceable_data");
  });

  it("zero findings for drafts, slugless fichas and unknown store types (nothing is assumed)", () => {
    const draft = baseProduct({ slug: "producto-de-prueba", status: "draft", quantityOnHand: 5 });
    const noSlug = baseProduct({ status: "published", quantityOnHand: 5 }); // sin slug no hay doc direccionable
    expect(divergentPublicSignals([draft, noSlug], [], [storeOf("inventory_tiered")])).toEqual([]);
    expect(
      divergentPublicSignals(
        [baseProduct({ slug: "producto-de-prueba", status: "published", quantityOnHand: 5 })],
        [],
        [], // store type unknown -> no comparison is invented
      ),
    ).toEqual([]);
  });
});

describe("runInventoryDiagnostics", () => {
  it("runs every detector over the same inputs, keeps findings well-formed and is deterministic", () => {
    const products = [
      baseProduct({ id: "p_bad", quantityOnHand: 3, availability: "sold_out" }), // mark contradiction
    ];
    const orphan = baseOrder({
      id: "o_orphan",
      orderStatus: "cancelled",
      installmentsReservedAt: T0,
      items: [line({ productId: "p_bad", quantity: 2 })],
    });
    const ghost = baseOrder({
      id: "o_ghost",
      items: [line({ productId: "p_bad", quantity: 1 })],
      deliveries: [
        delivery([dline({ productId: "p_bad", quantity: 2 })], { orderId: "o_ghost", id: "d_ghost" }),
      ],
    });
    const stores = [storeOf("inventory_tiered")];
    const input = { products, orders: [orphan, ghost], publicProducts: [], stores };
    const findings = runInventoryDiagnostics(input);
    expect(findings.map((f) => f.kind).sort()).toEqual(
      ["cancelled_with_orphan_commitment", "delivery_beyond_items", "mark_stock_contradiction"].sort(),
    );
    for (const finding of findings) expectWellFormed(finding);
    // Pure + deterministic: the same input yields the exact same findings.
    expect(runInventoryDiagnostics(input)).toEqual(findings);
  });
});
