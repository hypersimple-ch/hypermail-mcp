import type { AccountRecord, NewEmailCheckpoint } from "../store/account-store.js";
import type { EmailFull, EmailSummary, ListEmailsOptions, ListEmailsResult } from "../providers/types.js";
import type { Logger } from "../logger.js";
import { noopLogger } from "../logger.js";
import { selectBody } from "../html-to-markdown.js";
import { errMsg } from "../errors.js";
import {
  checkpointsEqual,
  claimAgainstCheckpoint,
  compareTimestamp,
  effectiveReceivedAt,
  mergeCheckpoints,
  normalizeCheckpoint,
  withAccountPollTimeout,
} from "./checkpoint.js";

const BODY_LIMIT = 20_000;
const PAGE_SIZE = 100;

export interface CursorStore {
  listAccounts(): AccountRecord[];
  getAccount(email: string): AccountRecord | undefined;
  mutateCheckpoint<T>(
    email: string,
    mutate: (current: NewEmailCheckpoint | undefined) => {
      next: NewEmailCheckpoint | undefined;
      result: T;
      changed: boolean;
    },
  ): Promise<{ found: boolean; result: T | undefined }>;
}

export interface NewEmailProvider {
  listEmails(account: AccountRecord, opts: ListEmailsOptions): Promise<ListEmailsResult>;
  readEmail(account: AccountRecord, id: string): Promise<EmailFull>;
}

export type NewEmailResolver = (email: string) => {
  provider: NewEmailProvider;
  account: AccountRecord;
};

export interface NewEmailOutput {
  account: string;
  id: string;
  subject: string;
  from?: EmailFull["from"];
  to?: EmailFull["to"];
  cc?: EmailFull["cc"];
  bcc?: EmailFull["bcc"];
  receivedAt?: string;
  preview?: string;
  isRead?: boolean;
  hasAttachments?: boolean;
  folder?: string;
  attachments?: EmailFull["attachments"];
  webUrl?: string;
  webUrlUnavailableReason?: string;
  body: string;
  bodyFormat: "markdown";
  bodyTruncated: boolean;
  bodyOriginalLength: number;
}

export type NewEmailsBatchResult = {
  count: number;
  emails: NewEmailOutput[];
  errors: Array<{ account: string; message: string }>;
};

export interface NewEmailsBatchOptions {
  account?: string;
  limit: number;
}

export interface NewEmailCursor {
  nextBatch(opts: NewEmailsBatchOptions): Promise<NewEmailsBatchResult>;
}

export interface NewEmailCursorOptions {
  store: CursorStore;
  resolveProvider: NewEmailResolver;
  logger?: Logger;
}

interface Candidate {
  account: AccountRecord;
  summary: EmailSummary;
  timestamp: string;
}

interface AccountCandidates {
  account: AccountRecord;
  candidates: Candidate[];
  proposedCheckpoint?: NewEmailCheckpoint;
}

interface HydratedCandidate {
  candidate: Candidate;
  email: NewEmailOutput;
  fullId: string;
}

