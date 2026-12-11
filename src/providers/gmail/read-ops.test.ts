import { readFile, rm } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AccountRecord } from "../../store/account-store.js";
import type { GmailClientFactory } from "./client.js";
import {
  listEmails,
  listFolders,
  readAttachment,
  readEmail,
  searchEmails,
  setGmailReadRetryOptions,
} from "./read-ops.js";

const downloadedPaths: string[] = [];
afterEach(async () => {
  await Promise.all(downloadedPaths.splice(0).map((path) =>
    rm(dirname(path), { recursive: true, force: true }),
  ));
});

const account: AccountRecord = {
  email: "user@example.com",
  provider: "gmail",
  tokens: {},
  addedAt: "2026-01-01T00:00:00.000Z",
};

function clientsFor(gmail: unknown): GmailClientFactory {
  return {
    get: () => ({ gmail }),
  } as unknown as GmailClientFactory;
}

describe("Gmail search", () => {
  it("preserves query-only searches", async () => {
    const list = vi.fn().mockResolvedValue({ data: {} });

    await searchEmails(
      clientsFor({ users: { messages: { list } } }),
      account,
      { query: "has:attachment" },
    );

    expect(list).toHaveBeenCalledWith({
      userId: "me",
      q: "has:attachment",
      maxResults: 25,
    });
  });

  it("builds ANDed structured filters with CC-or-BCC matching", async () => {
    const list = vi.fn().mockResolvedValue({ data: {} });

    await searchEmails(
      clientsFor({ users: { messages: { list } } }),
      account,
      {
        query: "is:unread",
        from: "sender@example.com",
        to: "recipient@example.com",
        cc: "copy@example.com",
      },
    );

    expect(list).toHaveBeenCalledWith({
      userId: "me",
      q: 'is:unread from:"sender@example.com" to:"recipient@example.com" (cc:"copy@example.com" OR bcc:"copy@example.com")',
      maxResults: 25,
    });
  });

  it("escapes structured values and forwards the requested limit", async () => {
    const list = vi.fn().mockResolvedValue({ data: {} });

    await searchEmails(
      clientsFor({ users: { messages: { list } } }),
      account,
      { from: 'a"b\\c@example.com', limit: 7 },
    );

    expect(list).toHaveBeenCalledWith({
      userId: "me",
      q: 'from:"a\\"b\\\\c@example.com"',
      maxResults: 7,
    });
  });

  it("hydrates search results with message metadata", async () => {
    const list = vi.fn().mockResolvedValue({
      data: { messages: [{ id: "message-1", threadId: "thread-1" }] },
    });
    const get = vi.fn().mockResolvedValue({
      data: {
        threadId: "thread-1",
        labelIds: ["INBOX"],
        internalDate: "1735689600000",
        payload: {
          mimeType: "text/plain",
          headers: [
            { name: "From", value: "Sender <sender@example.com>" },
            { name: "To", value: "recipient@example.com" },
            { name: "Subject", value: "Subject" },
          ],
        },
      },
    });

    const result = await searchEmails(
      clientsFor({ users: { messages: { list, get } } }),
      account,
      { to: "recipient@example.com" },
    );

    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith({
      userId: "me",
      id: "message-1",
      format: "metadata",
      metadataHeaders: ["From", "To", "Subject"],
      fields: "threadId,labelIds,internalDate,payload(headers,mimeType)",
    });
    expect(get).toHaveBeenCalledWith(
      expect.objectContaining({ fields: expect.stringContaining("threadId") }),
    );
    expect(result).toEqual({
      items: [
        expect.objectContaining({
          id: "message-1",
          subject: "Subject",
          from: { name: "Sender", address: "sender@example.com" },
          to: [{ address: "recipient@example.com" }],
          isRead: true,
          hasAttachments: false,
          conversationId: "thread-1",
          webUrl: "https://mail.google.com/mail/u/?authuser=user%40example.com#all/message-1",
        }),
      ],
      hasMore: false,
      limit: 25,
    });
  });

  it("reports hasAttachments=true when summary payload contains attachment parts and hints on FMfcgz web tokens", async () => {
    const list = vi.fn().mockResolvedValue({ data: { messages: [{ id: "message-att" }] } });
    const get = vi.fn(async ({ id, format }: { id: string; format: string }) => {
      if (id.startsWith("FMfcgz")) throw new Error("Invalid id value");
      const headers = [{ name: "Subject", value: "With PDF" }];
      if (format === "metadata") {
        return {
          data: {
            labelIds: ["INBOX"],
            internalDate: "1735689600000",
            payload: { mimeType: "multipart/mixed", headers },
          },
        };
      }
      return {
        data: {
          labelIds: ["INBOX"],
          internalDate: "1735689600000",
          payload: {
            mimeType: "multipart/mixed",
            headers,
            parts: [
              { mimeType: "text/plain", body: {} },
              { filename: "quote.pdf", mimeType: "application/pdf", body: { attachmentId: "att-1", size: 123 } },
            ],
          },
        },
      };
    });
    const clients = clientsFor({ users: { messages: { list, get } } });
    const result = await searchEmails(clients, account, { query: "quote" });
    expect(result.items[0]?.hasAttachments).toBe(true);
    expect(get).toHaveBeenCalledTimes(2);
    expect(get.mock.calls[0]?.[0]).toMatchObject({ id: "message-att", format: "metadata" });
    expect(get.mock.calls[1]?.[0]).toEqual({
      userId: "me",
      id: "message-att",
      format: "full",
      fields: expect.stringContaining("payload(headers,mimeType,parts"),
    });
    await expect(readEmail(clients, account, "FMfcgzQhWxWVzrsZjLtDDQZwpjTnNDnC")).rejects.toThrow("Gmail web URL token");
  });

  it("supports no-criteria search with folder, unreadOnly, and skip", async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        data: { messages: [{ id: "m1" }, { id: "m2" }], nextPageToken: "next-1" },
      });
    const get = vi.fn().mockResolvedValue({
      data: {
        labelIds: ["INBOX", "UNREAD"],
        payload: { headers: [{ name: "Subject", value: "Unread" }] },
      },
    });

    const result = await searchEmails(
      clientsFor({ users: { messages: { list, get } } }),
      account,
      { folder: "inbox", unreadOnly: true, skip: 1, limit: 1 },
    );

    expect(list).toHaveBeenCalledWith({
      userId: "me",
      labelIds: ["INBOX"],
      q: "is:unread",
      maxResults: 1,
    });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.id).toBe("m2");
    expect(result.hasMore).toBe(true);
  });

  it("confirms only attachment-capable probe items when more than half the page needs confirming", async () => {
    const list = vi.fn().mockResolvedValue({
      data: { messages: [{ id: "mixed-1" }, { id: "mixed-2" }, { id: "plain-1" }] },
    });
    const get = vi.fn(async ({ id, format }: { id: string; format: string }) => {
      const mixed = id.startsWith("mixed");
      const headers = [{ name: "Subject", value: id }];
      if (format === "metadata") {
        return { data: { labelIds: ["INBOX"], payload: { mimeType: mixed ? "multipart/mixed" : "text/plain", headers } } };
      }
      return {
        data: {
          labelIds: ["INBOX"],
          internalDate: "1735689600000",
          payload: {
            mimeType: mixed ? "multipart/mixed" : "text/plain",
            headers,
            parts: mixed
              ? [
                  { mimeType: "text/plain", body: {} },
                  { filename: "doc.pdf", mimeType: "application/pdf", body: { attachmentId: `att-${id}` } },
                ]
              : undefined,
          },
        },
      };
    });

    const result = await searchEmails(
      clientsFor({ users: { messages: { list, get } } }),
      account,
      { query: "anything", limit: 3 },
    );

    const fullCalls = get.mock.calls.filter(([args]) => args.format === "full");
    expect(fullCalls.map(([args]) => args.id).sort()).toEqual(["mixed-1", "mixed-2"]);
    // plain-1 cannot carry attachments: its phase-one metadata summary is kept.
    expect(get.mock.calls.filter(([args]) => args.format === "metadata")).toHaveLength(3);
    for (const [args] of fullCalls) {
      expect(args).toEqual({
        userId: "me",
        id: expect.any(String),
        format: "full",
        fields: expect.stringContaining("payload(headers,mimeType,parts"),
      });
    }
    expect(result.items.map((item) => item.id)).toEqual(["mixed-1", "mixed-2", "plain-1"]);
    expect(result.items.map((item) => item.hasAttachments)).toEqual([true, true, false]);
    expect(result.limit).toBe(3);
  });

  it("skips the metadata phase for the rest of a large page when the leading probe is mostly attachment-capable", async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `mixed-${i}`);
    const list = vi.fn().mockResolvedValue({ data: { messages: ids.map((id) => ({ id })) } });
    const get = vi.fn(async ({ id, format }: { id: string; format: string }) => {
      const headers = [{ name: "Subject", value: id }];
      if (format === "metadata") {
        return { data: { labelIds: ["INBOX"], payload: { mimeType: "multipart/mixed", headers } } };
      }
      return {
        data: {
          labelIds: ["INBOX"],
          payload: {
            mimeType: "multipart/mixed",
            headers,
            parts: [
              { mimeType: "text/plain", body: {} },
              { filename: "doc.pdf", mimeType: "application/pdf", body: { attachmentId: `att-${id}` } },
            ],
          },
        },
      };
    });

    const result = await searchEmails(
      clientsFor({ users: { messages: { list, get } } }),
      account,
      { query: "anything", limit: 30 },
    );

    const metadataCalls = get.mock.calls.filter(([args]) => args.format === "metadata");
    const fullCalls = get.mock.calls.filter(([args]) => args.format === "full");
    expect(metadataCalls).toHaveLength(10);
    expect(fullCalls).toHaveLength(30);
    expect(result.items).toHaveLength(30);
    expect(result.items.every((item) => item.hasAttachments)).toBe(true);
  });

  it("confirms exactly the attachment-capable MIME types and keeps flags exact", async () => {
    const entries = [
      { id: "mixed-empty", mimeType: "multipart/mixed", parts: [{ mimeType: "text/plain", body: {} }] },
      { id: "related-img", mimeType: "multipart/related", parts: [
        { mimeType: "text/html", body: {} },
        { filename: "logo.png", mimeType: "image/png", body: { attachmentId: "att-img" } },
      ] },
      { id: "pdf-top", mimeType: "application/pdf", parts: undefined, body: { attachmentId: "att-pdf", size: 9 } },
      { id: "alt-img", mimeType: "multipart/alternative", parts: [
        { mimeType: "text/plain", body: {} },
        { filename: "pic.png", mimeType: "image/png", body: { attachmentId: "att-edge" } },
      ] },
      { id: "text-1", mimeType: "text/plain", parts: undefined },
      { id: "text-2", mimeType: "text/plain", parts: undefined },
      { id: "text-3", mimeType: "text/html", parts: undefined },
      { id: "text-4", mimeType: "text/plain", parts: undefined },
    ];
    const list = vi.fn().mockResolvedValue({ data: { messages: entries.map(({ id }) => ({ id })) } });
    const get = vi.fn(async ({ id, format }: { id: string; format: string }) => {
      const entry = entries.find((e) => e.id === id)!;
      const headers = [{ name: "Subject", value: id }];
      if (format === "metadata") {
        return { data: { labelIds: ["INBOX"], payload: { mimeType: entry.mimeType, headers } } };
      }
      return {
        data: {
          labelIds: ["INBOX"],
          payload: {
            mimeType: entry.mimeType,
            headers,
            parts: entry.parts,
            body: "body" in entry ? entry.body : undefined,
          },
        },
      };
    });

    const result = await searchEmails(
      clientsFor({ users: { messages: { list, get } } }),
      account,
      { query: "anything", limit: 8 },
    );

    const fullIds = get.mock.calls
      .filter(([args]) => args.format === "full")
      .map(([args]) => args.id)
      .sort();
    expect(fullIds).toEqual(["mixed-empty", "pdf-top", "related-img"]);
    expect(get.mock.calls.filter(([args]) => args.format === "metadata")).toHaveLength(8);
    const flags = Object.fromEntries(result.items.map((item) => [item.id, item.hasAttachments]));
    expect(flags).toEqual({
      "mixed-empty": false,
      "related-img": true,
      "pdf-top": true,
      // Accepted edge: nonstandard multipart/alternative with an image part is missed.
      "alt-img": false,
      "text-1": false,
      "text-2": false,
      "text-3": false,
      "text-4": false,
    });
  });
});

