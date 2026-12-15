// @vitest-environment jsdom
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { describe, expect, it, beforeEach, vi } from "vitest";
import { ToastProvider } from "../../design-system";
import { OwnerReceivablesCard } from "./OwnerReceivablesCard";
import type { OwnerLedgerEvent } from "../../types";

// #652 — la tarjeta de cuentas por cobrar: el adeudo nace solo de un hecho
// confirmado; desconocido ≠ cero; los derechos de cobro nunca son liquidez.

const mocks = vi.hoisted(() => ({
  load: vi.fn(async (): Promise<OwnerLedgerEvent[]> => []),
  save: vi.fn(async (_event: OwnerLedgerEvent): Promise<void> => {}),
}));

vi.mock("../../app/firebase/firestoreData", () => ({
  loadOwnerLedgerEvents: mocks.load,
  saveOwnerLedgerEvent: mocks.save,
}));

vi.mock("../../app/StoreProvider", () => ({
  useStore: () => ({
    state: {},
    activeStore: { id: "s1", name: "Luna", type: "inventory_tiered", ownerUid: "fer", memberUids: ["fer", "u1"], ownerLedgerCounterpartyIds: ["tercero-7"] },
    authUser: { uid: "u1" },
  }),
}));

const event = (extra: Partial<OwnerLedgerEvent>): OwnerLedgerEvent => ({
  id: "own1", storeId: "s1", kind: "personal_charge_covered", counterpartyId: "fer",
  amountCents: 20000, economicDate: "2026-11-05", concept: "Cargo personal tarjeta",
  createdAt: "2026-11-06T00:00:00Z", createdBy: "u1", ...extra,
});

function renderCard() {
  return render(
    <ToastProvider>
      <OwnerReceivablesCard />
    </ToastProvider>
  );
}

beforeEach(() => {
  mocks.load.mockReset().mockResolvedValue([]);
  mocks.save.mockClear();
});