export function createNewEmailCursor(opts: NewEmailCursorOptions): NewEmailCursor {
  const { store, resolveProvider, logger = noopLogger } = opts;

  async function nextBatch({ account, limit }: NewEmailsBatchOptions): Promise<NewEmailsBatchResult> {
    logger.debug("get-new-emails", "start", {
      account: account ?? null,
      limit,
    });

    if (account) {
      try {
        const resolved = resolveProvider(account);
        const result = await collectAccountCandidates(
          store,
          resolved.provider,
          resolved.account,
          logger,
        );
        const selected = oldestCandidatesFirst(result.candidates).slice(0, limit);
        logSelected(
          logger,
          { account: result.account.email },
          result.candidates.length,
          selected,
          limit,
        );
        const emails = await hydrateAndClaim(
          store,
          resolved.provider,
          result.account,
          selected,
          limit !== 0,
          logger,
        );
        logger.debug("get-new-emails", "end", {
          account: result.account.email,
          returnedCount: emails.length,
          errorCount: 0,
        });
        return { count: emails.length, emails, errors: [] };
      } catch (err) {
        logger.debug("get-new-emails", "error", {
          account,
          message: errMsg(err),
        });
        throw err;
      }
    }

    const accounts = store.listAccounts();
    if (accounts.length === 0) {
      logger.debug("get-new-emails", "end", {
        accountCount: 0,
        returnedCount: 0,
        errorCount: 1,
      });
      throw new Error("no accounts registered. Call add_account first.");
    }

    const errors: Array<{ account: string; message: string }> = [];
    const collected: Candidate[] = [];
    const providersByEmail = new Map<string, NewEmailProvider>();
    const accountsByEmail = new Map<string, AccountRecord>();

    const collectedByAccount = await Promise.all(
      accounts.map(async (stored) => {
        try {
          const resolved = resolveProvider(stored.email);
          const result = await collectAccountCandidates(
            store,
            resolved.provider,
            resolved.account,
            logger,
          );
          return {
            status: "ok" as const,
            account: result.account,
            provider: resolved.provider,
            candidates: result.candidates,
          };
        } catch (err) {
          const message = errMsg(err);
          logger.debug("get-new-emails", "accountError", { account: stored.email, message });
          return {
            status: "error" as const,
            account: stored.email,
            message,
          };
        }
      }),
    );

    for (const result of collectedByAccount) {
      if (result.status === "error") {
        errors.push({ account: result.account, message: result.message });
        continue;
      }
      providersByEmail.set(result.account.email, result.provider);
      accountsByEmail.set(result.account.email, result.account);
      collected.push(...result.candidates);
    }

    const selected = oldestCandidatesFirst(collected).slice(0, limit);
    logSelected(logger, { accountCount: accounts.length }, collected.length, selected, limit);
    const emails: NewEmailOutput[] = [];

    if (limit > 0) {
      const byAccount = new Map<string, Candidate[]>();
      for (const candidate of selected) {
        const items = byAccount.get(candidate.account.email) ?? [];
        items.push(candidate);
        byAccount.set(candidate.account.email, items);
      }

      const hydratedByAccount = await Promise.all(
        [...byAccount].map(async ([email, accountCandidates]) => {
          const provider = providersByEmail.get(email);
          const record = accountsByEmail.get(email);
          if (!provider || !record) return { status: "ok" as const, emails: [] };
          try {
            return {
              status: "ok" as const,
              emails: await hydrateAndClaim(
                store,
                provider,
                record,
                accountCandidates,
                true,
                logger,
              ),
            };
          } catch (err) {
            const message = errMsg(err);
            logger.debug("get-new-emails", "accountError", { account: email, message });
            return {
              status: "error" as const,
              account: email,
              message,
            };
          }
        }),
      );

      for (const result of hydratedByAccount) {
        if (result.status === "error") {
          errors.push({ account: result.account, message: result.message });
          continue;
        }
        emails.push(...result.emails);
      }
    }

    const orderedEmails = emails.sort(compareNewEmailOutputOldestFirst);
    logger.debug("get-new-emails", "end", {
      accountCount: accounts.length,
      returnedCount: orderedEmails.length,
      errorCount: errors.length,
    });
    return { count: orderedEmails.length, emails: orderedEmails, errors };
  }

  return { nextBatch };
}

async function collectAccountCandidates(
  store: CursorStore,
  provider: NewEmailProvider,
  account: AccountRecord,
  logger: Logger,
): Promise<AccountCandidates> {
  const result = await withAccountPollTimeout(
    account.email,
    "collect new-email candidates",
    collectCandidatesForAccount(provider, account, logger),
  );
  await commitInitialCheckpoint(store, account, result.proposedCheckpoint, logger);
  return result;
}

function logSelected(
  logger: Logger,
  scope: { account: string } | { accountCount: number },
  candidateCount: number,
  selected: Candidate[],
  limit: number,
): void {
  logger.debug("get-new-emails", "selected", {
    ...scope,
    candidateCount,
    selectedCount: selected.length,
    selectedIds: selected.map((candidate) => candidate.summary.id),
    selectedReceivedAt: selected.map((candidate) => candidate.timestamp),
    limit,
  });
}

