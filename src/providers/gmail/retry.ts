/**
 * Bounded retry for transient Gmail quota/rate-limit errors on the read path.
 *
 * Gmail returns HTTP 403 for both authorization failures and quota
 * exhaustion; only the quota-shaped ones are retried. Retries are bounded to
 * three attempts after the initial call with exponential backoff (1 s, 2 s,
 * 4 s) plus jitter. Write-path calls are deliberately excluded.
 */

import { setTimeout as delay } from "node:timers/promises";

export const DEFAULT_GMAIL_RETRIES = 3;
export const DEFAULT_GMAIL_RETRY_BASE_MS = 1_000;

export interface GmailRetryOptions {
  /** Retries after the initial attempt. Defaults to 3. */
  retries?: number;
  /** Base backoff in milliseconds, doubled per retry. Defaults to 1 s. */
  baseDelayMs?: number;
  /** Delay function; injectable to keep tests fast and deterministic. */
  sleep?: (ms: number) => Promise<void>;
  /** Jitter source in [0, 1); injectable for deterministic delays. */
  random?: () => number;
}

const QUOTA_REASONS: Record<string, true> = {
  ratelimitexceeded: true,
  userratelimitexceeded: true,
  quotaexceeded: true,
};

const QUOTA_MESSAGE_PATTERN =
  /quota|rate.?limit|too many requests|user rate limit/i;

function gmailErrorStatus(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const record = err as {
    code?: unknown;
    status?: unknown;
    response?: { status?: unknown; data?: { error?: { code?: unknown } } };
  };
  const candidates = [
    record.code,
    record.status,
    record.response?.status,
    record.response?.data?.error?.code,
  ];
  for (const value of candidates) {
    if (typeof value === "number") return value;
    if (typeof value === "string" && /^\d{3}$/.test(value)) return Number(value);
  }
  return undefined;
}

interface ErrorEntry {
  reason?: unknown;
  message?: unknown;
}

function collectErrorText(err: unknown): {
  reasons: string[];
  messages: string[];
} {
  const reasons: string[] = [];
  const messages: string[] = [];

  if (err instanceof Error) messages.push(err.message);
  else if (typeof err === "string") messages.push(err);

  if (err && typeof err === "object") {
    const record = err as {
      message?: unknown;
      errors?: ErrorEntry[];
      response?: {
        data?: {
          error?: {
            message?: unknown;
            errors?: ErrorEntry[];
            details?: ErrorEntry[];
          };
        };
      };
    };
    if (typeof record.message === "string") messages.push(record.message);
    const apiError = record.response?.data?.error;
    if (typeof apiError?.message === "string") messages.push(apiError.message);
    for (const list of [record.errors, apiError?.errors, apiError?.details]) {
      for (const entry of list ?? []) {
        if (typeof entry?.reason === "string") reasons.push(entry.reason);
        if (typeof entry?.message === "string") messages.push(entry.message);
      }
    }
  }

  return { reasons, messages };
}

/** True only for an HTTP 403 whose reason/message says quota or rate limit. */
export function isGmailQuotaError(err: unknown): boolean {
  if (gmailErrorStatus(err) !== 403) return false;

  const { reasons, messages } = collectErrorText(err);
  if (
    reasons.some((reason) =>
      Object.hasOwn(QUOTA_REASONS, reason.toLowerCase().replace(/[_-]/g, "")),
    )
  ) {
    return true;
  }
  return messages.some((message) => QUOTA_MESSAGE_PATTERN.test(message));
}

/**
 * Run `operation`, retrying only Gmail quota/rate-limit 403s with exponential
 * backoff plus jitter. Any other error (including 404s) propagates on the
 * first attempt.
 */
export async function withGmailQuotaRetry<T>(
  operation: () => Promise<T>,
  options: GmailRetryOptions = {},
): Promise<T> {
  const retries = options.retries ?? DEFAULT_GMAIL_RETRIES;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_GMAIL_RETRY_BASE_MS;
  const sleep = options.sleep ?? delay;
  const random = options.random ?? Math.random;

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (err) {
      if (!isGmailQuotaError(err) || attempt >= retries) throw err;
      const backoff = baseDelayMs * 2 ** attempt;
      await sleep(Math.round(backoff + random() * backoff));
    }
  }
}
