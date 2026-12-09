import { describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { registerBrowseTools } from "./browse.js";
import type { ResolvedTools } from "../config.js";
import type { EmailProvider, EmailSummary } from "../providers/types.js";
import type { Registry } from "../providers/registry.js";
import type { AccountRecord, AccountStore } from "../store/account-store.js";

const tools: ResolvedTools = {
  enabledTools: new Set(["search_emails", "read_email", "read_attachment"]),
  disabledTools: null,
};

interface SearchArgs {
  account?: string;
  query?: string;
  from?: string;
  to?: string;
  cc?: string;
  folder?: string;
  unreadOnly?: boolean;
  limit?: number;
  skip?: number;
}

type Handler = (args: SearchArgs) => Promise<unknown>;
type InputSchema = { parse(input: unknown): SearchArgs };

function account(email: string): AccountRecord {
  return {
    email,
    provider: "imap",
    tokens: {},
    addedAt: "2026-01-01T00:00:00.000Z",
  };
}

function summary(id: string, subject = id): EmailSummary {
  return { id, subject };
}

function store(accounts: AccountRecord[]): AccountStore {
  return {
    listAccounts: vi.fn(() => accounts),
  } as unknown as AccountStore;
}

function provider(items: EmailSummary[] = [], hasMore = false, limit = 25): EmailProvider {
  return {
    id: "imap",
    searchEmails: vi.fn(async () => ({ items, hasMore, limit })),
  } as unknown as EmailProvider;
}

function registry(accounts: AccountRecord[], providers: Record<string, EmailProvider>): Registry {
  const byEmail = new Map(accounts.map((rec) => [rec.email, rec]));
  return {
    resolveByEmail: vi.fn((email: string) => {
      const rec = byEmail.get(email);
      if (!rec) throw new Error(`no account registered for "${email}"`);
      return { account: rec, provider: providers[rec.email] };
    }),
  } as unknown as Registry;
}

function registerHandler(store: AccountStore, reg: Registry): Handler {
  let handler: Handler | undefined;
  let inputSchema: InputSchema | undefined;
  const server = {
    registerTool: vi.fn((name: string, config: { inputSchema: InputSchema }, cb: Handler) => {
      if (name === "search_emails") {
        handler = cb;
        inputSchema = config.inputSchema;
      }
    }),
  };

  registerBrowseTools(server as never, { store, registry: reg, tools });
  if (!handler || !inputSchema) throw new Error("search_emails was not registered");
  const registeredHandler = handler;
  const registeredSchema = inputSchema;
  return (args) => registeredHandler(registeredSchema.parse(args));
}

function structured(result: unknown): Record<string, unknown> {
  return (result as { structuredContent: Record<string, unknown> }).structuredContent;
}

function registerBrowseHandler(
  name: string,
  store: AccountStore,
  reg: Registry,
): (args: Record<string, unknown>) => Promise<unknown> {
  let handler: ((args: Record<string, unknown>) => Promise<unknown>) | undefined;
  let inputSchema: { parse(input: unknown): Record<string, unknown> } | undefined;
  const server = {
    registerTool: vi.fn((registeredName: string, config: {
      inputSchema: { parse(input: unknown): Record<string, unknown> };
    }, cb: (args: Record<string, unknown>) => Promise<unknown>) => {
      if (registeredName === name) {
        handler = cb;
        inputSchema = config.inputSchema;
      }
    }),
  };

  registerBrowseTools(server as never, { store, registry: reg, tools });
  if (!handler || !inputSchema) throw new Error(`${name} was not registered`);
  const registeredHandler = handler;
  const registeredSchema = inputSchema;
  return (args) => registeredHandler(registeredSchema.parse(args));
}

describe("search_emails", () => {
  it("routes an explicit account to one provider and annotates returned items", async () => {
    const a = account("a@example.com");
    const b = account("b@example.com");
    const providerA = provider([{ ...summary("a1", "hello"), conversationId: "thread-a1" }]);
    const providerB = provider([summary("b1", "hello")]);
    const reg = registry([a, b], {
      [a.email]: providerA,
      [b.email]: providerB,
    });
    const handler = registerHandler(store([a, b]), reg);

    const data = structured(await handler({ account: a.email, query: "hello", limit: 5 }));

    expect(reg.resolveByEmail).toHaveBeenCalledTimes(1);
    expect(reg.resolveByEmail).toHaveBeenCalledWith(a.email);
    expect(providerA.searchEmails).toHaveBeenCalledWith(a, {
      query: "hello",
      limit: 5,
    });
    expect(providerB.searchEmails).not.toHaveBeenCalled();
    expect(data).toEqual({
      account: a.email,
      count: 1,
      items: [{ id: "a1", subject: "hello", conversationId: "thread-a1", account: a.email }],
      skip: 0,
      hasMore: false,
      limit: 25,
      errors: [],
    });
  });

  it("reports the provider's effective limit after clamping", async () => {
    const a = account("a@example.com");
    const providerA = provider([summary("a1")], true, 100);
    const handler = registerHandler(store([a]), registry([a], { [a.email]: providerA }));

    const data = structured(await handler({ account: a.email, limit: 200 }));

    expect(providerA.searchEmails).toHaveBeenCalledWith(a, { limit: 200 });
    expect(data).toMatchObject({ skip: 0, hasMore: true, limit: 100 });
  });

  it("reports the clamped merged-page limit on all-account searches", async () => {
    const a = account("a@example.com");
    const b = account("b@example.com");
    const providerA = provider([summary("a1")], false, 30);
    const providerB = provider([summary("b1")], false, 30);
    const handler = registerHandler(store([a, b]), registry([a, b], {
      [a.email]: providerA,
      [b.email]: providerB,
    }));

    const data = structured(await handler({ skip: 20, limit: 10 }));

    expect(providerA.searchEmails).toHaveBeenCalledWith(a, { skip: 0, limit: 30 });
    expect(data).toMatchObject({ account: "all", skip: 20, limit: 10 });
  });

  it("clamps all-account results to 100 items and reports the applied cap", async () => {
    const a = account("a@example.com");
    const b = account("b@example.com");
    const itemsFor = (prefix: string) =>
      Array.from({ length: 60 }, (_, i) => ({
        ...summary(`${prefix}${i}`),
        receivedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      }));
    const providerA = provider(itemsFor("a"), true, 100);
    const providerB = provider(itemsFor("b"), true, 100);
    const handler = registerHandler(store([a, b]), registry([a, b], {
      [a.email]: providerA,
      [b.email]: providerB,
    }));

    const data = structured(await handler({ limit: 200 }));

    expect(providerA.searchEmails).toHaveBeenCalledWith(a, { skip: 0, limit: 100 });
    expect(providerB.searchEmails).toHaveBeenCalledWith(b, { skip: 0, limit: 100 });
    expect(data.count).toBe(100);
    expect(data.limit).toBe(100);
    expect(data.hasMore).toBe(true);
  });

  it("supports structured-only filters and trims their values", async () => {
    const a = account("a@example.com");
    const providerA = provider();
    const handler = registerHandler(store([a]), registry([a], {
      [a.email]: providerA,
    }));

    await handler({ account: a.email, from: " Alain ", to: " user@example.com ", cc: " Copy " });

    expect(providerA.searchEmails).toHaveBeenCalledWith(a, {
      from: "Alain",
      to: "user@example.com",
      cc: "Copy",
    });
  });

  it("combines free text and structured filters in one options object", async () => {
    const a = account("a@example.com");
    const providerA = provider();
    const handler = registerHandler(store([a]), registry([a], {
      [a.email]: providerA,
    }));

    await handler({ account: a.email, query: "invoice", from: "sender@example.com" });

    expect(providerA.searchEmails).toHaveBeenCalledWith(a, {
      query: "invoice",
      from: "sender@example.com",
    });
  });

  it("allows calls with no search criterion (lists all non-spam/trash mail)", async () => {
    const a = account("a@example.com");
    const providerA = provider([summary("a1", "hello")], true);
    const handler = registerHandler(store([a]), registry([a], {
      [a.email]: providerA,
    }));

    const data = structured(await handler({ account: a.email, limit: 20 }));

    expect(providerA.searchEmails).toHaveBeenCalledWith(a, { limit: 20 });
    expect(data).toEqual({
      account: a.email,
      count: 1,
      items: [{ id: "a1", subject: "hello", account: a.email }],
      skip: 0,
      hasMore: true,
      limit: 25,
      errors: [],
    });
  });

  it("rejects whitespace-only criteria", () => {
    const handler = registerHandler(store([]), registry([], {}));
    expect(() => handler({ query: "   " })).toThrow();
  });

  it("forwards folder, unreadOnly, and skip options", async () => {
    const a = account("a@example.com");
    const providerA = provider();
    const handler = registerHandler(store([a]), registry([a], {
      [a.email]: providerA,
    }));

    await handler({ account: a.email, folder: "inbox", unreadOnly: true, skip: 5, limit: 10 });

    expect(providerA.searchEmails).toHaveBeenCalledWith(a, {
      folder: "inbox",
      unreadOnly: true,
      skip: 5,
      limit: 10,
    });
  });

  it("searches all accounts in parallel when account is omitted", async () => {
    const a = account("a@example.com");
    const b = account("b@example.com");
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const providerA = provider();
    const providerB = provider();
    vi.mocked(providerA.searchEmails).mockImplementation(async () => {
      started.push(a.email);
      await gate;
      return { items: [{ ...summary("a1"), receivedAt: "2026-01-02T00:00:00.000Z" }], hasMore: false, limit: 10 };
    });
    vi.mocked(providerB.searchEmails).mockImplementation(async () => {
      started.push(b.email);
      await gate;
      return { items: [{ ...summary("b1"), receivedAt: "2026-01-01T00:00:00.000Z" }], hasMore: false, limit: 10 };
    });
    const handler = registerHandler(store([a, b]), registry([a, b], {
      [a.email]: providerA,
      [b.email]: providerB,
    }));

    const result = handler({ query: "invoice", limit: 10 });
    await Promise.resolve();

    expect(started).toEqual([a.email, b.email]);
    release();
    const data = structured(await result);

    expect(providerA.searchEmails).toHaveBeenCalledWith(a, {
      query: "invoice",
      skip: 0,
      limit: 10,
    });
    expect(providerB.searchEmails).toHaveBeenCalledWith(b, {
      query: "invoice",
      skip: 0,
      limit: 10,
    });
    expect(data).toEqual({
      account: "all",
      accounts: [a.email, b.email],
      count: 2,
      items: [
        { id: "a1", subject: "a1", receivedAt: "2026-01-02T00:00:00.000Z", account: a.email },
        { id: "b1", subject: "b1", receivedAt: "2026-01-01T00:00:00.000Z", account: b.email },
      ],
      skip: 0,
      hasMore: false,
      limit: 10,
      errors: [],
    });
  });
  it("merges multi-account results by date descending and applies global skip and limit", async () => {
    const a = account("a@example.com");
    const b = account("b@example.com");
    const providerA = provider([
      { ...summary("a-new"), receivedAt: "2026-01-04T00:00:00.000Z" },
      { ...summary("a-old"), receivedAt: "2026-01-01T00:00:00.000Z" },
    ]);
    const providerB = provider([
      { ...summary("b-mid"), receivedAt: "2026-01-03T00:00:00.000Z" },
      { ...summary("b-older"), receivedAt: "2026-01-02T00:00:00.000Z" },
    ]);
    const handler = registerHandler(store([a, b]), registry([a, b], {
      [a.email]: providerA,
      [b.email]: providerB,
    }));

    const data = structured(await handler({ skip: 1, limit: 2 }));

    expect(providerA.searchEmails).toHaveBeenCalledWith(a, { skip: 0, limit: 3 });
    expect(providerB.searchEmails).toHaveBeenCalledWith(b, { skip: 0, limit: 3 });
    expect(data).toEqual({
      account: "all",
      accounts: [a.email, b.email],
      count: 2,
      items: [
        { id: "b-mid", subject: "b-mid", receivedAt: "2026-01-03T00:00:00.000Z", account: b.email },
        { id: "b-older", subject: "b-older", receivedAt: "2026-01-02T00:00:00.000Z", account: b.email },
      ],
      skip: 1,
      hasMore: true,
      limit: 2,
      errors: [],
    });
  });


  it("reports per-account errors without discarding successful results", async () => {
    const a = account("a@example.com");
    const b = account("b@example.com");
    const providerA = provider([summary("a1")]);
    const providerB = provider();
    vi.mocked(providerB.searchEmails).mockRejectedValue(new Error("search failed"));
    const handler = registerHandler(store([a, b]), registry([a, b], {
      [a.email]: providerA,
      [b.email]: providerB,
    }));

    const data = structured(await handler({ query: "invoice" }));

    expect(data).toEqual({
      account: "all",
      accounts: [a.email, b.email],
      count: 1,
      items: [{ id: "a1", subject: "a1", account: a.email }],
      skip: 0,
      hasMore: false,
      limit: 25,
      errors: [{ account: b.email, message: "search failed" }],
    });
  });

  it("fails clearly when all-account search has no registered accounts", async () => {
    const handler = registerHandler(store([]), registry([], {}));

    const result = await handler({ query: "invoice" });

    expect(result).toMatchObject({
      isError: true,
      content: [
        { type: "text", text: "no accounts registered. Call add_account first." },
      ],
    });
  });

  it("preserves a native web link on each multi-account search result", async () => {
    const a = account("a@example.com");
    const b = account("b@example.com");
    const providerA = provider([{ ...summary("a1"), webUrl: "https://outlook.office.com/mail/a1" }]);
    const providerB = provider([{ ...summary("b1"), webUrlUnavailableReason: "IMAP does not expose native web links." }]);
    const handler = registerHandler(store([a, b]), registry([a, b], {
      [a.email]: providerA,
      [b.email]: providerB,
    }));

    const data = structured(await handler({ query: "invoice" }));

    expect(data.items).toEqual([
      { id: "a1", subject: "a1", webUrl: "https://outlook.office.com/mail/a1", account: a.email },
      { id: "b1", subject: "b1", webUrlUnavailableReason: "IMAP does not expose native web links.", account: b.email },
    ]);
  });
});

describe("browse web links", () => {
  it("preserves repeated unavailable reasons for every IMAP-style search item", async () => {
    const acct = account("imap@example.com");
    const reason = "IMAP does not expose native web links.";
    const prov = {
      id: "imap",
      searchEmails: vi.fn(async () => ({
        items: [
          { ...summary("1"), webUrlUnavailableReason: reason },
          { ...summary("2"), webUrlUnavailableReason: reason },
        ],
        hasMore: false,
      })),
    } as unknown as EmailProvider;
    const handler = registerBrowseHandler("search_emails", store([acct]), registry([acct], { [acct.email]: prov }));

    const data = structured(await handler({ account: acct.email }));

    expect(data.items).toEqual([
      { id: "1", subject: "1", webUrlUnavailableReason: reason, account: acct.email },
      { id: "2", subject: "2", webUrlUnavailableReason: reason, account: acct.email },
    ]);
  });

  it("includes the native link on a full email read", async () => {
    const acct = account("a@example.com");
    const prov = {
      id: "outlook",
      readEmail: vi.fn(async () => ({
        id: "message-1",
        subject: "Hello",
        bodyText: "Body",
        webUrl: "https://outlook.office.com/mail/message-1",
      })),
    } as unknown as EmailProvider;
    const handler = registerBrowseHandler("read_email", store([acct]), registry([acct], { [acct.email]: prov }));

    const data = structured(await handler({ account: acct.email, id: "message-1" }));

    expect(data).toMatchObject({
      id: "message-1",
      webUrl: "https://outlook.office.com/mail/message-1",
      body: "Body",
    });
  });

  it("includes the parent message link on an attachment result", async () => {
    const acct = account("a@example.com");
    const prov = {
      id: "outlook",
      readAttachment: vi.fn(async () => ({
        name: "report.pdf",
        contentType: "application/pdf",
        path: "/tmp/report.pdf",
        webUrl: "https://outlook.office.com/mail/message-1",
      })),
    } as unknown as EmailProvider;
    const handler = registerBrowseHandler("read_attachment", store([acct]), registry([acct], { [acct.email]: prov }));

    const data = structured(await handler({
      account: acct.email,
      messageId: "message-1",
      attachmentId: "attachment-1",
    }));

    expect(data).toEqual({
      name: "report.pdf",
      contentType: "application/pdf",
      path: "/tmp/report.pdf",
      webUrl: "https://outlook.office.com/mail/message-1",
    });
  });
});

describe("read_email stale ID errors", () => {
  it("surfaces the wrapped Gmail not-found message with the search_emails hint", async () => {
    const rec = account("user@example.com");
    const notFound =
      "message not found: stale-id-1; it may have been deleted or the ID is stale — call search_emails for a fresh ID";
    const readEmail = vi.fn(async () => {
      throw new Error(notFound);
    });
    const backend = { id: "gmail", readEmail } as unknown as EmailProvider;
    const handler = registerBrowseHandler(
      "read_email",
      store([rec]),
      registry([rec], { [rec.email]: backend }),
    );

    const result = (await handler({ account: rec.email, id: "stale-id-1" })) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toBe(notFound);
    expect(readEmail).toHaveBeenCalledWith(rec, "stale-id-1");
  });
});

describe("read_email MCP format contract", () => {
  it("defaults to Markdown, exposes explicit HTML and rejects text before provider reads", async () => {
    const rec = account("user@example.com");
    let body: { bodyHtml?: string; bodyText?: string } = { bodyHtml: "<p>Hello <strong>Alice</strong>.</p>" };
    const readEmail = vi.fn(async () => ({ id: "message", subject: "Subject", ...body }));
    const backend = { id: "imap", readEmail } as unknown as EmailProvider;
    const server = new McpServer({ name: "read-contract", version: "1" });
    registerBrowseTools(server, { store: store([rec]), registry: registry([rec], { [rec.email]: backend }), tools });
    const client = new Client({ name: "test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const args = { account: rec.email, id: "message" };
      const markdown = await client.callTool({ name: "read_email", arguments: args });
      expect(markdown.structuredContent).toMatchObject({ body: "Hello **Alice**.", bodyFormat: "markdown" });
      const html = await client.callTool({ name: "read_email", arguments: { ...args, format: "html" } });
      expect(html.structuredContent).toMatchObject({ body: body.bodyHtml, bodyFormat: "html" });
      const calls = readEmail.mock.calls.length;
      const invalid = await client.callTool({ name: "read_email", arguments: { ...args, format: "text" } });
      expect(invalid.isError).toBe(true);
      expect(readEmail).toHaveBeenCalledTimes(calls);
      body = { bodyText: "Literal *text* <not-html>" };
      expect((await client.callTool({ name: "read_email", arguments: args })).structuredContent).toMatchObject({ body: body.bodyText, bodyFormat: "markdown" });
      body = {};
      expect((await client.callTool({ name: "read_email", arguments: args })).structuredContent).toMatchObject({ body: "", bodyFormat: "markdown" });
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("read_email body cap", () => {
  function readHandlerFor(msg: { bodyHtml?: string; bodyText?: string }) {
    const rec = account("user@example.com");
    const readEmail = vi.fn(async () => ({ id: "message", subject: "Subject", ...msg }));
    const backend = { id: "imap", readEmail } as unknown as EmailProvider;
    const handler = registerBrowseHandler(
      "read_email",
      store([rec]),
      registry([rec], { [rec.email]: backend }),
    );
    return { handler, readEmail, account: rec.email };
  }

  it("truncates a body over the default 20,000-character cap and flags it", async () => {
    const { handler, account: email } = readHandlerFor({ bodyText: "a".repeat(20_001) });

    const data = structured(await handler({ account: email, id: "message" }));

    expect(data.body).toBe("a".repeat(20_000));
    expect(data.bodyTruncated).toBe(true);
    expect(data.bodyOriginalLength).toBe(20_001);
    expect(data.bodyFormat).toBe("markdown");
  });

  it("does not flag a body exactly at the cap", async () => {
    const { handler, account: email } = readHandlerFor({ bodyText: "b".repeat(20_000) });

    const data = structured(await handler({ account: email, id: "message" }));

    expect(data.body).toBe("b".repeat(20_000));
    expect(data.bodyTruncated).toBe(false);
    expect(data.bodyOriginalLength).toBe(20_000);
  });

  it("applies an explicit cap after the body format is selected", async () => {
    const html = "<p>" + "x".repeat(50) + "</p>";
    const { handler, account: email } = readHandlerFor({ bodyHtml: html });

    const markdown = structured(
      await handler({ account: email, id: "message", bodyCap: 50 }),
    );
    expect(markdown.body).toBe("x".repeat(50));
    expect(markdown.bodyTruncated).toBe(false);
    expect(markdown.bodyOriginalLength).toBe(50);

    const raw = structured(
      await handler({ account: email, id: "message", format: "html", bodyCap: 50 }),
    );
    expect(raw.body).toBe(html.slice(0, 50));
    expect(raw.bodyTruncated).toBe(true);
    expect(raw.bodyOriginalLength).toBe(html.length);
  });

  it("treats a zero cap as unlimited", async () => {
    const body = "c".repeat(25_000);
    const { handler, account: email } = readHandlerFor({ bodyText: body });

    const data = structured(await handler({ account: email, id: "message", bodyCap: 0 }));

    expect(data.body).toBe(body);
    expect(data.bodyTruncated).toBe(false);
    expect(data.bodyOriginalLength).toBe(25_000);
  });

  it("rejects a negative cap", async () => {
    const { handler, readEmail, account: email } = readHandlerFor({ bodyText: "body" });

    expect(() => handler({ account: email, id: "message", bodyCap: -1 })).toThrow();
    expect(readEmail).not.toHaveBeenCalled();
  });
});

describe("read_email body cap MCP contract", () => {
  it("exposes the cap and truncation fields in the validated output schema", async () => {
    const rec = account("user@example.com");
    const backend = {
      id: "imap",
      readEmail: vi.fn(async () => ({ id: "message", subject: "Subject", bodyText: "d".repeat(30) })),
    } as unknown as EmailProvider;
    const server = new McpServer({ name: "read-cap", version: "1" });
    registerBrowseTools(server, { store: store([rec]), registry: registry([rec], { [rec.email]: backend }), tools });
    const client = new Client({ name: "test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const result = await client.callTool({
        name: "read_email",
        arguments: { account: rec.email, id: "message", bodyCap: 10 },
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        id: "message",
        subject: "Subject",
        body: "d".repeat(10),
        bodyFormat: "markdown",
        bodyTruncated: true,
        bodyOriginalLength: 30,
      });
      const unlimited = await client.callTool({
        name: "read_email",
        arguments: { account: rec.email, id: "message", bodyCap: 0 },
      });
      expect(unlimited.structuredContent).toMatchObject({
        body: "d".repeat(30),
        bodyTruncated: false,
        bodyOriginalLength: 30,
      });
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("read_email batch", () => {
  it("carries the conversation identifier on single and batch reads", async () => {
    const rec = account("user@example.com");
    const backend = {
      id: "imap",
      readEmail: vi.fn(async (_account: unknown, id: string) => ({
        id,
        subject: `Subject ${id}`,
        bodyText: `body ${id}`,
        conversationId: `conversation-${id}`,
      })),
    } as unknown as EmailProvider;
    const handler = registerBrowseHandler(
      "read_email",
      store([rec]),
      registry([rec], { [rec.email]: backend }),
    );

    const single = structured(await handler({ account: rec.email, id: "m1" }));
    expect(single.conversationId).toBe("conversation-m1");

    const batch = structured(await handler({ account: rec.email, ids: ["m1", "m2"] }));
    const results = batch.results as Array<Record<string, unknown>>;
    expect(results.map((r) => r.conversationId)).toEqual([
      "conversation-m1",
      "conversation-m2",
    ]);
  });

  it("returns count and results in input order with the single-read item shape", async () => {
    const rec = account("user@example.com");
    const backend = {
      id: "imap",
      readEmail: vi.fn(async (_account: unknown, id: string) => ({
        id,
        subject: `Subject ${id}`,
        bodyText: `body ${id}`,
      })),
    } as unknown as EmailProvider;
    const handler = registerBrowseHandler(
      "read_email",
      store([rec]),
      registry([rec], { [rec.email]: backend }),
    );

    const data = structured(await handler({ account: rec.email, ids: ["m2", "m1", "m3"] }));

    expect(data.count).toBe(3);
    expect(data.id).toBeUndefined();
    expect(data.body).toBeUndefined();
    const results = data.results as Array<Record<string, unknown>>;
    expect(results.map((r) => r.id)).toEqual(["m2", "m1", "m3"]);
    expect(results[0]).toMatchObject({
      id: "m2",
      subject: "Subject m2",
      body: "body m2",
      bodyFormat: "markdown",
      bodyTruncated: false,
      bodyOriginalLength: 7,
    });
  });

  it("isolates a failed message as { id, error } while the rest succeed", async () => {
    const rec = account("user@example.com");
    const readEmail = vi.fn(async (_account: unknown, id: string) => {
      if (id === "gone") throw new Error(`message not found: ${id}`);
      return { id, subject: `Subject ${id}`, bodyText: `body ${id}` };
    });
    const backend = { id: "imap", readEmail } as unknown as EmailProvider;
    const handler = registerBrowseHandler(
      "read_email",
      store([rec]),
      registry([rec], { [rec.email]: backend }),
    );

    const result = await handler({ account: rec.email, ids: ["m1", "gone", "m2"] });

    if (result && typeof result === "object" && "isError" in result) {
      expect(result.isError).toBeFalsy();
    }
    const data = structured(result);
    expect(data.count).toBe(3);
    const results = data.results as Array<Record<string, unknown>>;
    expect(results[0]).toMatchObject({ id: "m1", body: "body m1" });
    expect(results[1]).toEqual({ id: "gone", error: "message not found: gone" });
    expect(results[2]).toMatchObject({ id: "m2", body: "body m2" });
  });

  it("rejects both id and ids, neither, an empty list, and lists over 25 before provider reads", async () => {
    const rec = account("user@example.com");
    const readEmail = vi.fn(async () => ({ id: "m", subject: "s" }));
    const backend = { id: "imap", readEmail } as unknown as EmailProvider;
    const handler = registerBrowseHandler(
      "read_email",
      store([rec]),
      registry([rec], { [rec.email]: backend }),
    );

    const both = { account: rec.email, id: "m1", ids: ["m2"] };
    expect(() => handler(both)).toThrow(/exactly one of `id` or `ids`/);
    expect(() => handler({ account: rec.email })).toThrow(/exactly one of `id` or `ids`/);
    expect(() => handler({ account: rec.email, ids: [] })).toThrow();
    expect(() =>
      handler({ account: rec.email, ids: Array.from({ length: 26 }, (_, i) => `m${i}`) }),
    ).toThrow();
    expect(() => handler({ account: rec.email, ids: [""] })).toThrow();
    expect(readEmail).not.toHaveBeenCalled();
  });

  it("accepts exactly 25 ids", async () => {
    const rec = account("user@example.com");
    const ids = Array.from({ length: 25 }, (_, i) => `m${i}`);
    const backend = {
      id: "imap",
      readEmail: vi.fn(async (_account: unknown, id: string) => ({ id, subject: id })),
    } as unknown as EmailProvider;
    const handler = registerBrowseHandler(
      "read_email",
      store([rec]),
      registry([rec], { [rec.email]: backend }),
    );

    const data = structured(await handler({ account: rec.email, ids }));

    expect(data.count).toBe(25);
    const results = data.results as Array<Record<string, unknown>>;
    expect(results.map((r) => r.id)).toEqual(ids);
  });

  it("applies the same cap, format, and truncation behavior as single reads", async () => {
    const rec = account("user@example.com");
    const bodies: Record<string, { bodyHtml?: string; bodyText?: string }> = {
      over: { bodyText: "a".repeat(20_001) },
      at: { bodyText: "b".repeat(20_000) },
      html: { bodyHtml: "<p>" + "x".repeat(50) + "</p>" },
    };
    const backend = {
      id: "imap",
      readEmail: vi.fn(async (_account: unknown, id: string) => ({
        id,
        subject: id,
        ...bodies[id],
      })),
    } as unknown as EmailProvider;
    const handler = registerBrowseHandler(
      "read_email",
      store([rec]),
      registry([rec], { [rec.email]: backend }),
    );
    const args = { account: rec.email, ids: ["over", "at", "html"] };

    const batch = structured(await handler(args));
    const items = batch.results as Array<Record<string, unknown>>;
    for (const [i, id] of ["over", "at", "html"].entries()) {
      const single = structured(await handler({ account: rec.email, id }));
      expect(items[i]).toEqual(single);
    }

    const htmlBatch = structured(await handler({ ...args, format: "html", bodyCap: 50 }));
    const htmlItems = htmlBatch.results as Array<Record<string, unknown>>;
    expect(htmlItems[2]).toMatchObject({
      body: ("<p>" + "x".repeat(50) + "</p>").slice(0, 50),
      bodyFormat: "html",
      bodyTruncated: true,
      bodyOriginalLength: 57,
    });

    const unlimited = structured(await handler({ ...args, bodyCap: 0 }));
    const fullItems = unlimited.results as Array<Record<string, unknown>>;
    expect(fullItems[0]).toMatchObject({
      body: "a".repeat(20_001),
      bodyTruncated: false,
      bodyOriginalLength: 20_001,
    });
  });
});

describe("read_email batch MCP contract", () => {
  it("validates single and batch responses through the merged output schema", async () => {
    const rec = account("user@example.com");
    const backend = {
      id: "imap",
      readEmail: vi.fn(async (_account: unknown, id: string) => {
        if (id === "gone") throw new Error(`message not found: ${id}`);
        return {
          id,
          subject: `Subject ${id}`,
          bodyText: "e".repeat(30),
          conversationId: `conversation-${id}`,
        };
      }),
    } as unknown as EmailProvider;
    const server = new McpServer({ name: "read-batch", version: "1" });
    registerBrowseTools(server, { store: store([rec]), registry: registry([rec], { [rec.email]: backend }), tools });
    const client = new Client({ name: "test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const listed = await client.listTools();
      const schema = listed.tools.find((t) => t.name === "read_email")?.outputSchema;
      expect(schema?.type).toBe("object");

      const single = await client.callTool({
        name: "read_email",
        arguments: { account: rec.email, id: "m1", bodyCap: 10 },
      });
      expect(single.isError).toBeFalsy();
      expect(single.structuredContent).toMatchObject({
        id: "m1",
        body: "e".repeat(10),
        bodyTruncated: true,
        bodyOriginalLength: 30,
        conversationId: "conversation-m1",
      });

      const batch = await client.callTool({
        name: "read_email",
        arguments: { account: rec.email, ids: ["m1", "gone", "m2"], bodyCap: 10 },
      });
      expect(batch.isError).toBeFalsy();
      expect(batch.structuredContent).toMatchObject({
        count: 3,
        results: [
          {
            id: "m1",
            body: "e".repeat(10),
            bodyTruncated: true,
            bodyOriginalLength: 30,
            conversationId: "conversation-m1",
          },
          { id: "gone", error: "message not found: gone" },
          { id: "m2", body: "e".repeat(10), bodyTruncated: true, bodyOriginalLength: 30 },
        ],
      });

      const both = await client.callTool({
        name: "read_email",
        arguments: { account: rec.email, id: "m1", ids: ["m2"] },
      });
      expect(both.isError).toBe(true);
      const neither = await client.callTool({
        name: "read_email",
        arguments: { account: rec.email },
      });
      expect(neither.isError).toBe(true);
      const tooMany = await client.callTool({
        name: "read_email",
        arguments: { account: rec.email, ids: Array.from({ length: 26 }, (_, i) => `m${i}`) },
      });
      expect(tooMany.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("search_emails MCP contract", () => {
  it("accepts limits above the provider cap and returns the effective limit through SDK validation", async () => {
    const rec = account("user@example.com");
    const searchEmails = vi.fn(async () => ({ items: [summary("m1")], hasMore: true, limit: 100 }));
    const backend = { id: "gmail", searchEmails } as unknown as EmailProvider;
    const server = new McpServer({ name: "search-contract", version: "1" });
    registerBrowseTools(server, { store: store([rec]), registry: registry([rec], { [rec.email]: backend }), tools });
    const client = new Client({ name: "test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const result = await client.callTool({
        name: "search_emails",
        arguments: { account: rec.email, limit: 200 },
      });
      expect(result.isError).toBeFalsy();
      expect(searchEmails).toHaveBeenCalledWith(rec, { limit: 200 });
      expect(result.structuredContent).toMatchObject({ count: 1, skip: 0, hasMore: true, limit: 100 });
    } finally {
      await client.close();
      await server.close();
    }
  });
});
