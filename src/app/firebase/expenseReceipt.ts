// #655 — private receipt evidence for loose expenses. Same contract as
// purchase PDFs: we store the Storage PATH (never a download URL — those
// carry a reusable token), the bytes download under the signed-in user's
// rules-checked session, and the evidence is create-only (a correction
// uploads a NEW file; only the owner deletes). Client-side gates mirror
// storage.rules so the operator gets a named error before any upload.
import { getBlob, deleteObject, ref, uploadBytes } from "firebase/storage";
import { getStorageInstance } from "./storage";

export const EXPENSE_RECEIPT_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const EXPENSE_RECEIPT_PDF_MAX_BYTES = 10 * 1024 * 1024;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

export type ExpenseReceiptUpload = { path: string; name: string };

/** Reject a receipt the rules would reject anyway — with a Spanish reason.
 * qa-20261218-01 M3: extension CASE must match storage.rules exactly
 * (`name.matches('.*\\.jpg'/.pdf)` is case-sensitive): lowering the name here
 * let a .JPG/.PDF upload pass the client gate and die in the rules with a raw
 * storage error. Same acceptance window, named reason BEFORE uploading. */
export function validateExpenseReceiptFile(file: { type: string; size: number; name: string }): string | null {
  const isPdf = file.type === "application/pdf" && file.name.endsWith(".pdf");
  const isImage = IMAGE_TYPES.has(file.type) && file.name.endsWith(".jpg");
  if (!isPdf && !isImage) return "El comprobante debe ser una foto JPG o un PDF.";
  if (isPdf && file.size >= EXPENSE_RECEIPT_PDF_MAX_BYTES) return "El PDF del comprobante supera los 10 MB.";
  if (isImage && file.size >= EXPENSE_RECEIPT_IMAGE_MAX_BYTES) return "La foto del comprobante supera los 5 MB.";
  return null;
}

function receiptFileName(file: File): string {
  // Path-segment safety: keep the recognizable extension, drop anything a
  // path could smuggle. Uniqueness comes from the expense-scoped prefix.
  const safe = file.name.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^-+/, "") || "comprobante.jpg";
  return `${Date.now()}-${safe}`;
}

export function expenseReceiptPath(storeId: string, expenseId: string, fileName: string): string {
  return `expenses/${storeId}/${expenseId}/${fileName}`;
}

export async function uploadExpenseReceipt(params: {
  storeId: string;
  expenseId: string;
  file: File;
}): Promise<ExpenseReceiptUpload> {
  const rejection = validateExpenseReceiptFile(params.file);
  if (rejection) throw new Error(rejection);
  const name = receiptFileName(params.file);
  const path = expenseReceiptPath(params.storeId, params.expenseId, name);
  await uploadBytes(ref(getStorageInstance(), path), params.file, { contentType: params.file.type });
  return { path, name: params.file.name };
}

/** Open the stored receipt: rules-checked bytes and a temporary object URL
 * the caller revokes after use (same pattern as openPurchasePdf). */
export async function openExpenseReceipt(path: string): Promise<string> {
  const blob = await getBlob(ref(getStorageInstance(), path));
  return URL.createObjectURL(blob);
}

/** Owner-only per storage.rules: a receipt is evidence; nobody rewrites it.
 * A dangling path (object already gone, e.g. legacy refs from before #655
 * B1) resolves instead of rejecting — «Eliminar gasto» must stay retryable,
 * never abort forever on an already-deleted object. */
export async function deleteExpenseReceipt(path: string): Promise<void> {
  try {
    await deleteObject(ref(getStorageInstance(), path));
  } catch (error) {
    if ((error as { code?: string } | null)?.code === "storage/object-not-found") return;
    throw error;
  }
}