// Durable writes stay outside the provider timeout; only hydration is raced.
async function hydrateAndClaim(
  store: CursorStore,
  provider: NewEmailProvider,
  account: AccountRecord,
  selected: Candidate[],
  hydrate: boolean,
  logger: Logger,
): Promise<NewEmailOutput[]> {
  const hydrated = hydrate
    ? await withAccountPollTimeout(
        account.email,
        "hydrate new emails",
        hydrateCandidates(provider, account, selected, logger),
      )
    : [];
  return claimHydratedCandidates(store, account, hydrated, logger);
}

async function collectCandidatesForAccount(
  provider: NewEmailProvider,
  account: AccountRecord,
  logger: Logger,
): Promise<AccountCandidates> {
  const checkpoint = normalizeCheckpoint(account.newEmailCheckpoint);
  if (!checkpoint) {
    const proposedCheckpoint = await proposeInitialCheckpoint(provider, account);
    logger.debug("get-new-emails", "candidatesCollected", {
      account: account.email,
      initialized: true,
      candidateCount: 0,
    });
    return { account, candidates: [], proposedCheckpoint };
  }

  const deliveredAtCheckpoint = new Set(checkpoint.deliveredIdsAtReceivedAt ?? []);
  const candidates: Candidate[] = [];
  let skip = 0;

  while (true) {
    const { items, hasMore } = await provider.listEmails(account, {
      folder: "inbox",
      limit: PAGE_SIZE,
      skip,
    });

    if (items.length === 0) break;

    let sawOlderThanCheckpoint = false;
    for (const item of items) {
      const timestamp = effectiveReceivedAt(item.receivedAt);
      const comparison = compareTimestamp(timestamp, checkpoint.receivedAt);

      if (comparison > 0) {
        candidates.push({ account, summary: item, timestamp });
      } else if (comparison === 0) {
        if (!deliveredAtCheckpoint.has(item.id)) {
          candidates.push({ account, summary: item, timestamp });
        }
      } else {
        sawOlderThanCheckpoint = true;
      }
    }

    if (sawOlderThanCheckpoint || !hasMore) break;
    skip += items.length;
  }

  logger.debug("get-new-emails", "candidatesCollected", {
    account: account.email,
    initialized: false,
    checkpointReceivedAt: checkpoint.receivedAt,
    deliveredIdCount: checkpoint.deliveredIdsAtReceivedAt?.length ?? 0,
    candidateCount: candidates.length,
    candidateIds: candidates.map((candidate) => candidate.summary.id),
    candidateReceivedAt: candidates.map((candidate) => candidate.timestamp),
  });
  return { account, candidates };
}

async function proposeInitialCheckpoint(
  provider: NewEmailProvider,
  account: AccountRecord,
): Promise<NewEmailCheckpoint> {
  const { items } = await provider.listEmails(account, {
    folder: "inbox",
    limit: PAGE_SIZE,
  });

  const first = items[0];
  const receivedAt = first
    ? effectiveReceivedAt(first.receivedAt)
    : new Date().toISOString();
  const deliveredIdsAtReceivedAt = items
    .filter((item) => effectiveReceivedAt(item.receivedAt) === receivedAt)
    .map((item) => item.id);

  return { receivedAt, deliveredIdsAtReceivedAt };
}

// Only the caller that wins the provider timeout may persist its baseline.
async function commitInitialCheckpoint(
  store: CursorStore,
  account: AccountRecord,
  proposed: NewEmailCheckpoint | undefined,
  logger: Logger,
): Promise<void> {
  if (!proposed) return;
  const { receivedAt, deliveredIdsAtReceivedAt } = proposed;
  await store.mutateCheckpoint(account.email, (current) => {
    const next = mergeCheckpoints(current, proposed);
    const changed = !checkpointsEqual(current, next);
    return { next, result: undefined, changed };
  });
  logger.debug("get-new-emails", "checkpointInitialized", {
    account: account.email,
    receivedAt,
    deliveredIdCount: deliveredIdsAtReceivedAt?.length ?? 0,
  });
}