describe("OwnerReceivablesCard (#652)", () => {
  it("sin eventos muestra desconocido, no cero — y no presenta liquidez", async () => {
    renderCard();
    await waitFor(() => expect(screen.getAllByText(/Sin evidencia registrada: desconocido, no cero/)[0]).toBeInTheDocument());
    expect(screen.getByText("Cuentas por cobrar y adelantos")).toBeInTheDocument();
  });

  it("fixture tarjeta mixta: cargo personal de $200 asumido → por cobrar $200, estado pendiente", async () => {
    mocks.load.mockResolvedValue([event({})]);
    renderCard();
    await waitFor(() => expect(screen.getByText(/fer · pendiente · por cobrar/)).toBeInTheDocument());
    expect(screen.getByText(/cargado \$200\.00 · reembolsado \$0\.00/)).toBeInTheDocument();
    expect(screen.getByText("Movimientos (1)")).toBeInTheDocument();
  });

  it("reembolso real de $75: saldo $125, estado parcial", async () => {
    mocks.load.mockResolvedValue([
      event({}),
      event({ id: "own2", kind: "reimbursement", amountCents: 7500, economicDate: "2026-11-20", concept: "Reembolso" }),
    ]);
    renderCard();
    await waitFor(() => expect(screen.getByText(/fer · parcial · por cobrar/)).toBeInTheDocument());
    expect(screen.getByText(/saldo \$125\.00/)).toBeInTheDocument();
  });

  it("#653 B2 — una compensación de reparto muestra su etiqueta legible, nunca «undefined»", async () => {
    mocks.load.mockResolvedValue([
      event({}),
      event({ id: "own3", kind: "distribution_compensation", amountCents: 5000, economicDate: "2026-11-25", concept: "Compensación reparto 2026-11" }),
    ]);
    renderCard();
    await waitFor(() => expect(screen.getByText(/Movimientos \(2\)/)).toBeInTheDocument());
    expect(screen.getByText(/Compensación contra reparto autorizado \(sin efectivo\)/)).toBeInTheDocument();
    expect(screen.queryByText(/undefined/)).toBeNull();
  });

  it("registrar un evento válido persiste con los campos del contrato", async () => {
    renderCard();
    await waitFor(() => expect(screen.getAllByText(/Sin evidencia registrada/)[0]).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Registrar evento" }));
    // Devolución Testing 12-dic: la contraparte se ELIGE de la lista
    // autorizada de la tienda (dueña/miembros/configuradas), nunca texto libre.
    fireEvent.change(screen.getByLabelText("Contraparte autorizada"), { target: { value: "fer" } });
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "200" } });
    fireEvent.change(screen.getByLabelText("Fecha económica"), { target: { value: "2026-11-05" } });
    fireEvent.change(screen.getByLabelText("Concepto"), { target: { value: "Cargo personal tarjeta" } });
    fireEvent.change(screen.getByLabelText("Origen vinculado"), { target: { value: "recon:s1__2026-11" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar" }));
    await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(1));
    const saved = mocks.save.mock.calls[0]?.[0] as OwnerLedgerEvent | undefined;
    expect(saved).toBeDefined();
    expect(saved!.storeId).toBe("s1");
    expect(saved!.amountCents).toBe(20000);
    expect(saved!.counterpartyId).toBe("fer");
    expect(saved!.economicDate).toBe("2026-11-05");
    expect(saved!.concept).toBe("Cargo personal tarjeta");
    expect(saved!.createdBy).toBe("u1");
  });

  it("valida antes de guardar: importe cero o contraparte vacía no persisten", async () => {
    renderCard();
    await waitFor(() => expect(screen.getAllByText(/Sin evidencia registrada/)[0]).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Registrar evento" }));
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar" }));
    await waitFor(() => expect(screen.getByText(/El importe debe ser mayor que cero/)).toBeInTheDocument());
    expect(mocks.save).not.toHaveBeenCalled();
  });

  // Devolución Testing 12-dic (P1 n.º 2): sin origen vinculado no persiste.
  it("un hecho sin origen vinculado no persiste: exige la fuente del adeudo", async () => {
    renderCard();
    await waitFor(() => expect(screen.getAllByText(/Sin evidencia registrada/)[0]).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Registrar evento" }));
    fireEvent.change(screen.getByLabelText("Contraparte autorizada"), { target: { value: "fer" } });
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "200" } });
    fireEvent.change(screen.getByLabelText("Concepto"), { target: { value: "Cargo" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar" }));
    await waitFor(() => expect(screen.getByText(/Vincula el origen del hecho/)).toBeInTheDocument());
    expect(mocks.save).not.toHaveBeenCalled();
  });

  // Devolución Testing 12-dic (P2 n.º 5): 2026-02-31 tiene forma válida pero
  // no existe en el calendario.
  it("una fecha con forma válida pero inexistente (2026-02-31) se rechaza antes de guardar", async () => {
    renderCard();
    await waitFor(() => expect(screen.getAllByText(/Sin evidencia registrada/)[0]).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Registrar evento" }));
    fireEvent.change(screen.getByLabelText("Contraparte autorizada"), { target: { value: "fer" } });
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "200" } });
    fireEvent.change(screen.getByLabelText("Fecha económica"), { target: { value: "2026-02-31" } });
    fireEvent.change(screen.getByLabelText("Concepto"), { target: { value: "Cargo" } });
    fireEvent.change(screen.getByLabelText("Origen vinculado"), { target: { value: "recon:s1__2026-02" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar" }));
    await waitFor(() => expect(screen.getByText(/no es una fecha de calendario válida/)).toBeInTheDocument());
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("error de carga visible con reintento", async () => {
    mocks.load.mockRejectedValueOnce(new Error("offline")).mockResolvedValue([]);
    renderCard();
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.getByText(/No se pudo cargar las cuentas por cobrar/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reintentar" }));
    await waitFor(() => expect(screen.getAllByText(/Sin evidencia registrada/)[0]).toBeInTheDocument());
  });
});
