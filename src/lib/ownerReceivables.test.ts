import { describe, expect, it } from "vitest";
import { ownerReceivables, type OwnerEventInput } from "./ownerReceivables";

// #652 — cuentas por cobrar a propietarios y adelantos de terceros. El
// adeudo nace SOLO de un hecho confirmado (contraparte explícita autorizada,
// importe, fecha económica, concepto, origen vinculado, evidencia privada);
// el reembolso real reduce el adeudo y aumenta caja cuando se recibe; la
// compensación sin efectivo NO registra depósito. Desconocido ≠ cero.

const baseEvent = {
  id: "ev-1",
  storeId: "store-1",
  kind: "personal_charge_covered",
  counterpartyId: "owner-1",
  amountCents: 20000,
  economicDate: "2026-11-05",
  concept: "Cargo personal tarjeta",
  originRef: "recon:store-1__2026-11",
  actor: "fer",
  registeredAt: "2026-11-06T00:00:00Z",
} satisfies OwnerEventInput;

describe("ownerReceivables (#652)", () => {
  it("fixture tarjeta mixta: cargo personal de $200 asumido por la tienda crea cuenta por cobrar de $200; pagar la tarjeta reduce caja y obligación bancaria, no crea gasto ni otro adeudo", () => {
    const result = ownerReceivables({ storeId: "store-1", events: [baseEvent] });
    const owner = result.counterparties.find((c) => c.counterpartyId === "owner-1")!;
    expect(owner.balanceCents).toBe(20000);
    expect(owner.state).toBe("pendiente");
    expect(result.totalReceivableCents).toBe(20000);
    // La obligación bancaria de la tarjeta NO se duplica aquí: este módulo
    // registra el adeudo del propietario; la obligación con el banco vive en
    // cardObligations/position (#632/#279).
    expect(result.notes.some((n) => n.includes("obligación bancaria"))).toBe(true);
  });

  it("reembolso real de $75 reduce el adeudo de $200 a $125 y aumenta caja $75; reimportar el mismo reembolso (mismo id) no duplica", () => {
    const result = ownerReceivables({
      storeId: "store-1",
      events: [
        baseEvent,
        { id: "ev-2", storeId: "store-1", kind: "reimbursement", counterpartyId: "owner-1", amountCents: 7500, economicDate: "2026-11-20", concept: "Reembolso", actor: "fer", registeredAt: "2026-11-20T10:00:00Z", originRef: "transfer:tx-9" },
        { id: "ev-2", storeId: "store-1", kind: "reimbursement", counterpartyId: "owner-1", amountCents: 7500, economicDate: "2026-11-20", concept: "Reembolso", actor: "fer", registeredAt: "2026-11-21T10:00:00Z", originRef: "transfer:tx-9" },
      ],
    });
    const owner = result.counterparties.find((c) => c.counterpartyId === "owner-1")!;
    expect(owner.balanceCents).toBe(12500);
    expect(owner.state).toBe("parcial");
    expect(owner.reimbursedCents).toBe(7500);
    expect(owner.movements.filter((m) => m.kind === "reimbursement")).toHaveLength(1);
    // La caja solo sube por el reembolso efectivamente contado una vez.
    expect(result.cashFromReimbursementsCents).toBe(7500);
  });

  it("adelanto de tercero de $150 crea obligación de la tienda de $150; la liquidación posterior la reduce sin segundo costo", () => {
    const result = ownerReceivables({
      storeId: "store-1",
      events: [
        { id: "adv-1", storeId: "store-1", kind: "third_party_advance", counterpartyId: "third-1", amountCents: 15000, economicDate: "2026-11-10", concept: "Adelanto compra", actor: "fer", registeredAt: "2026-11-10T00:00:00Z", originRef: "purchase:p-7" },
      ],
    });
    expect(result.totalStoreObligationCents).toBe(15000);
    const settled = ownerReceivables({
      storeId: "store-1",
      events: [
        { id: "adv-1", storeId: "store-1", kind: "third_party_advance", counterpartyId: "third-1", amountCents: 15000, economicDate: "2026-11-10", concept: "Adelanto compra", actor: "fer", registeredAt: "2026-11-10T00:00:00Z", originRef: "purchase:p-7" },
        { id: "adv-pay-1", storeId: "store-1", kind: "advance_settlement", counterpartyId: "third-1", amountCents: 15000, economicDate: "2026-12-01", concept: "Liquidación adelanto", actor: "fer", registeredAt: "2026-12-01T00:00:00Z", originRef: "purchase:p-7" },
      ],
    });
    expect(settled.totalStoreObligationCents).toBe(0);
  });

  it("saldo inicial desconocido se distingue de saldo cero y de obligación confirmada (desconocido no es cero)", () => {
    const unknown = ownerReceivables({ storeId: "store-1", events: [] });
    const zero = ownerReceivables({
      storeId: "store-1",
      events: [{ id: "ev-1", storeId: "store-1", kind: "personal_charge_covered", counterpartyId: "owner-1", amountCents: 0, economicDate: "2026-11-05", concept: "n/a", actor: "fer", registeredAt: "2026-11-05T00:00:00Z" }],
    });
    const confirmed = ownerReceivables({ storeId: "store-1", events: [baseEvent] });
    expect(unknown.hasAnyEvidence).toBe(false);
    expect(unknown.totalReceivableCents).toBe(0);
    expect(unknown.notes.some((n) => n.includes("Sin evidencia registrada de cuentas por cobrar"))).toBe(true);
    expect(zero.counterparties).toHaveLength(1);
    expect(confirmed.totalReceivableCents).toBeGreaterThan(0);
  });

  it("un evento de OTRA tienda queda fuera del cálculo (aislamiento por storeId)", () => {
    const result = ownerReceivables({
      storeId: "store-1",
      events: [{ ...baseEvent, storeId: "store-2", id: "ev-2" }],
    });
    expect(result.counterparties).toHaveLength(0);
    expect(result.totalReceivableCents).toBe(0);
  });

  it("la misma intención reenviada (mismo id, mismo contenido) es UN solo movimiento; el mismo id con OTRO contenido se rechaza", () => {
    const events: OwnerEventInput[] = [
      baseEvent,
      { ...baseEvent, registeredAt: "2026-11-07T00:00:00Z" }, // mismo id, reenvío
      { ...baseEvent, amountCents: 30000 }, // mismo id, contenido distinto
    ];
    const result = ownerReceivables({ storeId: "store-1", events });
    expect(result.counterparties[0].balanceCents).toBe(20000);
    expect(result.rejectedEventIds).toContain("ev-1");
    expect(result.notes.some((n) => n.includes("contenido distinto"))).toBe(true);
  });

  it("liquidar/corregir más de lo adeudado no genera saldo negativo presentado como líquido: queda visible como reembolso en exceso", () => {
    const result = ownerReceivables({
      storeId: "store-1",
      events: [
        baseEvent,
        { id: "ev-2", storeId: "store-1", kind: "reimbursement", counterpartyId: "owner-1", amountCents: 50000, economicDate: "2026-11-25", concept: "Reembolso excesivo", actor: "fer", registeredAt: "2026-11-25T00:00:00Z" },
      ],
    });
    const owner = result.counterparties[0];
    expect(owner.state).toBe("liquidado");
    expect(owner.balanceCents).toBe(0);
    expect(owner.overpaymentCents).toBe(30000);
    expect(result.notes.some((n) => n.includes("exceso"))).toBe(true);
  });

  // Devolución Testing 12-dic, bloqueo P1 n.º 1: los totales NO pueden
  // depender del orden de llegada de los eventos — las clases de saldo
  // (por cobrar vs obligación por adelanto) se llevan separadas por
  // contraparte Y clase, nunca un solo indicador por contraparte.
  it("misma contraparte con cuenta por cobrar y adelanto: ambas clases coexisten en cualquier orden de carga", () => {
    const charge = { ...baseEvent, id: "chg-1", kind: "personal_charge_covered" as const, amountCents: 20000, concept: "Cargo personal", originRef: "recon:store-1__2026-11" };
    const advance = { ...baseEvent, id: "adv-9", kind: "third_party_advance" as const, amountCents: 15000, concept: "Adelanto tercero", originRef: "purchase:p-9" };
    const ofOrder = (events: OwnerEventInput[]) => ownerReceivables({ storeId: "store-1", events });
    const a = ofOrder([charge, advance]);
    const b = ofOrder([advance, charge]);
    expect(a.totalReceivableCents).toBe(20000);
    expect(a.totalStoreObligationCents).toBe(15000);
    expect(b.totalReceivableCents).toBe(20000);
    expect(b.totalStoreObligationCents).toBe(15000);
    // La misma contraparte aparece una vez por clase, cada una con su saldo.
    for (const result of [a, b]) {
      const receivable = result.counterparties.find((c) => c.counterpartyId === "owner-1" && !c.isStoreObligation);
      const obligation = result.counterparties.find((c) => c.counterpartyId === "owner-1" && c.isStoreObligation);
      expect(receivable?.balanceCents).toBe(20000);
      expect(obligation?.balanceCents).toBe(15000);
    }
  });

  it("reembolso y liquidación aplican a su clase: un adelanto liquidado no reduce la cuenta por cobrar", () => {
    const charge = { ...baseEvent, id: "chg-1", kind: "personal_charge_covered" as const, amountCents: 20000, concept: "Cargo personal" };
    const advance = { ...baseEvent, id: "adv-9", kind: "third_party_advance" as const, amountCents: 15000, concept: "Adelanto tercero" };
    const settle = { ...baseEvent, id: "set-1", kind: "advance_settlement" as const, amountCents: 15000, concept: "Liquidación adelanto" };
    const result = ownerReceivables({ storeId: "store-1", events: [charge, advance, settle] });
    expect(result.totalReceivableCents).toBe(20000);
    expect(result.totalStoreObligationCents).toBe(0);
  });

  // Devolución Testing 12-dic, bloqueo P2 n.º 4: una reversión sin evento
  // original presente no se aplica — crear deuda sin revertir nada está
  // prohibido; se rechaza y se hace visible.
  it("reversión cuyo evento original no existe se rechaza visiblemente y no crea deuda", () => {
    const orphan = { ...baseEvent, id: "rev-1", kind: "reimbursement_reversal" as const, amountCents: 5000, concept: "Corrección", reverses: "ev-inexistente" };
    const result = ownerReceivables({ storeId: "store-1", events: [orphan] });
    expect(result.rejectedEventIds).toContain("rev-1");
    expect(result.totalReceivableCents).toBe(0);
    expect(result.cashFromReimbursementsCents).toBe(0);
    expect(result.notes.some((n) => n.includes("rev-1"))).toBe(true);
  });

  it("reversión de un reembolso existente restaura el adeudo y resta la caja aportada", () => {
    const reimbursement = { ...baseEvent, id: "rb-1", kind: "reimbursement" as const, amountCents: 7500, concept: "Reembolso" };
    const reversal = { ...baseEvent, id: "rev-1", kind: "reimbursement_reversal" as const, amountCents: 7500, concept: "No llegó", reverses: "rb-1" };
    const charge2 = { ...baseEvent, id: "chg-1", amountCents: 20000 };
    const result = ownerReceivables({ storeId: "store-1", events: [charge2, reimbursement, reversal] });
    expect(result.totalReceivableCents).toBe(20000);
    expect(result.cashFromReimbursementsCents).toBe(0);
  });

  it("la corrección (evento vinculado) conserva el original y el periodo: no borra el adeudo liquidado", () => {
    const result = ownerReceivables({
      storeId: "store-1",
      events: [
        baseEvent,
        { id: "ev-2", storeId: "store-1", kind: "reimbursement", counterpartyId: "owner-1", amountCents: 20000, economicDate: "2026-11-22", concept: "Reembolso total", actor: "fer", registeredAt: "2026-11-22T00:00:00Z" },
        { id: "ev-3", storeId: "store-1", kind: "reimbursement_reversal", counterpartyId: "owner-1", amountCents: 20000, economicDate: "2026-11-22", concept: "Corrección: transferencia no recibida", actor: "fer", registeredAt: "2026-11-24T00:00:00Z", reverses: "ev-2" },
      ],
    });
    const owner = result.counterparties[0];
    expect(owner.balanceCents).toBe(20000);
    expect(owner.movements).toHaveLength(3);
  });

  // Devolución Testing 12-dic (bloqueo F3, hallazgo 07:19Z): una reversión
  // nunca puede exceder el remanente reversible de su original, apuntar a un
  // tipo incompatible ni cambiar de contraparte. El resultado prohibido debe
  // ser inalcanzable, no solo advertido.
  describe("reversión acotada al reembolso original", () => {
    const charge = { ...baseEvent, id: "chg-1", amountCents: 30000 };
    const reimbursement = { ...baseEvent, id: "rb-1", kind: "reimbursement" as const, amountCents: 10000, concept: "Reembolso" };

    it("reversión mayor que el original se rechaza: la caja jamás queda negativa", () => {
      const reversal = { ...baseEvent, id: "rb-1_rev", kind: "reimbursement_reversal" as const, amountCents: 20000, concept: "Corrección excesiva", reverses: "rb-1" };
      const result = ownerReceivables({ storeId: "store-1", events: [charge, reimbursement, reversal] });
      expect(result.rejectedEventIds).toContain("rb-1_rev");
      expect(result.cashFromReimbursementsCents).toBe(10000);
      expect(result.totalReceivableCents).toBe(20000);
    });

    it("la suma de reversiones previas limita el remanente (doble reversión)", () => {
      const rev1 = { ...baseEvent, id: "rb-1_rev", kind: "reimbursement_reversal" as const, amountCents: 6000, concept: "Corrección 1", reverses: "rb-1" };
      const rev2 = { ...baseEvent, id: "rb-1_rev2", kind: "reimbursement_reversal" as const, amountCents: 6000, concept: "Corrección 2", reverses: "rb-1" };
      const result = ownerReceivables({ storeId: "store-1", events: [charge, reimbursement, rev1, rev2] });
      expect(result.rejectedEventIds).toContain("rb-1_rev2");
      expect(result.cashFromReimbursementsCents).toBe(4000);
    });

    it("el límite no depende del orden de llegada de las reversiones", () => {
      const rev1 = { ...baseEvent, id: "rb-1_rev", kind: "reimbursement_reversal" as const, amountCents: 6000, concept: "Corrección 1", reverses: "rb-1" };
      const rev2 = { ...baseEvent, id: "rb-1_rev2", kind: "reimbursement_reversal" as const, amountCents: 6000, concept: "Corrección 2", reverses: "rb-1" };
      const a = ownerReceivables({ storeId: "store-1", events: [charge, reimbursement, rev1, rev2] });
      const b = ownerReceivables({ storeId: "store-1", events: [rev2, rev1, reimbursement, charge] });
      expect(b.cashFromReimbursementsCents).toBe(a.cashFromReimbursementsCents);
      expect(b.rejectedEventIds).toEqual(a.rejectedEventIds);
    });

    it("revertir un tipo incompatible (cargo/adelanto) se rechaza", () => {
      const reversal = { ...baseEvent, id: "chg-1_rev", kind: "reimbursement_reversal" as const, amountCents: 5000, concept: "Tipo incompatible", reverses: "chg-1" };
      const result = ownerReceivables({ storeId: "store-1", events: [charge, reversal] });
      expect(result.rejectedEventIds).toContain("chg-1_rev");
      expect(result.totalReceivableCents).toBe(30000);
    });

    it("la reversión conserva la contraparte del original: cambiarla se rechaza", () => {
      const reversal = { ...baseEvent, id: "rb-1_rev", kind: "reimbursement_reversal" as const, counterpartyId: "otra-parte", amountCents: 5000, concept: "Contraparte distinta", reverses: "rb-1" };
      const result = ownerReceivables({ storeId: "store-1", events: [charge, reimbursement, reversal] });
      expect(result.rejectedEventIds).toContain("rb-1_rev");
      expect(result.counterparties.some((c) => c.counterpartyId === "otra-parte")).toBe(false);
    });
  });

  describe("#653 — compensación de reparto (evento no monetario)", () => {
    const charge = { ...baseEvent, id: "chg-c", kind: "personal_charge_covered" as const, counterpartyId: "operadora", amountCents: 20000, concept: "Cargo personal" };

    it("reduce el saldo por cobrar sin registrar caja ni depósito", () => {
      const compensation = { ...baseEvent, id: "store-1__dist-1__ferCents", kind: "distribution_compensation" as const, counterpartyId: "operadora", amountCents: 5000, concept: "Compensación reparto 2026-11", originRef: "store-1__2026-11__dist-1" };
      const result = ownerReceivables({ storeId: "store-1", events: [charge, compensation] });
      expect(result.totalReceivableCents).toBe(15000);
      expect(result.cashFromReimbursementsCents).toBe(0);
      expect(result.cashMovements).toEqual([]);
      const party = result.counterparties.find((c) => c.counterpartyId === "operadora");
      expect(party?.state).toBe("parcial");
    });

    it("un reintento idéntico (mismo id) no duplica la reducción", () => {
      const compensation = { ...baseEvent, id: "store-1__dist-1__ferCents", kind: "distribution_compensation" as const, counterpartyId: "operadora", amountCents: 5000, concept: "Compensación reparto 2026-11", originRef: "store-1__2026-11__dist-1" };
      const result = ownerReceivables({ storeId: "store-1", events: [charge, compensation, compensation] });
      expect(result.totalReceivableCents).toBe(15000);
      expect(result.rejectedEventIds).toEqual([]);
    });

    it("mismo id con contenido distinto se rechaza (un id es identidad)", () => {
      const a = { ...baseEvent, id: "store-1__dist-1__ferCents", kind: "distribution_compensation" as const, counterpartyId: "operadora", amountCents: 5000, concept: "Compensación reparto 2026-11", originRef: "store-1__2026-11__dist-1" };
      const b = { ...a, amountCents: 6000 };
      const result = ownerReceivables({ storeId: "store-1", events: [charge, a, b] });
      expect(result.rejectedEventIds).toContain("store-1__dist-1__ferCents");
    });
  });
});