async function hydrateCandidates(
  provider: NewEmailProvider,
  account: AccountRecord,
  selected: Candidate[],
  logger: Logger,
): Promise<HydratedCandidate[]> {
  if (selected.length === 0) {
    logger.debug("get-new-emails", "hydrated", {
      account: account.email,
      selectedCount: 0,
      hydratedCount: 0,
      claimedCount: 0,
    });
    return [];
  }

  const hydrated: HydratedCandidate[] = [];

  for (const candidate of selected) {
    const full = await provider.readEmail(account, candidate.summary.id);
    hydrated.push({
      candidate,
      email: formatNewEmail(account.email, full, candidate.summary),
      fullId: full.id,
    });
  }

  logger.debug("get-new-emails", "hydrated", {
    account: account.email,
    selectedCount: selected.length,
    hydratedCount: hydrated.length,
  });
  return hydrated;
}

// Durable claims must be awaited, never raced against a provider timeout.
async function claimHydratedCandidates(
  store: CursorStore,
  account: AccountRecord,
  hydrated: HydratedCandidate[],
  logger: Logger,
): Promise<NewEmailOutput[]> {
  if (hydrated.length === 0) return [];
  const claims = hydrated.map(({ candidate, fullId }) => ({
    summaryId: candidate.summary.id,
    receivedAt: candidate.timestamp,
    ids: [candidate.summary.id, fullId],
  }));
  const outcome = await store.mutateCheckpoint(account.email, (current) => {
    const { claimed, checkpoint } = claimAgainstCheckpoint(current, claims);
    return { next: checkpoint, result: claimed, changed: claimed.length > 0 };
  });
  const claimed = new Set(outcome.result ?? []);
  logger.debug("get-new-emails", "claimed", {
    account: account.email,
    claimCount: claims.length,
    claimedCount: claimed.size,
    claimIds: claims.map((claim) => claim.summaryId),
    claimedIds: [...claimed],
  });

  return hydrated
    .filter(({ candidate }) => claimed.has(candidate.summary.id))
    .map(({ email }) => email);
}

function formatNewEmail(
  account: string,
  msg: EmailFull,
  summary: EmailSummary,
): NewEmailOutput {
  const body = selectBody(msg, "markdown");
  const bodyTruncated = body.length > BODY_LIMIT;
  return {
    account,
    id: msg.id,
    subject: msg.subject,
    from: msg.from,
    to: msg.to,
    cc: msg.cc,
    bcc: msg.bcc,
    receivedAt: msg.receivedAt ?? summary.receivedAt,
    preview: msg.preview,
    isRead: msg.isRead,
    hasAttachments: msg.hasAttachments,
    folder: msg.folder,
    attachments: msg.attachments,
    webUrl: msg.webUrl,
    webUrlUnavailableReason: msg.webUrlUnavailableReason,
    body: bodyTruncated ? body.slice(0, BODY_LIMIT) : body,
    bodyFormat: "markdown",
    bodyTruncated,
    bodyOriginalLength: body.length,
  };
}

function oldestCandidatesFirst(items: Candidate[]): Candidate[] {
  return [...items].sort((a, b) => {
    const byTimestamp = compareTimestamp(a.timestamp, b.timestamp);
    if (byTimestamp !== 0) return byTimestamp;
    return a.summary.id.localeCompare(b.summary.id);
  });
}

function compareNewEmailOutputOldestFirst(
  a: NewEmailOutput,
  b: NewEmailOutput,
): number {
  const byTimestamp = compareTimestamp(
    effectiveReceivedAt(a.receivedAt),
    effectiveReceivedAt(b.receivedAt),
  );
  if (byTimestamp !== 0) return byTimestamp;
  return a.id.localeCompare(b.id);
}