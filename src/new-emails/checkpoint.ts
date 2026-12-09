import type { NewEmailCheckpoint } from "../store/account-store.js";

/** Hard ceiling for one account's provider work in a single poll. */
export const ACCOUNT_POLL_TIMEOUT_MS = 45_000;

const MISSING_RECEIVED_AT = "1970-01-01T00:00:00.000Z";

function normalizeTimestamp(value: string | undefined): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

export function effectiveReceivedAt(receivedAt: string | undefined): string {
  return normalizeTimestamp(receivedAt) ?? MISSING_RECEIVED_AT;
}

export function compareTimestamp(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export async function withAccountPollTimeout<T>(
  account: string,
  operation: string,
  promise: Promise<T>,
): Promise<T> {
  // `lib` is ES2022, which has no Promise.withResolvers typing.
  let timer!: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          `${operation} timed out after ${ACCOUNT_POLL_TIMEOUT_MS}ms for account ${account}`,
        ),
      );
    }, ACCOUNT_POLL_TIMEOUT_MS);
  });

  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function uniqueIds(ids: string[]): string[] {
  return [...new Set(ids.filter((id) => id.length > 0))];
}

export function normalizeCheckpoint(
  checkpoint: NewEmailCheckpoint | undefined,
): NewEmailCheckpoint | undefined {
  const receivedAt = normalizeTimestamp(checkpoint?.receivedAt);
  if (!receivedAt) return undefined;
  return {
    receivedAt,
    deliveredIdsAtReceivedAt: uniqueIds(checkpoint?.deliveredIdsAtReceivedAt ?? []),
  };
}

export function mergeCheckpoints(
  current: NewEmailCheckpoint | undefined,
  incoming: NewEmailCheckpoint | undefined,
): NewEmailCheckpoint | undefined {
  const normalizedCurrent = normalizeCheckpoint(current);
  const normalizedIncoming = normalizeCheckpoint(incoming);
  if (!normalizedIncoming) return normalizedCurrent;
  if (!normalizedCurrent) return normalizedIncoming;

  const comparison = compareTimestamp(normalizedIncoming.receivedAt, normalizedCurrent.receivedAt);
  if (comparison > 0) return normalizedIncoming;
  if (comparison < 0) return normalizedCurrent;

  return {
    receivedAt: normalizedCurrent.receivedAt,
    deliveredIdsAtReceivedAt: uniqueIds([
      ...(normalizedCurrent.deliveredIdsAtReceivedAt ?? []),
      ...(normalizedIncoming.deliveredIdsAtReceivedAt ?? []),
    ]),
  };
}

export function checkpointsEqual(
  a: NewEmailCheckpoint | undefined,
  b: NewEmailCheckpoint | undefined,
): boolean {
  const left = normalizeCheckpoint(a);
  const right = normalizeCheckpoint(b);
  if (!left || !right) return left === right;
  if (left.receivedAt !== right.receivedAt) return false;
  const leftIds = left.deliveredIdsAtReceivedAt ?? [];
  const rightIds = right.deliveredIdsAtReceivedAt ?? [];
  return leftIds.length === rightIds.length && leftIds.every((id, index) => id === rightIds[index]);
}

function isAlreadyDelivered(
  checkpoint: NewEmailCheckpoint | undefined,
  receivedAt: string,
  ids: string[],
): boolean {
  if (!checkpoint) return false;
  const comparison = compareTimestamp(receivedAt, checkpoint.receivedAt);
  if (comparison < 0) return true;
  if (comparison > 0) return false;
  const delivered = new Set(checkpoint.deliveredIdsAtReceivedAt ?? []);
  return ids.some((id) => delivered.has(id));
}

export interface CheckpointClaim {
  summaryId: string;
  receivedAt: string;
  ids: string[];
}

/** Apply claims to a checkpoint in oldest-first order, skipping already-delivered ids. */
export function claimAgainstCheckpoint(
  current: NewEmailCheckpoint | undefined,
  claims: CheckpointClaim[],
): { claimed: string[]; checkpoint: NewEmailCheckpoint | undefined } {
  let checkpoint = normalizeCheckpoint(current);
  const claimed: string[] = [];
  const ordered = [...claims].sort((a, b) => {
    const byTime = compareTimestamp(
      normalizeTimestamp(a.receivedAt) ?? a.receivedAt,
      normalizeTimestamp(b.receivedAt) ?? b.receivedAt,
    );
    if (byTime !== 0) return byTime;
    return a.summaryId.localeCompare(b.summaryId);
  });

  for (const claim of ordered) {
    const receivedAt = normalizeTimestamp(claim.receivedAt);
    if (!receivedAt) continue;
    const ids = uniqueIds([claim.summaryId, ...claim.ids]);
    if (ids.length === 0) continue;
    if (isAlreadyDelivered(checkpoint, receivedAt, ids)) continue;

    claimed.push(claim.summaryId);
    checkpoint = mergeCheckpoints(checkpoint, {
      receivedAt,
      deliveredIdsAtReceivedAt: ids,
    });
  }

  return { claimed, checkpoint };
}
