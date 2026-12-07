import type { EmailSummary } from "../types.js";

/** Sort email summaries by `receivedAt` descending, placing missing/invalid dates last. */
export function compareReceivedAtDesc(a: EmailSummary, b: EmailSummary): number {
  const ta = a.receivedAt ? Date.parse(a.receivedAt) : Number.NaN;
  const tb = b.receivedAt ? Date.parse(b.receivedAt) : Number.NaN;
  const validA = Number.isFinite(ta);
  const validB = Number.isFinite(tb);
  if (validA && validB) return tb - ta;
  if (validA) return -1;
  if (validB) return 1;
  return 0;
}
