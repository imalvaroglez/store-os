// #655 — client gates of the private receipt helper. These mirror
// storage.rules (image ≤5MB with .jpg name, PDF ≤10MB, path-only contract);
// the emulator suites prove the rules themselves.
import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ upload: vi.fn(), remove: vi.fn(), blob: vi.fn() }));
vi.mock("./config", () => ({ FIREBASE_EMULATOR_ENABLED: false, getFirebase: () => ({ app: {} }) }));
vi.mock("firebase/storage", () => ({
  getStorage: () => ({}), connectStorageEmulator: vi.fn(),
  ref: (_storage: unknown, path = "") => ({ bucket: "ours", fullPath: path }),
  uploadBytes: mocks.upload, deleteObject: mocks.remove, getBlob: mocks.blob,
}));
import {
  uploadExpenseReceipt,
  openExpenseReceipt,
  deleteExpenseReceipt,
  validateExpenseReceiptFile,
  expenseReceiptPath,
} from "./expenseReceipt";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.upload.mockResolvedValue(undefined);
  mocks.remove.mockResolvedValue(undefined);
  mocks.blob.mockResolvedValue(new Blob(["pdf"]));
});

it("builds an expense-scoped private path (no URLs ever stored)", () => {
  expect(expenseReceiptPath("s1", "exp-9", "1-recibo.pdf")).toBe("expenses/s1/exp-9/1-recibo.pdf");
});

it("accepts a PDF and an image within the rules gates, naming the rejection otherwise", () => {
  expect(validateExpenseReceiptFile({ type: "application/pdf", size: 100, name: "recibo.pdf" })).toBeNull();
  expect(validateExpenseReceiptFile({ type: "image/jpeg", size: 100, name: "foto.jpg" })).toBeNull();
  expect(validateExpenseReceiptFile({ type: "text/plain", size: 100, name: "nota.txt" })).toContain("JPG o un PDF");
  // The rules gate images by .jpg NAME — the helper says so before uploading.
  expect(validateExpenseReceiptFile({ type: "image/png", size: 100, name: "foto.png" })).toContain("JPG o un PDF");
  expect(validateExpenseReceiptFile({ type: "application/pdf", size: 10 * 1024 * 1024, name: "r.pdf" })).toContain("10 MB");
  expect(validateExpenseReceiptFile({ type: "image/jpeg", size: 5 * 1024 * 1024, name: "f.jpg" })).toContain("5 MB");
});

it("qa-20261218-01 M3: aligns extension CASE with storage.rules — a .JPG name gets the named Spanish reason BEFORE uploading", () => {
  // storage.rules gates images by name.matches('.*\\.jpg') and PDFs by
  // name.matches('.*\\.pdf') — case-sensitive. The client used to lower-case
  // the name first, so a .JPG/.PDF upload PASSED the client gate and died in
  // the rules with a raw storage error. Say it here instead.
  expect(validateExpenseReceiptFile({ type: "image/jpeg", size: 100, name: "FOTO.JPG" })).toContain("JPG o un PDF");
  expect(validateExpenseReceiptFile({ type: "application/pdf", size: 100, name: "RECIBO.PDF" })).toContain("JPG o un PDF");
  expect(validateExpenseReceiptFile({ type: "image/jpeg", size: 100, name: "foto.jpg" })).toBeNull();
  expect(validateExpenseReceiptFile({ type: "application/pdf", size: 100, name: "recibo.pdf" })).toBeNull();
});

it("uploads with the exact contentType and returns the stored path plus the recognizable name", async () => {
  const file = new File([new Uint8Array([1])], "mi recibo.pdf", { type: "application/pdf" });
  const result = await uploadExpenseReceipt({ storeId: "s1", expenseId: "exp-1", file });
  expect(mocks.upload).toHaveBeenCalledTimes(1);
  const [uploadedRef, _bytes, metadata] = mocks.upload.mock.calls[0];
  expect(uploadedRef.fullPath).toMatch(/^expenses\/s1\/exp-1\/\d+-mi-recibo\.pdf$/);
  expect(metadata).toEqual({ contentType: "application/pdf" });
  expect(result).toEqual({ path: uploadedRef.fullPath, name: "mi recibo.pdf" });
});

it("refuses an out-of-contract file BEFORE any upload happens", async () => {
  await expect(uploadExpenseReceipt({
    storeId: "s1", expenseId: "exp-1",
    file: new File([new Uint8Array([1])], "nota.txt", { type: "text/plain" }),
  })).rejects.toThrow("JPG o un PDF");
  expect(mocks.upload).not.toHaveBeenCalled();
});

it("opens by downloading rules-checked bytes; deletes by exact managed path", async () => {
  const url = await openExpenseReceipt("expenses/s1/exp-1/1.pdf");
  expect(mocks.blob).toHaveBeenCalledWith({ bucket: "ours", fullPath: "expenses/s1/exp-1/1.pdf" });
  expect(url).toMatch(/^blob:/);
  await deleteExpenseReceipt("expenses/s1/exp-1/1.pdf");
  expect(mocks.remove).toHaveBeenCalledWith({ bucket: "ours", fullPath: "expenses/s1/exp-1/1.pdf" });
});

it("#655 B1: tolerates a dangling receipt (object already gone) so «Eliminar gasto» can proceed", async () => {
  // Legacy docs may still reference an object that no longer exists; deleting
  // that expense must not abort forever on storage/object-not-found.
  mocks.remove.mockRejectedValueOnce({ code: "storage/object-not-found", message: "No object exists at this path." });
  await expect(deleteExpenseReceipt("expenses/s1/exp-1/gone.pdf")).resolves.toBeUndefined();
  // Any OTHER failure still rejects — the caller must know (owner-only delete).
  mocks.remove.mockRejectedValueOnce(Object.assign(new Error("storage/unauthorized"), { code: "storage/unauthorized" }));
  await expect(deleteExpenseReceipt("expenses/s1/exp-1/other.pdf")).rejects.toThrow("storage/unauthorized");
});