describe("Gmail read-path quota backoff", () => {
  afterEach(() => {
    setGmailReadRetryOptions({ sleep: undefined, random: undefined });
  });

  function quotaError(reason = "rateLimitExceeded") {
    return {
      code: 403,
      status: 403,
      response: {
        status: 403,
        data: {
          error: {
            code: 403,
            message: "User rate limit exceeded.",
            errors: [{ reason, message: "User rate limit exceeded." }],
          },
        },
      },
    };
  }

  function recordingRetryOptions() {
    const delays: number[] = [];
    setGmailReadRetryOptions({
      sleep: async (ms) => {
        delays.push(ms);
      },
      random: () => 0,
    });
    return delays;
  }

  it("retries a 403 quota error with exponential backoff and then succeeds", async () => {
    const delays = recordingRetryOptions();
    const get = vi
      .fn()
      .mockRejectedValueOnce(quotaError())
      .mockResolvedValueOnce({
        data: { payload: { headers: [{ name: "Subject", value: "Recovered" }] } },
      });

    const full = await readEmail(
      clientsFor({ users: { messages: { get } } }),
      account,
      "message-1",
    );

    expect(get).toHaveBeenCalledTimes(2);
    expect(delays).toEqual([1000]);
    expect(full.subject).toBe("Recovered");
  });

  it("retries quota errors on search listing with the same backoff", async () => {
    const delays = recordingRetryOptions();
    const list = vi
      .fn()
      .mockRejectedValueOnce(quotaError("quotaExceeded"))
      .mockResolvedValueOnce({ data: {} });

    const result = await searchEmails(
      clientsFor({ users: { messages: { list } } }),
      account,
      { query: "anything" },
    );

    expect(list).toHaveBeenCalledTimes(2);
    expect(delays).toEqual([1000]);
    expect(result.items).toEqual([]);
  });

  it("gives up after three retries (four attempts total) and rethrows the quota error", async () => {
    const delays = recordingRetryOptions();
    const error = quotaError("userRateLimitExceeded");
    const get = vi.fn().mockRejectedValue(error);

    await expect(
      readEmail(clientsFor({ users: { messages: { get } } }), account, "message-1"),
    ).rejects.toBe(error);

    expect(get).toHaveBeenCalledTimes(4);
    expect(delays).toEqual([1000, 2000, 4000]);
  });

  it("retries a 403 whose only quota signal is the error message", async () => {
    const delays = recordingRetryOptions();
    const error = {
      code: 403,
      response: {
        status: 403,
        data: {
          error: { code: 403, message: "Rate limit exceeded, please retry later." },
        },
      },
    };
    const list = vi
      .fn()
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce({ data: {} });

    await searchEmails(
      clientsFor({ users: { messages: { list } } }),
      account,
      {},
    );

    expect(list).toHaveBeenCalledTimes(2);
    expect(delays).toEqual([1000]);
  });

  it("does not retry a non-quota 403", async () => {
    const delays = recordingRetryOptions();
    const error = {
      code: 403,
      response: {
        status: 403,
        data: {
          error: {
            code: 403,
            message: "The caller does not have permission",
            errors: [{ reason: "forbidden" }],
          },
        },
      },
    };
    const get = vi.fn().mockRejectedValue(error);

    await expect(
      readEmail(clientsFor({ users: { messages: { get } } }), account, "message-1"),
    ).rejects.toBe(error);

    expect(get).toHaveBeenCalledTimes(1);
    expect(delays).toEqual([]);
  });

  it("wraps a 404 message read with an actionable search_emails hint", async () => {
    const get = vi.fn().mockRejectedValue({ code: 404 });

    await expect(
      readEmail(clientsFor({ users: { messages: { get } } }), account, "stale-id-1"),
    ).rejects.toThrow(
      "message not found: stale-id-1; it may have been deleted or the ID is stale — call search_emails for a fresh ID",
    );
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("keeps the Gmail web-URL-token hint ahead of the not-found wrapper", async () => {
    const get = vi.fn().mockRejectedValue({ code: 404 });

    await expect(
      readEmail(
        clientsFor({ users: { messages: { get } } }),
        account,
        "FMfcgzQhWxWVzrsZjLtDDQZwpjTnNDnC",
      ),
    ).rejects.toThrow("Gmail web URL token");
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe("Gmail conversation identifier", () => {
  it("maps the message thread ID on full reads", async () => {
    const get = vi.fn(async () => ({
      data: {
        threadId: "thread-42",
        labelIds: ["INBOX"],
        payload: { headers: [{ name: "Subject", value: "Hello" }] },
      },
    }));

    const full = await readEmail(
      clientsFor({ users: { messages: { get } } }),
      account,
      "message-42",
    );

    expect(full.conversationId).toBe("thread-42");
  });

  it("maps the thread ID when a draft is read by its stable draft ID", async () => {
    const draftsGet = vi.fn(async () => ({
      data: {
        id: "r-2002",
        message: {
          id: "draft-message",
          threadId: "thread-draft",
          labelIds: ["DRAFT"],
          payload: { headers: [{ name: "Subject", value: "Draft" }] },
        },
      },
    }));

    const full = await readEmail(
      clientsFor({ users: { drafts: { get: draftsGet } } }),
      account,
      "r-2002",
    );

    expect(full.conversationId).toBe("thread-draft");
  });
});

describe("Gmail native web links", () => {
  const encodedAccount: AccountRecord = { ...account, email: "user+tag@example.com" };

  it("adds account-aware links to listed and full messages", async () => {
    const list = vi.fn().mockResolvedValue({ data: { messages: [{ id: "message-1" }] } });
    const get = vi.fn().mockResolvedValue({
      data: {
        labelIds: ["INBOX"],
        payload: { headers: [{ name: "Subject", value: "Subject" }] },
      },
    });
    const clients = clientsFor({ users: { messages: { list, get } } });

    const listed = await listEmails(clients, encodedAccount, { limit: 1 });
    expect(listed.items[0]?.webUrl).toBe(
      "https://mail.google.com/mail/u/?authuser=user%2Btag%40example.com#all/message-1",
    );

    const full = await readEmail(clients, encodedAccount, "message-2");
    expect(full.webUrl).toBe(
      "https://mail.google.com/mail/u/?authuser=user%2Btag%40example.com#all/message-2",
    );
  });

  it("adds the parent message link to attachment results", async () => {
    const get = vi.fn().mockResolvedValue({
      data: {
        payload: {
          parts: [{
            filename: "report.txt",
            mimeType: "text/plain",
            body: { attachmentId: "attachment-1" },
          }],
        },
      },
    });
    const attachmentGet = vi.fn().mockResolvedValue({
      data: { data: Buffer.from("contents").toString("base64url") },
    });

    const result = await readAttachment(
      clientsFor({ users: { messages: { get, attachments: { get: attachmentGet } } } }),
      encodedAccount,
      "message-1",
      "attachment-1",
    );
    downloadedPaths.push(result.path);

    expect(result.webUrl).toBe(
      "https://mail.google.com/mail/u/?authuser=user%2Btag%40example.com#all/message-1",
    );
  });
});

describe("Gmail attachment download isolation", () => {
  it.each(["../../victim.pdf", "..\\victim.pdf"])("isolates %s and preserves downloaded content", async (name) => {
    const clients = clientsFor({ users: { messages: {
      get: async () => ({ data: { payload: { parts: [{
        filename: name, mimeType: "application/pdf", body: { attachmentId: "att" },
      }] } } }),
      attachments: { get: async () => ({ data: { data: Buffer.from("pdf bytes").toString("base64url") } }) },
    } } });
    const first = await readAttachment(clients, account, "message", "att");
    downloadedPaths.push(first.path);
    const second = await readAttachment(clients, account, "message", "att");
    downloadedPaths.push(second.path);
    expect(first.name).toBe(name);
    expect(first.contentType).toBe("application/pdf");
    expect(basename(first.path)).toBe("attachment.pdf");
    expect(dirname(first.path)).not.toBe(dirname(second.path));
    expect(await readFile(first.path, "utf8")).toBe("pdf bytes");
    expect(await readFile(second.path, "utf8")).toBe("pdf bytes");
  });

  it("downloads explicitly empty attachment data as a zero-byte file", async () => {
    const clients = clientsFor({ users: { messages: {
      get: async () => ({ data: {} }),
      attachments: { get: async () => ({ data: { data: "" } }) },
    } } });
    const result = await readAttachment(clients, account, "message", "empty");
    downloadedPaths.push(result.path);
    expect(await readFile(result.path)).toEqual(Buffer.alloc(0));
  });

  it.each([null, undefined])("rejects missing attachment data (%s)", async (data) => {
    const clients = clientsFor({ users: { messages: {
      get: async () => ({ data: {} }),
      attachments: { get: async () => ({ data: { data } }) },
    } } });
    await expect(readAttachment(clients, account, "message", "missing")).rejects.toThrow("attachment data is missing");
  });
});

describe("Gmail stale attachment ID recovery", () => {

  it("resolves a stale ID to the sole current PDF attachment", async () => {
    const clients = clientsFor({ users: { messages: {
      get: async () => ({ data: { payload: { parts: [{
        filename: "invoice.pdf", mimeType: "application/pdf", body: { attachmentId: "current-pdf-id" },
      }] } } }),
      attachments: {
        get: async ({ id }: { id: string }) => {
          if (id !== "current-pdf-id") throw new Error("Invalid attachment token");
          return { data: { data: Buffer.from("pdf-data").toString("base64url") } };
        },
      },
    } } });

    const result = await readAttachment(clients, account, "message-1", "stale-pdf-id");
    downloadedPaths.push(result.path);
    expect(result.name).toBe("invoice.pdf");
    expect(result.contentType).toBe("application/pdf");
    expect(await readFile(result.path, "utf8")).toBe("pdf-data");
    expect(result.webUrl).toBe("https://mail.google.com/mail/u/?authuser=user%40example.com#all/message-1");
  });

  it("handles multiple attachments: readable old token, expired token choices, nested text/plain, and unrelated errors", async () => {
    const payload = {
      mimeType: "multipart/mixed",
      parts: [
        { filename: "dup.pdf", mimeType: "application/pdf", body: { attachmentId: "cur-1" } },
        { filename: "dup.pdf", mimeType: "application/pdf", body: { attachmentId: "cur-2" } },
        {
          mimeType: "multipart/alternative",
          parts: [{ filename: "notes.txt", mimeType: "text/plain", body: { attachmentId: "cur-txt" } }],
        },
      ],
    };

    const readableClients = clientsFor({ users: { messages: {
      get: async () => ({ data: { payload } }),
      attachments: {
        get: async ({ id }: { id: string }) => {
          if (id === "still-valid-old-id") return { data: { data: Buffer.from("old-ok").toString("base64url") } };
          if (id === "cur-txt") return { data: { data: Buffer.from("note-text").toString("base64url") } };
          throw new Error("Invalid attachment token");
        },
      },
    } } });

    const oldOk = await readAttachment(readableClients, account, "message-2", "still-valid-old-id");
    downloadedPaths.push(oldOk.path);
    expect(oldOk.name).toBe("attachment");
    expect(oldOk.contentType).toBeUndefined();
    expect(await readFile(oldOk.path, "utf8")).toBe("old-ok");

    const exactTxt = await readAttachment(readableClients, account, "message-2", "cur-txt");
    downloadedPaths.push(exactTxt.path);
    expect(exactTxt.name).toBe("notes.txt");
    expect(exactTxt.contentType).toBe("text/plain");
    expect(await readFile(exactTxt.path, "utf8")).toBe("note-text");

    const expiredClients = clientsFor({ users: { messages: {
      get: async () => ({ data: { payload } }),
      attachments: {
        get: async () => {
          throw { response: { data: { error: { message: "Invalid attachment token" } } } };
        },
      },
    } } });

    await expect(readAttachment(expiredClients, account, "message-2", "expired-id")).rejects.toThrow(
      `Attachment ID is stale. Retry read_attachment with one of these current attachments: ${JSON.stringify([
        { name: "dup.pdf", id: "cur-1" },
        { name: "dup.pdf", id: "cur-2" },
        { name: "notes.txt", id: "cur-txt" },
      ])}`,
    );

    const quotaClients = clientsFor({ users: { messages: {
      get: async () => ({ data: { payload } }),
      attachments: {
        get: async () => {
          throw new Error("Quota exceeded");
        },
      },
    } } });
    await expect(readAttachment(quotaClients, account, "message-2", "expired-id")).rejects.toThrow("Quota exceeded");
  });
});

describe("Gmail pagination", () => {
  it("keeps a remaining page discoverable and ends at the final page", async () => {
    const list = vi.fn(async ({ pageToken }: { pageToken?: string }) => ({
      data: pageToken
        ? { messages: [{ id: "second" }] }
        : { messages: [{ id: "first" }], nextPageToken: "next" },
    }));
    const get = vi.fn(async ({ id }: { id: string }) => ({
      data: { payload: { headers: [{ name: "Subject", value: id }] } },
    }));
    const clients = clientsFor({ users: { messages: { list, get } } });

    const first = await listEmails(clients, account, { limit: 1 });
    expect(first.items.map((item) => item.id)).toEqual(["first"]);
    expect(first.hasMore).toBe(true);

    const second = await listEmails(clients, account, { limit: 1, skip: 1 });
    expect(second.items.map((item) => item.id)).toEqual(["second"]);
    expect(second.hasMore).toBe(false);
  });

  it("does not advertise another page when an exact full page has no token", async () => {
    const clients = clientsFor({ users: { messages: {
      list: async () => ({ data: { messages: [{ id: "only" }] } }),
      get: async () => ({ data: { payload: { headers: [] } } }),
    } } });
    const result = await listEmails(clients, account, { limit: 1 });
    expect(result.items.map((item) => item.id)).toEqual(["only"]);
    expect(result.hasMore).toBe(false);
  });
});

describe("Gmail stable draft IDs", () => {
  const link = "https://mail.google.com/mail/u/?authuser=user%40example.com";

  it("lists the drafts folder by draft ID and hydrates from the current message ID", async () => {
    const draftsList = vi.fn(async ({ pageToken }: { pageToken?: string }) => ({
      data: pageToken
        ? { drafts: [{ id: "r-1001", message: { id: "draft-message" } }] }
        : { drafts: [], nextPageToken: "next" },
    }));
    const messagesList = vi.fn();
    const get = vi.fn(async () => ({
      data: {
        labelIds: ["DRAFT"],
        internalDate: "1735689600000",
        payload: { headers: [{ name: "Subject", value: "Draft subject" }] },
      },
    }));

    const result = await searchEmails(
      clientsFor({ users: { messages: { list: messagesList, get }, drafts: { list: draftsList } } }),
      account,
      { folder: "drafts", limit: 5 },
    );

    expect(messagesList).not.toHaveBeenCalled();
    expect(draftsList).toHaveBeenCalledWith({ userId: "me", maxResults: 5 });
    expect(get).toHaveBeenCalledWith({
      userId: "me",
      id: "draft-message",
      format: "full",
      fields: expect.stringContaining("payload(headers"),
    });
    expect(result.items).toEqual([
      expect.objectContaining({
        id: "r-1001",
        subject: "Draft subject",
        webUrl: `${link}#all/draft-message`,
      }),
    ]);
    expect(result.hasMore).toBe(false);
  });

  it("upgrades DRAFT-labelled message hits to draft IDs and leaves other searches untouched", async () => {
    const list = vi.fn().mockResolvedValue({ data: { messages: [{ id: "draft-message" }, { id: "plain-message" }] } });
    const get = vi.fn(async ({ id }: { id: string }) => ({
      data: {
        labelIds: id === "draft-message" ? ["DRAFT"] : ["INBOX"],
        payload: { headers: [{ name: "Subject", value: id }] },
      },
    }));
    const draftsList = vi.fn().mockResolvedValue({
      data: { drafts: [{ id: "r-1001", message: { id: "draft-message" } }] },
    });

    const result = await searchEmails(
      clientsFor({ users: { messages: { list, get }, drafts: { list: draftsList } } }),
      account,
      { query: "anything" },
    );

    expect(draftsList).toHaveBeenCalledTimes(1);
    expect(result.items.map((item) => item.id)).toEqual(["r-1001", "plain-message"]);
    expect(result.items[0]?.webUrl).toBe(`${link}#all/draft-message`);

    const unusedDraftsList = vi.fn();
    await searchEmails(
      clientsFor({
        users: {
          messages: { list, get: async () => ({ data: { labelIds: ["INBOX"], payload: { headers: [] } } }) },
          drafts: { list: unusedDraftsList },
        },
      }),
      account,
      {},
    );
    expect(unusedDraftsList).not.toHaveBeenCalled();
  });

  it("reads draft IDs through drafts.get and upgrades DRAFT-labelled message reads", async () => {
    const draftsGet = vi.fn(async () => ({
      data: {
        id: "r-1001",
        message: {
          id: "draft-message",
          labelIds: ["DRAFT"],
          internalDate: "1735689600000",
          payload: {
            mimeType: "text/plain",
            headers: [{ name: "Subject", value: "Draft subject" }],
            body: { data: Buffer.from("draft body").toString("base64url") },
          },
        },
      },
    }));

    const full = await readEmail(clientsFor({ users: { drafts: { get: draftsGet } } }), account, "r-1001");

    expect(draftsGet).toHaveBeenCalledWith({ userId: "me", id: "r-1001", format: "full" });
    expect(full.id).toBe("r-1001");
    expect(full.subject).toBe("Draft subject");
    expect(full.bodyText).toBe("draft body");
    expect(full.webUrl).toBe(`${link}#all/draft-message`);

    const messageGet = vi.fn(async () => ({
      data: { labelIds: ["DRAFT"], payload: { headers: [{ name: "Subject", value: "Draft subject" }] } },
    }));
    const draftsList = vi.fn(async () => ({
      data: { drafts: [{ id: "r-1001", message: { id: "draft-message" } }] },
    }));

    const upgraded = await readEmail(
      clientsFor({ users: { messages: { get: messageGet }, drafts: { list: draftsList } } }),
      account,
      "draft-message",
    );

    expect(upgraded.id).toBe("r-1001");
    expect(upgraded.webUrl).toBe(`${link}#all/draft-message`);

    await expect(
      readEmail(
        clientsFor({ users: { drafts: { get: async () => { throw { code: 404 }; } } } }),
        account,
        "r-9999",
      ),
    ).rejects.toThrow("draft not found: r-9999");
  });

  it("downloads attachments for draft IDs using the current message ID", async () => {
    const draftsGet = vi.fn(async () => ({
      data: {
        id: "r-1001",
        message: {
          id: "draft-message",
          payload: {
            parts: [{ filename: "draft.txt", mimeType: "text/plain", body: { attachmentId: "att-1" } }],
          },
        },
      },
    }));
    const attachmentGet = vi.fn(async ({ messageId }: { messageId: string }) => {
      expect(messageId).toBe("draft-message");
      return { data: { data: Buffer.from("draft bytes").toString("base64url") } };
    });

    const result = await readAttachment(
      clientsFor({ users: { drafts: { get: draftsGet }, messages: { attachments: { get: attachmentGet } } } }),
      account,
      "r-1001",
      "att-1",
    );
    downloadedPaths.push(result.path);

    expect(draftsGet).toHaveBeenCalledWith({ userId: "me", id: "r-1001", format: "full" });
    expect(result.name).toBe("draft.txt");
    expect(await readFile(result.path, "utf8")).toBe("draft bytes");
    expect(result.webUrl).toBe(`${link}#all/draft-message`);
  });
});

describe("Gmail folder label resolution, Trash/Spam listing, and folder counts", () => {
  afterEach(() => {
    setGmailReadRetryOptions({ sleep: undefined, random: undefined });
  });

  it.each([
    ["deleteditems", "TRASH"],
    ["TRASH", "TRASH"],
    ["trash", "TRASH"],
    ["junkemail", "SPAM"],
    ["SPAM", "SPAM"],
  ])("passes includeSpamTrash: true when searching %s (%s) without calling labels.list", async (folder, expectedLabel) => {
    const list = vi.fn().mockResolvedValue({ data: {} });
    const labelsList = vi.fn();

    await searchEmails(
      clientsFor({ users: { messages: { list }, labels: { list: labelsList } } }),
      account,
      { folder },
    );

    expect(labelsList).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledWith({
      userId: "me",
      labelIds: [expectedLabel],
      includeSpamTrash: true,
      maxResults: 25,
    });
  });

  it("resolves custom label displayName (exact and accent/case-insensitive) via labels.list with quota retry and omits includeSpamTrash", async () => {
    setGmailReadRetryOptions({ sleep: async () => {}, random: () => 0 });
    const quota403 = {
      code: 403,
      response: { status: 403, data: { error: { code: 403, message: "Rate limit exceeded" } } },
    };
    const labelsList = vi
      .fn()
      .mockRejectedValueOnce(quota403)
      .mockResolvedValue({
        data: {
          labels: [{ id: "Label_2", name: "Gaia Comptabilité", type: "user" }],
        },
      });
    const list = vi.fn().mockResolvedValue({ data: {} });
    const clients = clientsFor({ users: { messages: { list }, labels: { list: labelsList } } });

    await searchEmails(clients, account, { folder: "Gaia Comptabilité" });
    await searchEmails(clients, account, { folder: "gaia comptabilite" });

    expect(labelsList).toHaveBeenCalledTimes(3);
    for (const call of list.mock.calls) {
      expect(call[0]).toEqual({
        userId: "me",
        labelIds: ["Label_2"],
        maxResults: 25,
      });
    }
  });

  it("throws when searching an unknown folder displayName", async () => {
    const labelsList = vi.fn().mockResolvedValue({
      data: { labels: [{ id: "Label_2", name: "Gaia Comptabilité", type: "user" }] },
    });
    const list = vi.fn();

    await expect(
      searchEmails(
        clientsFor({ users: { messages: { list }, labels: { list: labelsList } } }),
        account,
        { folder: "Missing Label" },
      ),
    ).rejects.toThrow("Gmail label not found: Missing Label");
    expect(list).not.toHaveBeenCalled();
  });

  it("returns empty results for folder: outbox without listing all mail", async () => {
    const list = vi.fn();
    const res = await searchEmails(
      clientsFor({ users: { messages: { list } } }),
      account,
      { folder: "outbox" },
    );
    expect(res).toEqual({ items: [], hasMore: false, limit: 25 });
    expect(list).not.toHaveBeenCalled();
  });

  it("hydrates label counts via labels.get, skips labels that already carry counts, retries quota errors, and falls back on 404", async () => {
    setGmailReadRetryOptions({ sleep: async () => {}, random: () => 0 });
    const quota403 = {
      code: 403,
      response: { status: 403, data: { error: { code: 403, message: "Rate limit exceeded" } } },
    };
    const labelsList = vi.fn().mockResolvedValue({
      data: {
        labels: [
          { id: "INBOX", name: "INBOX", messagesTotal: 10, messagesUnread: 2 },
          { id: "Label_2", name: "Gaia Comptabilité" },
          { id: "Label_gone", name: "Deleted Race" },
        ],
      },
    });
    const labelsGet = vi.fn(async ({ id }: { id: string }) => {
      if (id === "Label_2") {
        if (labelsGet.mock.calls.filter(([a]) => a.id === "Label_2").length === 1) {
          throw quota403;
        }
        return { data: { id: "Label_2", name: "Gaia Comptabilité", messagesTotal: 5, messagesUnread: 1 } };
      }
      throw { code: 404 };
    });

    const folders = await listFolders(
      clientsFor({ users: { labels: { list: labelsList, get: labelsGet } } }),
      account,
      {},
    );

    expect(labelsGet).not.toHaveBeenCalledWith({ userId: "me", id: "INBOX" });
    expect(folders).toEqual([
      {
        id: "INBOX",
        displayName: "INBOX",
        parentFolderId: undefined,
        childFolderCount: 0,
        totalItemCount: 10,
        unreadItemCount: 2,
      },
      {
        id: "Label_2",
        displayName: "Gaia Comptabilité",
        parentFolderId: undefined,
        childFolderCount: 0,
        totalItemCount: 5,
        unreadItemCount: 1,
      },
      {
        id: "Label_gone",
        displayName: "Deleted Race",
        parentFolderId: undefined,
        childFolderCount: 0,
        totalItemCount: 0,
        unreadItemCount: 0,
      },
    ]);
  });
});
