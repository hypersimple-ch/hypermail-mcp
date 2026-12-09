import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  ACCOUNT_POLL_TIMEOUT_MS,
  claimAgainstCheckpoint,
  mergeCheckpoints,
  normalizeCheckpoint,
} from "./checkpoint.js";
import {
  createNewEmailCursor,
  type CursorStore,
  type NewEmailCursor,
  type NewEmailProvider,
  type NewEmailResolver,
} from "./index.js";
import { createLogger, type Logger } from "../logger.js";
import {
  AccountStore,
  type AccountRecord,
  type NewEmailCheckpoint,
} from "../store/account-store.js";
import type { EmailFull, EmailSummary, ListEmailsOptions, ListEmailsResult } from "../providers/types.js";

function account(
  email: string,
  checkpoint?: AccountRecord["newEmailCheckpoint"],
): AccountRecord {
  return {
    email,
    provider: "imap",
    tokens: {},
    addedAt: "2026-01-01T00:00:00.000Z",
    newEmailCheckpoint: checkpoint,
  };
}

function summary(id: string, receivedAt: string, subject = id): EmailSummary {
  return { id, subject, receivedAt, folder: "inbox" };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** Attach outcome handlers immediately so a rejected poll is never unhandled. */
function settle<T>(promise: Promise<T>) {
  return promise.then(
    (value) => ({ settled: "resolved" as const, value }),
    (error: unknown) => ({ settled: "rejected" as const, error }),
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface MemoryCursorStore {
  store: CursorStore;
  checkpoint(email: string): AccountRecord["newEmailCheckpoint"] | undefined;
}

/** Tiny in-memory store: it only maps emails to records and applies the caller's mutation. */
function memoryStore(initial: AccountRecord[]): MemoryCursorStore {
  const records = new Map(initial.map((rec) => [rec.email.toLowerCase(), { ...rec }]));
  return {
    store: {
      listAccounts: () => [...records.values()].map((rec) => ({ ...rec })),
      getAccount: (email) => {
        const rec = records.get(email.trim().toLowerCase());
        return rec ? { ...rec } : undefined;
      },
      mutateCheckpoint: async <T>(
        email: string,
        mutate: (current: AccountRecord["newEmailCheckpoint"]) => {
          next: AccountRecord["newEmailCheckpoint"];
          result: T;
          changed: boolean;
        },
      ) => {
        const rec = records.get(email.trim().toLowerCase());
        if (!rec) return { found: false, result: undefined as T | undefined };
        const outcome = mutate(rec.newEmailCheckpoint);
        if (outcome.changed) {
          const next = { ...rec };
          if (outcome.next) next.newEmailCheckpoint = outcome.next;
          else delete next.newEmailCheckpoint;
          records.set(rec.email.toLowerCase(), next);
        }
        return { found: true, result: outcome.result };
      },
    },
    checkpoint: (email) => records.get(email.toLowerCase())?.newEmailCheckpoint,
  };
}

function provider(
  items: EmailSummary[],
  opts: { failList?: boolean; failReadIds?: string[]; body?: string } = {},
): NewEmailProvider & {
  listEmails: ReturnType<typeof vi.fn>;
  readEmail: ReturnType<typeof vi.fn>;
} {
  return {
    listEmails: vi.fn(async (_account: AccountRecord, listOpts: ListEmailsOptions) => {
      if (opts.failList) throw new Error("list failed");
      const skip = listOpts.skip ?? 0;
      const limit = listOpts.limit ?? 25;
      return {
        items: items.slice(skip, skip + limit),
        hasMore: skip + limit < items.length,
        limit,
      } satisfies ListEmailsResult;
    }),
    readEmail: vi.fn(async (_account: AccountRecord, id: string) => {
      if (opts.failReadIds?.includes(id)) throw new Error(`read failed: ${id}`);
      const match = items.find((item) => item.id === id) ?? summary(id, "2026-01-01T00:00:00.000Z");
      return {
        ...match,
        bodyText: opts.body ?? `body ${id}`,
        attachments: [{ id: "att-1", name: "file.txt", size: 12 }],
      } satisfies EmailFull;
    }),
  };
}

function resolver(
  store: CursorStore,
  providers: Record<string, NewEmailProvider>,
): NewEmailResolver {
  return (email) => {
    const rec = store.getAccount(email);
    if (!rec) throw new Error(`no account registered for "${email}"`);
    return { account: rec, provider: providers[rec.email]! };
  };
}

function cursor(
  store: CursorStore,
  resolveProvider: NewEmailResolver,
  logger?: Logger,
): NewEmailCursor {
  return createNewEmailCursor({ store, resolveProvider, logger });
}

function loggedEvents(lines: string[]): string[] {
  return lines.map((line) => {
    const parsed: unknown = JSON.parse(line.replace(/^\[hypermail-mcp\] debug /, ""));
    return parsed && typeof parsed === "object" && "event" in parsed
      ? String(parsed.event)
      : "";
  });
}

describe("new-email checkpoint", () => {
  it("merges the same timestamp by unioning delivered IDs and normalizing them", () => {
    expect(mergeCheckpoints(
      { receivedAt: "2026-01-01T00:00:00.000Z", deliveredIdsAtReceivedAt: ["a", "b"] },
      { receivedAt: "2026-01-01T00:00:00+00:00", deliveredIdsAtReceivedAt: ["b", "c"] },
    )).toEqual({
      receivedAt: "2026-01-01T00:00:00.000Z",
      deliveredIdsAtReceivedAt: ["a", "b", "c"],
    });
  });

  it("lets a newer checkpoint replace delivered IDs and never regresses on an older one", () => {
    const current = {
      receivedAt: "2026-01-03T00:00:00.000Z",
      deliveredIdsAtReceivedAt: ["new"],
    };
    expect(mergeCheckpoints(current, {
      receivedAt: "2026-01-04T00:00:00.000Z",
      deliveredIdsAtReceivedAt: ["newer"],
    })).toEqual({
      receivedAt: "2026-01-04T00:00:00.000Z",
      deliveredIdsAtReceivedAt: ["newer"],
    });
    expect(mergeCheckpoints(current, {
      receivedAt: "2026-01-02T00:00:00.000Z",
      deliveredIdsAtReceivedAt: ["stale"],
    })).toEqual(current);
  });

  it("treats a malformed checkpoint as absent", () => {
    expect(normalizeCheckpoint({ receivedAt: "not-a-date", deliveredIdsAtReceivedAt: ["x"] }))
      .toBeUndefined();
  });

  it("claims in oldest-first order without repeating delivered candidates", () => {
    const claims = [
      { summaryId: "z", receivedAt: "2026-01-02T00:00:00.000Z", ids: ["z"] },
      { summaryId: "a", receivedAt: "2026-01-02T00:00:00.000Z", ids: ["a"] },
      { summaryId: "done", receivedAt: "2026-01-01T00:00:00.000Z", ids: ["done"] },
      { summaryId: "old", receivedAt: "2025-12-31T00:00:00.000Z", ids: ["old"] },
    ];
    const first = claimAgainstCheckpoint({
      receivedAt: "2026-01-01T00:00:00.000Z",
      deliveredIdsAtReceivedAt: ["done"],
    }, claims);
    expect(first.claimed).toEqual(["a", "z"]);
    expect(first.checkpoint).toEqual({
      receivedAt: "2026-01-02T00:00:00.000Z",
      deliveredIdsAtReceivedAt: ["a", "z"],
    });

    const again = claimAgainstCheckpoint(first.checkpoint, claims);
    expect(again.claimed).toEqual([]);
    expect(again.checkpoint).toEqual(first.checkpoint);
  });
});

describe("createNewEmailCursor", () => {
  it("initializes a missing checkpoint to the newest inbox timestamp", async () => {
    const acct = account("a@example.com");
    const { store, checkpoint } = memoryStore([acct]);
    const prov = provider([
      summary("newest", "2026-01-02T00:00:00.000Z"),
      summary("older", "2026-01-01T00:00:00.000Z"),
    ]);

    const batch = await cursor(store, resolver(store, { [acct.email]: prov }))
      .nextBatch({ account: acct.email, limit: 10 });

    expect(batch).toEqual({ count: 0, emails: [], errors: [] });
    expect(checkpoint(acct.email)).toEqual({
      receivedAt: "2026-01-02T00:00:00.000Z",
      deliveredIdsAtReceivedAt: ["newest"],
    });
    expect(prov.readEmail).not.toHaveBeenCalled();
  });

  it("reinitializes a baseline from a malformed checkpoint", async () => {
    const acct = account("a@example.com", {
      receivedAt: "not-a-date",
      deliveredIdsAtReceivedAt: ["x"],
    });
    const { store, checkpoint } = memoryStore([acct]);
    const prov = provider([summary("newest", "2026-01-02T00:00:00.000Z")]);

    const batch = await cursor(store, resolver(store, { [acct.email]: prov }))
      .nextBatch({ account: acct.email, limit: 10 });

    expect(batch).toMatchObject({ count: 0, emails: [], errors: [] });
    expect(checkpoint(acct.email)).toEqual({
      receivedAt: "2026-01-02T00:00:00.000Z",
      deliveredIdsAtReceivedAt: ["newest"],
    });
  });

  it("returns oldest unseen emails first and advances through the returned batch", async () => {
    const acct = account("a@example.com", {
      receivedAt: "2026-01-01T00:00:00.000Z",
      deliveredIdsAtReceivedAt: ["cursor"],
    });
    const { store, checkpoint } = memoryStore([acct]);
    const prov = provider([
      summary("3", "2026-01-04T00:00:00.000Z"),
      summary("2", "2026-01-03T00:00:00.000Z"),
      summary("1", "2026-01-02T00:00:00.000Z"),
      summary("cursor", "2026-01-01T00:00:00.000Z"),
    ]);

    const batch = await cursor(store, resolver(store, { [acct.email]: prov }))
      .nextBatch({ account: acct.email, limit: 2 });

    expect(batch.emails.map((email) => email.id)).toEqual(["1", "2"]);
    expect(checkpoint(acct.email)).toEqual({
      receivedAt: "2026-01-03T00:00:00.000Z",
      deliveredIdsAtReceivedAt: ["2"],
    });
  });

  it("orders same-timestamp candidates by id and drains the tie without repeats", async () => {
    const acct = account("a@example.com", {
      receivedAt: "2026-01-01T00:00:00.000Z",
      deliveredIdsAtReceivedAt: ["a"],
    });
    const { store, checkpoint } = memoryStore([acct]);
    const prov = provider([
      summary("c", "2026-01-01T00:00:00.000Z"),
      summary("b", "2026-01-01T00:00:00.000Z"),
      summary("a", "2026-01-01T00:00:00.000Z"),
    ]);
    const first = await cursor(store, resolver(store, { [acct.email]: prov }))
      .nextBatch({ account: acct.email, limit: 1 });

    expect(first.emails.map((email) => email.id)).toEqual(["b"]);
    expect(checkpoint(acct.email)).toEqual({
      receivedAt: "2026-01-01T00:00:00.000Z",
      deliveredIdsAtReceivedAt: ["a", "b"],
    });

    const second = await cursor(store, resolver(store, { [acct.email]: prov }))
      .nextBatch({ account: acct.email, limit: 1 });
    expect(second.emails.map((email) => email.id)).toEqual(["c"]);
  });

  it("paginates past a full first page to find the oldest pending message", async () => {
    const acct = account("a@example.com", {
      receivedAt: "2026-01-01T00:00:00.000Z",
      deliveredIdsAtReceivedAt: ["cursor"],
    });
    const { store, checkpoint } = memoryStore([acct]);
    const newer = Array.from({ length: 100 }, (_, index) =>
      summary(`newer-${index}`, "2026-01-03T00:00:00.000Z"));
    const items = [
      ...newer,
      summary("pending-page-two", "2026-01-02T00:00:00.000Z"),
      summary("cursor", "2026-01-01T00:00:00.000Z"),
    ];
    const prov = provider(items);

    const batch = await cursor(store, resolver(store, { [acct.email]: prov }))
      .nextBatch({ account: acct.email, limit: 1 });

    expect(batch.emails.map((email) => email.id)).toEqual(["pending-page-two"]);
    expect(prov.listEmails).toHaveBeenNthCalledWith(1, acct, {
      folder: "inbox",
      limit: 100,
      skip: 0,
    });
    expect(prov.listEmails).toHaveBeenNthCalledWith(2, acct, {
      folder: "inbox",
      limit: 100,
      skip: 100,
    });
    expect(checkpoint(acct.email)).toEqual({
      receivedAt: "2026-01-02T00:00:00.000Z",
      deliveredIdsAtReceivedAt: ["pending-page-two"],
    });
  });

  it("applies the global limit across accounts and reports per-account failures", async () => {
    const a = account("a@example.com", { receivedAt: "2026-01-01T00:00:00.000Z", deliveredIdsAtReceivedAt: [] });
    const b = account("b@example.com", { receivedAt: "2026-01-01T00:00:00.000Z", deliveredIdsAtReceivedAt: [] });
    const c = account("c@example.com", { receivedAt: "2026-01-01T00:00:00.000Z", deliveredIdsAtReceivedAt: [] });
    const { store } = memoryStore([a, b, c]);
    const providers = {
      [a.email]: provider([summary("a1", "2026-01-03T00:00:00.000Z")]),
      [b.email]: provider([summary("b1", "2026-01-02T00:00:00.000Z")]),
      [c.email]: provider([], { failList: true }),
    };

    const batch = await cursor(store, resolver(store, providers))
      .nextBatch({ limit: 1 });

    expect(batch.emails).toMatchObject([{ account: b.email, id: "b1" }]);
    expect(batch.errors).toEqual([{ account: c.email, message: "list failed" }]);
  });

  it("throws when no accounts are registered", async () => {
    const { store } = memoryStore([]);
    await expect(cursor(store, () => { throw new Error("unused"); }).nextBatch({ limit: 10 }))
      .rejects.toThrow("no accounts registered. Call add_account first.");
  });

  it("throws the resolver error for an unknown single account", async () => {
    const { store } = memoryStore([]);
    await expect(cursor(store, () => { throw new Error('no account registered for "x@example.com"'); })
      .nextBatch({ account: "x@example.com", limit: 10 }))
      .rejects.toThrow('no account registered for "x@example.com"');
  });

  it("collects all accounts in parallel", async () => {
    const a = account("a@example.com", { receivedAt: "2026-01-01T00:00:00.000Z", deliveredIdsAtReceivedAt: [] });
    const b = account("b@example.com", { receivedAt: "2026-01-01T00:00:00.000Z", deliveredIdsAtReceivedAt: [] });
    const { store } = memoryStore([a, b]);
    const started: string[] = [];
    const bothStarted = deferred<void>();
    const listsReleased = deferred<void>();
    const blockingProvider = (acct: AccountRecord, items: EmailSummary[]): NewEmailProvider => ({
      listEmails: vi.fn(async (_account: AccountRecord, listOpts: ListEmailsOptions) => {
        started.push(acct.email);
        if (started.length === 2) bothStarted.resolve();
        await listsReleased.promise;
        const skip = listOpts.skip ?? 0;
        const limit = listOpts.limit ?? 25;
        return {
          items: items.slice(skip, skip + limit),
          hasMore: skip + limit < items.length,
          limit,
        };
      }),
      readEmail: provider(items).readEmail,
    });
    const providers = {
      [a.email]: blockingProvider(a, [summary("a1", "2026-01-02T00:00:00.000Z")]),
      [b.email]: blockingProvider(b, [summary("b1", "2026-01-03T00:00:00.000Z")]),
    };

    vi.useFakeTimers();
    let batch;
    try {
      const pending = cursor(store, resolver(store, providers)).nextBatch({ limit: 2 });
      const parallelStarted = await Promise.race([
        bothStarted.promise.then(() => true),
        vi.advanceTimersByTimeAsync(25).then(() => false),
      ]);
      listsReleased.resolve();
      batch = await pending;
      expect(parallelStarted).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    expect(started).toEqual(expect.arrayContaining([a.email, b.email]));
    expect(batch.emails.map((email) => email.id)).toEqual(["a1", "b1"]);
  });

  it("continues all-account polling and reports a timed-out account", async () => {
    vi.useFakeTimers();
    try {
      const healthy = account("healthy@example.com", {
        receivedAt: "2026-01-01T00:00:00.000Z",
        deliveredIdsAtReceivedAt: [],
      });
      const broken = account("broken@example.com", {
        receivedAt: "2026-01-01T00:00:00.000Z",
        deliveredIdsAtReceivedAt: [],
      });
      const { store } = memoryStore([healthy, broken]);
      const brokenProvider: NewEmailProvider = {
        ...provider([]),
        listEmails: vi.fn(() => new Promise<ListEmailsResult>(() => undefined)),
      };

      const pending = cursor(store, resolver(store, {
        [healthy.email]: provider([summary("ok", "2026-01-02T00:00:00.000Z")]),
        [broken.email]: brokenProvider,
      })).nextBatch({ limit: 2 });
      await vi.advanceTimersByTimeAsync(ACCOUNT_POLL_TIMEOUT_MS);
      const batch = await pending;

      expect(batch.emails).toMatchObject([{ account: healthy.email, id: "ok" }]);
      expect(batch.errors).toEqual([
        {
          account: broken.email,
          message: `collect new-email candidates timed out after ${ACCOUNT_POLL_TIMEOUT_MS}ms for account ${broken.email}`,
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails a timed-out single-account poll cleanly", async () => {
    vi.useFakeTimers();
    try {
      const acct = account("broken@example.com", {
        receivedAt: "2026-01-01T00:00:00.000Z",
        deliveredIdsAtReceivedAt: [],
      });
      const { store, checkpoint } = memoryStore([acct]);
      const brokenProvider: NewEmailProvider = {
        ...provider([]),
        listEmails: vi.fn(() => new Promise<ListEmailsResult>(() => undefined)),
      };

      const pending = settle(
        cursor(store, resolver(store, { [acct.email]: brokenProvider }))
          .nextBatch({ account: acct.email, limit: 10 }),
      );
      await vi.advanceTimersByTimeAsync(ACCOUNT_POLL_TIMEOUT_MS);

      const outcome = await pending;
      expect(outcome.settled).toBe("rejected");
      expect(messageOf(outcome.settled === "rejected" ? outcome.error : undefined)).toBe(
        `collect new-email candidates timed out after ${ACCOUNT_POLL_TIMEOUT_MS}ms for account ${acct.email}`,
      );
      expect(checkpoint(acct.email)).toEqual(acct.newEmailCheckpoint);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["single", "all"] as const)(
    "does not claim a late hydrated read after a %s-account timeout, allowing retry",
    async (mode) => {
      vi.useFakeTimers();
      try {
        const checkpoint = { receivedAt: "2026-01-01T00:00:00.000Z", deliveredIdsAtReceivedAt: ["cursor"] };
        const acct = account("a@example.com", checkpoint);
        const { store } = memoryStore([acct]);
        const item = summary("pending", "2026-01-02T00:00:00.000Z");
        const prov = provider([item]);
        const lateRead = deferred<EmailFull>();
        prov.readEmail.mockImplementationOnce(() => lateRead.promise);
        const resolve = (email: string): { provider: NewEmailProvider; account: AccountRecord } => {
          const record = store.getAccount(email);
          if (!record) throw new Error(`no account registered for "${email}"`);
          return { provider: prov, account: record };
        };
        const batch = cursor(store, resolve);
        const args = mode === "single"
          ? { account: acct.email, limit: 10 }
          : { limit: 10 };

        const pending = settle(batch.nextBatch(args));
        await vi.advanceTimersByTimeAsync(ACCOUNT_POLL_TIMEOUT_MS + 1);
        const outcome = await pending;
        expect(outcome.settled).toBe(mode === "single" ? "rejected" : "resolved");
        if (outcome.settled === "rejected") {
          expect(messageOf(outcome.error)).toContain("hydrate new emails timed out");
        } else {
          expect(outcome.value).toMatchObject({
            count: 0,
            errors: [{ account: acct.email, message: expect.stringContaining("hydrate new emails timed out") }],
          });
        }
        lateRead.resolve({ ...item, bodyText: "late body" });
        await vi.advanceTimersByTimeAsync(0);
        expect(store.getAccount(acct.email)?.newEmailCheckpoint).toEqual(checkpoint);
        const retry = await batch.nextBatch(args);
        expect(retry.emails).toMatchObject([{ id: "pending", body: "body pending" }]);
        expect(store.getAccount(acct.email)?.newEmailCheckpoint).toEqual({
          receivedAt: item.receivedAt,
          deliveredIdsAtReceivedAt: ["pending"],
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["single", "all"] as const)(
    "does not initialize a late baseline after a %s-account timeout",
    async (mode) => {
      vi.useFakeTimers();
      try {
        const acct = account("a@example.com");
        const { store, checkpoint } = memoryStore([acct]);
        const baseline = summary("baseline", "2026-01-02T00:00:00.000Z");
        const items = [baseline];
        const prov = provider(items);
        const lateList = deferred<ListEmailsResult>();
        prov.listEmails.mockImplementationOnce(() => lateList.promise);
        const resolve = (email: string): { provider: NewEmailProvider; account: AccountRecord } => {
          const record = store.getAccount(email);
          if (!record) throw new Error(`no account registered for "${email}"`);
          return { provider: prov, account: record };
        };
        const batch = cursor(store, resolve);
        const args = mode === "single"
          ? { account: acct.email, limit: 0 }
          : { limit: 0 };

        const pending = settle(batch.nextBatch(args));
        await vi.advanceTimersByTimeAsync(ACCOUNT_POLL_TIMEOUT_MS + 1);
        const outcome = await pending;
        expect(outcome.settled).toBe(mode === "single" ? "rejected" : "resolved");
        if (outcome.settled === "rejected") {
          expect(messageOf(outcome.error)).toContain("collect new-email candidates timed out");
        } else {
          expect(outcome.value).toMatchObject({
            count: 0,
            errors: [{ account: acct.email, message: expect.stringContaining("collect new-email candidates timed out") }],
          });
        }
        lateList.resolve({ items: [baseline], hasMore: false, limit: 25 });
        await vi.advanceTimersByTimeAsync(0);
        expect(checkpoint(acct.email)).toBeUndefined();
        expect(await batch.nextBatch(args)).toMatchObject({ count: 0, errors: [] });
        expect(checkpoint(acct.email)).toEqual({
          receivedAt: baseline.receivedAt,
          deliveredIdsAtReceivedAt: ["baseline"],
        });
        items.unshift(summary("after-baseline", "2026-01-03T00:00:00.000Z"));
        const next = mode === "single"
          ? { account: acct.email, limit: 10 }
          : { limit: 10 };
        expect((await batch.nextBatch(next)).emails).toMatchObject([{ id: "after-baseline" }]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    ["single", "claim"], ["all", "claim"],
    ["single", "baseline"], ["all", "baseline"],
  ] as const)(
    "awaits a %s-account durable %s without racing the provider timeout",
    async (mode, stage) => {
      vi.useFakeTimers();
      try {
        const initialCheckpoint = stage === "claim"
          ? { receivedAt: "2026-01-01T00:00:00.000Z", deliveredIdsAtReceivedAt: [] }
          : undefined;
        const acct = account("a@example.com", initialCheckpoint);
        const { store, checkpoint } = memoryStore([acct]);
        const gate = deferred<void>();
        const commitStarted = deferred<void>();
        const realMutate = store.mutateCheckpoint.bind(store);
        store.mutateCheckpoint = async <T>(
          email: string,
          mutate: (
            current: NewEmailCheckpoint | undefined,
          ) => { next: NewEmailCheckpoint | undefined; result: T; changed: boolean },
        ): Promise<{ found: boolean; result: T | undefined }> => {
          commitStarted.resolve();
          await gate.promise;
          return realMutate(email, mutate);
        };
        const prov = provider([summary("pending", "2026-01-02T00:00:00.000Z")]);
        const resolve = (email: string): { provider: NewEmailProvider; account: AccountRecord } => {
          const record = store.getAccount(email);
          if (!record) throw new Error(`no account registered for "${email}"`);
          return { provider: prov, account: record };
        };
        const batch = cursor(store, resolve);
        const args = mode === "single"
          ? { account: acct.email, limit: 10 }
          : { limit: 10 };

        let settled = false;
        const pending = batch.nextBatch(args).then((result) => {
          settled = true;
          return result;
        });
        await commitStarted.promise;
        await vi.advanceTimersByTimeAsync(ACCOUNT_POLL_TIMEOUT_MS + 1);
        expect(settled).toBe(false);
        expect(checkpoint(acct.email)).toEqual(initialCheckpoint);
        vi.useRealTimers();
        gate.resolve();
        const result = await pending;
        expect(result).toMatchObject({
          emails: stage === "claim" ? [{ id: "pending" }] : [],
          errors: [],
        });
        expect(checkpoint(acct.email)).toEqual({
          receivedAt: "2026-01-02T00:00:00.000Z",
          deliveredIdsAtReceivedAt: ["pending"],
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    ["single", "claim"], ["all", "claim"],
    ["single", "baseline"], ["all", "baseline"],
  ] as const)(
    "reports %s-account %s persistence failures instead of returning delivery",
    async (mode, stage) => {
      const checkpoint = stage === "claim"
        ? { receivedAt: "2026-01-01T00:00:00.000Z", deliveredIdsAtReceivedAt: [] }
        : undefined;
      const acct = account("a@example.com", checkpoint);
      const { store, checkpoint: readCheckpoint } = memoryStore([acct]);
      const realMutate = store.mutateCheckpoint.bind(store);
      let calls = 0;
      store.mutateCheckpoint = async <T>(
        email: string,
        mutate: (
          current: NewEmailCheckpoint | undefined,
        ) => { next: NewEmailCheckpoint | undefined; result: T; changed: boolean },
      ): Promise<{ found: boolean; result: T | undefined }> => {
        calls += 1;
        if (calls === 1) throw new Error("persistence failed");
        return realMutate(email, mutate);
      };
      const prov = provider([summary("pending", "2026-01-02T00:00:00.000Z")]);
      const resolve = (email: string): { provider: NewEmailProvider; account: AccountRecord } => {
        const record = store.getAccount(email);
        if (!record) throw new Error(`no account registered for "${email}"`);
        return { provider: prov, account: record };
      };
      const batch = cursor(store, resolve);
      const args = mode === "single"
        ? { account: acct.email, limit: 10 }
        : { limit: 10 };

      if (mode === "single") {
        await expect(batch.nextBatch(args)).rejects.toThrow("persistence failed");
      } else {
        expect(await batch.nextBatch(args)).toMatchObject({
          emails: [],
          errors: [{ account: acct.email, message: "persistence failed" }],
        });
      }
      expect(readCheckpoint(acct.email)).toEqual(checkpoint);
    },
  );

  it("fails a single-account call and does not advance when a selected read fails", async () => {
    const checkpoint = { receivedAt: "2026-01-01T00:00:00.000Z", deliveredIdsAtReceivedAt: [] };
    const acct = account("a@example.com", checkpoint);
    const { store, checkpoint: readCheckpoint } = memoryStore([acct]);
    const prov = provider([summary("1", "2026-01-02T00:00:00.000Z")], { failReadIds: ["1"] });

    await expect(cursor(store, resolver(store, { [acct.email]: prov }))
      .nextBatch({ account: acct.email, limit: 10 }))
      .rejects.toThrow("read failed: 1");
    expect(readCheckpoint(acct.email)).toEqual(checkpoint);
  });

  it("supports limit 0 without reading or advancing initialized accounts", async () => {
    const acct = account("a@example.com", {
      receivedAt: "2026-01-01T00:00:00.000Z",
      deliveredIdsAtReceivedAt: [],
    });
    const { store, checkpoint } = memoryStore([acct]);
    const prov = provider([summary("1", "2026-01-02T00:00:00.000Z")]);

    const batch = await cursor(store, resolver(store, { [acct.email]: prov }))
      .nextBatch({ account: acct.email, limit: 0 });

    expect(batch).toMatchObject({ count: 0, emails: [], errors: [] });
    expect(prov.readEmail).not.toHaveBeenCalled();
    expect(checkpoint(acct.email)).toEqual(acct.newEmailCheckpoint);
  });

  it("returns markdown bodies with truncation metadata and attachment metadata", async () => {
    const acct = account("a@example.com", {
      receivedAt: "2026-01-01T00:00:00.000Z",
      deliveredIdsAtReceivedAt: [],
    });
    const { store } = memoryStore([acct]);
    const prov = provider([
      { ...summary("1", "2026-01-02T00:00:00.000Z"), hasAttachments: true },
    ], { body: "x".repeat(20_001) });

    const batch = await cursor(store, resolver(store, { [acct.email]: prov }))
      .nextBatch({ account: acct.email, limit: 10 });
    const email = batch.emails[0]!;

    expect(email.bodyFormat).toBe("markdown");
    expect(email.body.length).toBe(20_000);
    expect(email.bodyTruncated).toBe(true);
    expect(email.bodyOriginalLength).toBe(20_001);
    expect(email.attachments).toEqual([{ id: "att-1", name: "file.txt", size: 12 }]);
  });

  it("copies each hydrated email's native link or unavailable reason", async () => {
    const acct = account("a@example.com", {
      receivedAt: "2026-01-01T00:00:00.000Z",
      deliveredIdsAtReceivedAt: [],
    });
    const { store } = memoryStore([acct]);
    const prov = provider([
      {
        ...summary("linked", "2026-01-03T00:00:00.000Z"),
        webUrl: "https://outlook.office.com/mail/linked",
      },
      {
        ...summary("imap", "2026-01-02T00:00:00.000Z"),
        webUrlUnavailableReason: "IMAP does not expose native web links.",
      },
    ]);

    const batch = await cursor(store, resolver(store, { [acct.email]: prov }))
      .nextBatch({ account: acct.email, limit: 10 });

    expect(batch.emails).toMatchObject([
      { id: "imap", webUrlUnavailableReason: "IMAP does not expose native web links." },
      { id: "linked", webUrl: "https://outlook.office.com/mail/linked" },
    ]);
  });

  it("emits the get-new-emails debug decisions", async () => {
    const acct = account("a@example.com", {
      receivedAt: "2026-01-01T00:00:00.000Z",
      deliveredIdsAtReceivedAt: ["cursor"],
    });
    const { store } = memoryStore([acct]);
    const prov = provider([
      summary("1", "2026-01-02T00:00:00.000Z"),
      summary("cursor", "2026-01-01T00:00:00.000Z"),
    ]);
    const lines: string[] = [];
    const logger = createLogger({ enabled: true, write: (line) => lines.push(line) });

    const batch = await cursor(store, resolver(store, { [acct.email]: prov }), logger)
      .nextBatch({ account: acct.email, limit: 1 });

    expect(batch.count).toBe(1);
    expect(loggedEvents(lines)).toEqual(expect.arrayContaining([
      "start",
      "candidatesCollected",
      "selected",
      "hydrated",
      "claimed",
      "end",
    ]));
  });

  it("logs accountError for a failing account alongside a healthy one", async () => {
    const a = account("a@example.com", { receivedAt: "2026-01-01T00:00:00.000Z", deliveredIdsAtReceivedAt: [] });
    const b = account("b@example.com", { receivedAt: "2026-01-01T00:00:00.000Z", deliveredIdsAtReceivedAt: [] });
    const { store } = memoryStore([a, b]);
    const lines: string[] = [];
    const logger = createLogger({ enabled: true, write: (line) => lines.push(line) });

    await cursor(store, resolver(store, {
      [a.email]: provider([summary("a1", "2026-01-02T00:00:00.000Z")]),
      [b.email]: provider([], { failList: true }),
    }), logger).nextBatch({ limit: 2 });

    expect(loggedEvents(lines)).toContain("accountError");
  });

  it("unions same-timestamp claims across stale store instances", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "hypermail-new-emails-"));
    const key = Buffer.alloc(32, 7);
    try {
      const base = await AccountStore.open({ dataDir, key });
      const acct = await base.upsertAccount(account("a@example.com", {
        receivedAt: "2026-01-01T00:00:00.000Z",
        deliveredIdsAtReceivedAt: ["cursor"],
      }));

      const storeA = await AccountStore.open({ dataDir, key });
      const storeB = await AccountStore.open({ dataDir, key });
      const shared = "2026-01-02T00:00:00.000Z";
      const items = (id: string) => [
        summary(id, shared),
        summary("cursor", "2026-01-01T00:00:00.000Z"),
      ];

      const [first, second] = await Promise.all([
        cursor(storeA, resolver(storeA, { [acct.email]: provider(items("a")) }))
          .nextBatch({ account: acct.email, limit: 1 }),
        cursor(storeB, resolver(storeB, { [acct.email]: provider(items("b")) }))
          .nextBatch({ account: acct.email, limit: 1 }),
      ]);

      expect([...first.emails, ...second.emails].map((email) => email.id).sort())
        .toEqual(["a", "b"]);
      const reopened = await AccountStore.open({ dataDir, key });
      const checkpoint = reopened.getAccount(acct.email)?.newEmailCheckpoint;
      expect(checkpoint?.receivedAt).toBe(shared);
      expect([...(checkpoint?.deliveredIdsAtReceivedAt ?? [])].sort()).toEqual(["a", "b"]);
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("does not regress a newer checkpoint from a stale store instance", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "hypermail-new-emails-"));
    const key = Buffer.alloc(32, 7);
    try {
      const base = await AccountStore.open({ dataDir, key });
      const acct = await base.upsertAccount(account("a@example.com", {
        receivedAt: "2026-01-01T00:00:00.000Z",
        deliveredIdsAtReceivedAt: ["cursor"],
      }));

      const stale = await AccountStore.open({ dataDir, key });
      const fresh = await AccountStore.open({ dataDir, key });
      await fresh.mutateCheckpoint(acct.email, () => ({
        next: {
          receivedAt: "2026-01-04T00:00:00.000Z",
          deliveredIdsAtReceivedAt: ["newer"],
        },
        result: undefined,
        changed: true,
      }));

      const batch = await cursor(stale, resolver(stale, {
        [acct.email]: provider([
          summary("older", "2026-01-02T00:00:00.000Z"),
          summary("cursor", "2026-01-01T00:00:00.000Z"),
        ]),
      })).nextBatch({ account: acct.email, limit: 10 });

      expect(batch).toMatchObject({ count: 0, emails: [], errors: [] });
      const reopened = await AccountStore.open({ dataDir, key });
      expect(reopened.getAccount(acct.email)?.newEmailCheckpoint).toEqual({
        receivedAt: "2026-01-04T00:00:00.000Z",
        deliveredIdsAtReceivedAt: ["newer"],
      });
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("claims concurrent hydrated candidates only once across store instances", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "hypermail-new-emails-"));
    const key = Buffer.alloc(32, 7);
    try {
      const base = await AccountStore.open({ dataDir, key });
      const acct = await base.upsertAccount(account("a@example.com", {
        receivedAt: "2026-01-01T00:00:00.000Z",
        deliveredIdsAtReceivedAt: ["cursor"],
      }));
      const items = [
        summary("new", "2026-01-02T00:00:00.000Z"),
        summary("cursor", "2026-01-01T00:00:00.000Z"),
      ];

      let readCount = 0;
      const bothRead = deferred<void>();
      const blockedProvider = (): NewEmailProvider => ({
        listEmails: vi.fn(async (_account: AccountRecord, listOpts: ListEmailsOptions) => {
          const skip = listOpts.skip ?? 0;
          const limit = listOpts.limit ?? 25;
          return {
            items: items.slice(skip, skip + limit),
            hasMore: skip + limit < items.length,
            limit,
          };
        }),
        readEmail: vi.fn(async (_account: AccountRecord, id: string) => {
          readCount += 1;
          if (readCount === 2) bothRead.resolve();
          await bothRead.promise;
          const match = items.find((item) => item.id === id)!;
          return { ...match, bodyText: `body ${id}` };
        }),
      });

      const storeA = await AccountStore.open({ dataDir, key });
      const storeB = await AccountStore.open({ dataDir, key });
      const resolveFor = (store: AccountStore): NewEmailResolver => (email) => {
        const record = store.getAccount(email);
        if (!record) throw new Error(`no account registered for "${email}"`);
        return { provider: blockedProvider(), account: record };
      };

      const [first, second] = await Promise.all([
        cursor(storeA, resolveFor(storeA)).nextBatch({ account: acct.email, limit: 1 }),
        cursor(storeB, resolveFor(storeB)).nextBatch({ account: acct.email, limit: 1 }),
      ]);
      const delivered = [...first.emails, ...second.emails].map((email) => email.id);

      expect(delivered).toEqual(["new"]);
      expect([first.count, second.count].sort()).toEqual([0, 1]);
      const reopened = await AccountStore.open({ dataDir, key });
      expect(reopened.getAccount(acct.email)?.newEmailCheckpoint).toEqual({
        receivedAt: "2026-01-02T00:00:00.000Z",
        deliveredIdsAtReceivedAt: ["new"],
      });
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});