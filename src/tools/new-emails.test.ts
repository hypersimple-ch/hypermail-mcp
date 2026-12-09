import { describe, expect, it, vi } from "vitest";

import { registerNewEmailTool, type NewEmailToolContext } from "./new-emails.js";
import type { AccountRecord, NewEmailCheckpoint } from "../store/account-store.js";
import type { CursorStore, NewEmailProvider } from "../new-emails/index.js";
import type { EmailFull, EmailSummary, ListEmailsOptions, ListEmailsResult } from "../providers/types.js";
import type { ResolvedTools } from "../config.js";
import type { GmailClientFactory } from "../providers/gmail/client.js";
import { listEmails as listGmailEmails } from "../providers/gmail/read-ops.js";

const tools: ResolvedTools = { enabledTools: null, disabledTools: null };

type Handler = (args: { account?: string; limit?: number }) => Promise<unknown>;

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

/** Tiny in-memory store: a Map plus the atomic checkpoint hook, no cursor logic. */
function memoryStore(initial: AccountRecord[]): CursorStore {
  const records = new Map(initial.map((rec) => [rec.email.toLowerCase(), { ...rec }]));
  return {
    listAccounts: () => [...records.values()].map((rec) => ({ ...rec })),
    getAccount: (email) => {
      const rec = records.get(email.trim().toLowerCase());
      return rec ? { ...rec } : undefined;
    },
    mutateCheckpoint: async <T>(
      email: string,
      mutate: (
        current: NewEmailCheckpoint | undefined,
      ) => { next: NewEmailCheckpoint | undefined; result: T; changed: boolean },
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
  };
}

function provider(items: EmailSummary[]): NewEmailProvider {
  return {
    listEmails: async (_account: AccountRecord, listOpts: ListEmailsOptions) => {
      const skip = listOpts.skip ?? 0;
      const limit = listOpts.limit ?? 25;
      return {
        items: items.slice(skip, skip + limit),
        hasMore: skip + limit < items.length,
        limit,
      } satisfies ListEmailsResult;
    },
    readEmail: async (_account: AccountRecord, id: string) => {
      const match = items.find((item) => item.id === id) ?? summary(id, "2026-01-01T00:00:00.000Z");
      return {
        ...match,
        bodyText: `body ${id}`,
        attachments: [{ id: "att-1", name: "file.txt", size: 12 }],
      } satisfies EmailFull;
    },
  };
}

function browseRegistry(
  accounts: AccountRecord[],
  providers: Record<string, NewEmailProvider>,
): NewEmailToolContext["registry"] {
  const byEmail = new Map(accounts.map((rec) => [rec.email.toLowerCase(), rec]));
  return {
    resolveBrowse: (email: string) => {
      const rec = byEmail.get(email.toLowerCase());
      if (!rec) throw new Error(`no account registered for "${email}". Call add_account first.`);
      return { account: rec, provider: providers[rec.email]! };
    },
  };
}

interface RegisteredTool {
  name: string;
  config: { inputSchema: { parse(value: unknown): unknown }; outputSchema: unknown };
  handler: Handler;
}

function register(
  store: CursorStore,
  registry: NewEmailToolContext["registry"],
): RegisteredTool {
  let registered: RegisteredTool | undefined;
  const server = {
    registerTool: vi.fn((name: string, config: RegisteredTool["config"], handler: Handler) => {
      registered = { name, config, handler };
    }),
  };
  registerNewEmailTool(server as never, { store, registry, tools });
  if (!registered) throw new Error("tool was not registered");
  return registered;
}

function structured(result: unknown): Record<string, unknown> {
  return (result as { structuredContent: Record<string, unknown> }).structuredContent;
}

describe("get_new_emails tool", () => {
  it("registers the exact tool name and validates its input schema", () => {
    const tool = register(memoryStore([]), browseRegistry([], {}));

    expect(tool.name).toBe("get_new_emails");
    expect(tool.config.inputSchema.parse({ account: "a@example.com", limit: 0 })).toEqual({
      account: "a@example.com",
      limit: 0,
    });
    expect(() => tool.config.inputSchema.parse({ account: "not-an-email" })).toThrow();
    expect(() => tool.config.inputSchema.parse({ limit: -1 })).toThrow();
  });

  it("returns an error when no accounts are registered", async () => {
    const tool = register(memoryStore([]), browseRegistry([], {}));

    const result = await tool.handler({});

    expect(result).toMatchObject({
      isError: true,
      content: [
        { type: "text", text: "no accounts registered. Call add_account first." },
      ],
    });
  });

  it("polls one account through the resolveBrowse seam", async () => {
    const acct = account("a@example.com", {
      receivedAt: "2026-01-01T00:00:00.000Z",
      deliveredIdsAtReceivedAt: ["cursor"],
    });
    const store = memoryStore([acct]);
    const resolveBrowse = vi.fn(browseRegistry([acct], {
      [acct.email]: provider([
        summary("1", "2026-01-02T00:00:00.000Z"),
        summary("cursor", "2026-01-01T00:00:00.000Z"),
      ]),
    }).resolveBrowse);
    const tool = register(store, { resolveBrowse });

    const result = await tool.handler({ account: acct.email, limit: 1 });
    const data = structured(result);

    expect(resolveBrowse).toHaveBeenCalledWith(acct.email);
    expect(data).toMatchObject({
      count: 1,
      emails: [{ account: acct.email, id: "1", body: "body 1", bodyFormat: "markdown" }],
      errors: [],
    });
  });

  it("defaults limit to 10", async () => {
    const acct = account("a@example.com", {
      receivedAt: "2026-01-01T00:00:00.000Z",
      deliveredIdsAtReceivedAt: [],
    });
    const items = Array.from({ length: 11 }, (_, idx) =>
      summary(String(11 - idx), `2026-01-${String(12 - idx).padStart(2, "0")}T00:00:00.000Z`));
    const tool = register(memoryStore([acct]), browseRegistry([acct], {
      [acct.email]: provider(items),
    }));

    const data = structured(await tool.handler({ account: acct.email }));

    expect(data.count).toBe(10);
    expect((data.emails as Array<{ id: string }>).map((email) => email.id)).toEqual([
      "1", "2", "3", "4", "5", "6", "7", "8", "9", "10",
    ]);
  });

  it("returns an error when the resolver rejects the account", async () => {
    const tool = register(memoryStore([]), browseRegistry([], {}));

    const result = await tool.handler({ account: "missing@example.com" });

    expect(result).toMatchObject({
      isError: true,
      content: [
        { type: "text", text: 'no account registered for "missing@example.com". Call add_account first.' },
      ],
    });
  });

  it("discovers the oldest pending Gmail message beyond an exact full first page", async () => {
    const acct = {
      ...account("gmail@example.com", {
        receivedAt: "2026-01-01T00:00:00.000Z",
        deliveredIdsAtReceivedAt: ["cursor"],
      }),
      provider: "gmail" as const,
    };
    const store = memoryStore([acct]);
    const newer = Array.from({ length: 100 }, (_, index) =>
      summary(`newer-${index}`, "2026-01-03T00:00:00.000Z"));
    const items = [
      ...newer,
      summary("pending-page-two", "2026-01-02T00:00:00.000Z"),
      summary("cursor", "2026-01-01T00:00:00.000Z"),
    ];
    const gmail = {
      users: {
        messages: {
          list: vi.fn(async ({ pageToken }: { pageToken?: string }) => ({
            data: pageToken === "page-two"
              ? { messages: items.slice(100).map(({ id }) => ({ id })) }
              : {
                  messages: newer.map(({ id }) => ({ id })),
                  nextPageToken: "page-two",
                },
          })),
          get: vi.fn(async ({ id }: { id: string }) => {
            const item = items.find((entry) => entry.id === id);
            if (!item) throw new Error(`unknown fixture message: ${id}`);
            return {
              data: {
                id,
                labelIds: ["INBOX"],
                internalDate: String(Date.parse(item.receivedAt!)),
                payload: { headers: [{ name: "Subject", value: item.subject }] },
              },
            };
          }),
        },
      },
    };
    // Fake only the API boundary; use real Gmail pagination and metadata hydration.
    const clients = { get: () => ({ gmail }) } as unknown as GmailClientFactory;
    const base = provider(items);
    const tool = register(store, browseRegistry([acct], {
      [acct.email]: {
        listEmails: (stored, options) => listGmailEmails(clients, stored, options),
        readEmail: base.readEmail,
      },
    }));

    const data = structured(await tool.handler({ account: acct.email, limit: 1 }));

    expect(data.emails).toMatchObject([{ id: "pending-page-two" }]);
    expect(store.getAccount(acct.email)?.newEmailCheckpoint).toEqual({
      receivedAt: "2026-01-02T00:00:00.000Z",
      deliveredIdsAtReceivedAt: ["pending-page-two"],
    });
  });
});