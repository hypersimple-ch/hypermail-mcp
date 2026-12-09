import type { Client } from "@microsoft/microsoft-graph-client";
import { describe, expect, it } from "vitest";

import { buildDraftFromReference, editDraft, markRead, THREAD_MARKER, updateDraft } from "./write-ops.js";
import { removeAttachmentsFromDraft } from "./write-ops.js";
import type { GraphMessage } from "./helpers.js";
import type { AccountRecord } from "../../store/account-store.js";

interface PatchCall {
  endpoint: string;
  payload: unknown;
  headers?: Record<string, string>;
}

class FakeGraphRequest {
  private readonly requestHeaders: Record<string, string> = {};

  constructor(
    private readonly endpoint: string,
    private readonly draftBody: { content?: string; contentType?: string },
    private readonly patches: PatchCall[],
    private readonly draftRecipients: Pick<
      GraphMessage,
      "toRecipients" | "ccRecipients" | "bccRecipients"
    >,
  ) {}

  select(_fields: string): this {
    return this;
  }

  header(name: string, value: string): this {
    this.requestHeaders[name] = value;
    return this;
  }

  async post(_payload: unknown): Promise<{ id: string }> {
    return { id: "draft-1" };
  }

  async get(): Promise<Pick<GraphMessage, "body" | "toRecipients" | "ccRecipients" | "bccRecipients">> {
    return { body: this.draftBody as GraphMessage["body"], ...this.draftRecipients };
  }

  async patch(payload: unknown): Promise<{ id: string }> {
    const call: PatchCall = { endpoint: this.endpoint, payload };
    if (Object.keys(this.requestHeaders).length > 0) {
      call.headers = { ...this.requestHeaders };
    }
    this.patches.push(call);
    return { id: "draft-1" };
  }
}

function fakeClient(
  draftBody: { content?: string; contentType?: string },
  draftRecipients: Pick<
    GraphMessage,
    "toRecipients" | "ccRecipients" | "bccRecipients"
  > = {},
): {
  client: Client;
  patches: PatchCall[];
} {
  const patches: PatchCall[] = [];
  const client = {
    api(endpoint: string) {
      return new FakeGraphRequest(endpoint, draftBody, patches, draftRecipients);
    },
  } as unknown as Client;
  return { client, patches };
}

describe("updateDraft", () => {
  it("requests the updated Graph representation when patching drafts", async () => {
    const { client, patches } = fakeClient({});

    const res = await updateDraft(
      client,
      {
        email: "user@example.com",
        provider: "outlook",
        tokens: {},
        addedAt: "2026-01-01T00:00:00.000Z",
      },
      "draft-1",
      {
        subject: "Updated subject",
        body: "<p>Updated body</p>",
        isHtml: true,
      },
    );

    expect(res).toEqual({
      id: "draft-1",
      webUrlUnavailableReason: "Microsoft Graph did not return an Outlook web link for this message.",
    });
    expect(patches).toHaveLength(1);
    expect(patches[0]).toEqual({
      endpoint: "/me/messages/draft-1",
      headers: { Prefer: 'return=representation, IdType="ImmutableId"' },
      payload: {
        subject: "Updated subject",
        body: {
          contentType: "HTML",
          content: "<p>Updated body</p>",
        },
      },
    });
  });
});

describe("buildDraftFromReference", () => {
  it("patches plain-text reply drafts as HTML and escapes the quoted text", async () => {
    const { client, patches } = fakeClient({
      contentType: "Text",
      content: "On Monday, Caroline wrote:\r\n<unsafe> & \"quoted\"",
    });

    const id = await buildDraftFromReference(
      client,
      "/me/messages/source/createReply",
      {},
      { body: "<p>Hello <strong>Caroline</strong></p>", attachments: [] },
    );

    expect(id).toBe("draft-1");
    expect(patches).toHaveLength(1);
    expect(patches[0]).toEqual({
      endpoint: "/me/messages/draft-1",
      payload: {
        body: {
          contentType: "HTML",
          content:
            "<p>Hello <strong>Caroline</strong></p>" +
            '<div style="line-height:12px"><br></div>' +
            THREAD_MARKER +
            "On Monday, Caroline wrote:<br>&lt;unsafe&gt; &amp; &quot;quoted&quot;",
        },
      },
    });
  });

  it("inserts HTML replies inside existing HTML body drafts without escaping them", async () => {
    const { client, patches } = fakeClient({
      contentType: "HTML",
      content: '<html><body class="mail"><p>Existing <em>thread</em></p></body></html>',
    });

    await buildDraftFromReference(
      client,
      "/me/messages/source/createReply",
      {},
      { body: "<p>New reply</p>", attachments: [] },
    );

    expect(patches).toHaveLength(1);
    expect(patches[0]?.payload).toEqual({
      body: {
        contentType: "HTML",
        content:
          '<html><body class="mail"><p>New reply</p>' +
          '<div style="line-height:12px"><br></div>' +
          THREAD_MARKER +
          "<p>Existing <em>thread</em></p></body></html>",
      },
    });
  });

  it("normalizes plain-text history wrapped in an HTML body", async () => {
    const { client, patches } = fakeClient({
      contentType: "HTML",
      content:
        "<html><head></head><body>________________________________________\r\n" +
        "From: Caroline Masa\r\n" +
        "Sent: Friday, 26 June 2026 12:58:19\r\n" +
        "To: Physio 7 School\r\n" +
        "Subject: Déplacement date Dry Needling 12-13.9.26\r\n" +
        "Bonjour\r\n\r\n" +
        "Je suis inscrite à un cours.</body></html>",
    });

    await buildDraftFromReference(
      client,
      "/me/messages/source/createReply",
      {},
      { body: "<p>New reply</p>", attachments: [] },
    );

    expect(patches).toHaveLength(1);
    expect(patches[0]?.payload).toEqual({
      body: {
        contentType: "HTML",
        content:
          "<html><head></head><body><p>New reply</p>" +
          '<div style="line-height:12px"><br></div>' +
          THREAD_MARKER +
          '<blockquote style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex">' +
          "________________________________________<br>" +
          "From: Caroline Masa<br>" +
          "Sent: Friday, 26 June 2026 12:58:19<br>" +
          "To: Physio 7 School<br>" +
          "Subject: Déplacement date Dry Needling 12-13.9.26<br>" +
          "Bonjour<br><br>" +
          "Je suis inscrite à un cours.</blockquote></body></html>",
      },
    });
  });

  it("normalizes bare plain-ish HTML draft bodies", async () => {
    const { client, patches } = fakeClient({
      contentType: "HTML",
      content:
        "________________________________________\n" +
        "From: Caroline <caro.casse@hotmail.com>\n" +
        "Bonjour",
    });

    await buildDraftFromReference(
      client,
      "/me/messages/source/createReply",
      {},
      { body: "<p>New reply</p>", attachments: [] },
    );

    expect(patches).toHaveLength(1);
    expect(patches[0]?.payload).toEqual({
      body: {
        contentType: "HTML",
        content:
          "<p>New reply</p>" +
          '<div style="line-height:12px"><br></div>' +
          THREAD_MARKER +
          '<blockquote style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex">' +
          "________________________________________<br>" +
          "From: Caroline &lt;caro.casse@hotmail.com&gt;<br>" +
          "Bonjour</blockquote>",
      },
    });
  });
});

describe("Outlook bulk attachment deletion", () => {
  it("validates all IDs first and returns the surviving draft reference", async () => {
    const attachments = new Set(["first", "second", "retained"]);
    const events: string[] = [];
    const client = { api: (endpoint: string) => {
      const id = endpoint.split("/attachments/")[1];
      const request = {
        header: () => request, select: () => request,
        get: async () => {
          if (!id) return { id: "draft", webLink: "https://outlook.office.com/mail/draft" };
          events.push(`get:${id}`); if (!attachments.has(id)) throw new Error(`missing ${id}`); return { id };
        },
        delete: async () => { events.push(`delete:${id}`); attachments.delete(id!); },
      };
      return request;
    } } as unknown as Client;
    const account = { email: "user@example.com", provider: "outlook" as const, tokens: {}, addedAt: "2026-01-01" };
    await expect(removeAttachmentsFromDraft(client, account, "draft", ["first", "missing"])).rejects.toThrow("missing missing");
    expect([...attachments]).toEqual(["first", "second", "retained"]);
    events.length = 0;
    expect(await removeAttachmentsFromDraft(client, account, "draft", ["first", "second", "first"])).toEqual({ id: "draft", webUrl: "https://outlook.office.com/mail/draft" });
    expect([...attachments]).toEqual(["retained"]);
    expect(events).toEqual(["get:first", "get:second", "delete:first", "delete:second"]);
  });
});

describe("Outlook reply recipient parity", () => {
  const thread = { contentType: "HTML" as const, content: "<body><p>thread</p></body>" };

  it("replaces the computed sender when a single reply supplies explicit recipients", async () => {
    const { client, patches } = fakeClient(thread, {
      toRecipients: [{ emailAddress: { name: "Sender", address: "sender@example.com" } }],
    });

    await buildDraftFromReference(
      client,
      "/me/messages/source/createReply",
      {},
      { body: "<p>Reply</p>", attachments: [] },
      {
        to: [{ address: "explicit@example.com" }],
        cc: [{ address: "copied@example.com" }],
        replyAll: false,
        selfEmail: "me@example.com",
      },
    );

    expect(patches).toHaveLength(1);
    expect(patches[0]?.payload).toEqual({
      body: { contentType: "HTML", content: expect.stringContaining("<p>Reply</p>") },
      toRecipients: [{ emailAddress: { address: "explicit@example.com" } }],
      ccRecipients: [{ emailAddress: { address: "copied@example.com" } }],
    });
  });

  it("unions explicit recipients with the reply-all draft, deduping and dropping self", async () => {
    const { client, patches } = fakeClient(thread, {
      toRecipients: [
        { emailAddress: { name: "Sender", address: "sender@example.com" } },
        { emailAddress: { name: "Other", address: "other@example.com" } },
        { emailAddress: { name: "Me", address: "me@example.com" } },
      ],
      ccRecipients: [{ emailAddress: { name: "Watcher", address: "watcher@example.com" } }],
    });

    await buildDraftFromReference(
      client,
      "/me/messages/source/createReplyAll",
      {},
      { body: "<p>Reply</p>", attachments: [] },
      {
        to: [{ address: "extra@example.com" }, { address: "OTHER@example.com" }],
        cc: [{ address: "copied@example.com" }],
        replyAll: true,
        selfEmail: "me@example.com",
      },
    );

    expect(patches[0]?.payload).toEqual({
      body: { contentType: "HTML", content: expect.stringContaining("<p>Reply</p>") },
      toRecipients: [
        { emailAddress: { address: "extra@example.com" } },
        { emailAddress: { address: "OTHER@example.com" } },
        { emailAddress: { name: "Sender", address: "sender@example.com" } },
      ],
      ccRecipients: [
        { emailAddress: { address: "copied@example.com" } },
        { emailAddress: { name: "Watcher", address: "watcher@example.com" } },
      ],
    });
  });

  it("leaves recipient fields out of the patch when the caller supplies none", async () => {
    const { client, patches } = fakeClient(thread, {
      toRecipients: [{ emailAddress: { address: "sender@example.com" } }],
    });

    await buildDraftFromReference(
      client,
      "/me/messages/source/createReply",
      {},
      { body: "<p>Reply</p>", attachments: [] },
      { to: [], replyAll: false, selfEmail: "me@example.com" },
    );

    expect(Object.keys(patches[0]?.payload as Record<string, unknown>)).toEqual(["body"]);
  });
});

describe("Outlook editDraft", () => {
  const account = { email: "user@example.com", provider: "outlook" as const, tokens: {}, addedAt: "2026-01-01" };

  interface EditFake {
    client: Client;
    events: string[];
    patches: PatchCall[];
  }

  /**
   * Minimal Graph double: attachment endpoints, draft PATCH, and a readback
   * GET whose body is served from `storedBodies` (queued responses let a test
   * model Graph dropping the first body PATCH).
   */
  function editFake(opts: {
    storedBodies?: Array<string | Error>;
    readbackError?: Error;
  } = {}): EditFake {
    const events: string[] = [];
    const patches: PatchCall[] = [];
    const attachments = new Set(["old-1", "old-2"]);
    let readbackCount = 0;

    const client = {
      api(endpoint: string) {
        const request = {
          selectedFields: "",
          header: () => request,
          select(fields: string) { request.selectedFields = fields; return request; },
          async get() {
            const attachmentId = endpoint.split("/attachments/")[1];
            if (attachmentId) {
              events.push(`get-attachment:${attachmentId}`);
              if (!attachments.has(attachmentId)) throw new Error(`missing ${attachmentId}`);
              return { id: attachmentId };
            }
            if (endpoint.startsWith("/me/messages/")) {
              // The Draft Editor readback selects the full message (incl.
              // `body`); reference/link resolution selects id/webLink only.
              const select = request.selectedFields ?? "";
              if (select.includes("body")) {
                events.push(`read:${endpoint}`);
                if (opts.readbackError) throw opts.readbackError;
                const queued = opts.storedBodies?.[readbackCount];
                readbackCount++;
                if (queued instanceof Error) throw queued;
                return { id: "draft-1", body: { contentType: "html", content: queued ?? "" }, hasAttachments: false };
              }
              return { id: "draft-1", webLink: "https://outlook.office.com/mail/draft" };
            }
            return { id: "draft-1", webLink: "https://outlook.office.com/mail/draft" };
          },
          async patch(payload: unknown) {
            events.push(`patch:${endpoint}`);
            patches.push({ endpoint, payload });
            return { id: "draft-1" };
          },
          async post(payload: unknown) {
            if (endpoint.endsWith("/attachments")) {
              events.push(`add:${String((payload as { name?: string }).name)}`);
              return { id: "new-1", name: (payload as { name?: string }).name, contentType: (payload as { contentType?: string }).contentType };
            }
            return { id: "draft-1" };
          },
          async delete() {
            const attachmentId = endpoint.split("/attachments/")[1];
            events.push(`delete-attachment:${attachmentId}`);
            attachments.delete(attachmentId!);
          },
        };
        return request;
      },
    } as unknown as Client;

    return { client, events, patches };
  }

  it("removes attachments, patches fields and body, then adds attachments in one edit", async () => {
    const { client, events, patches } = editFake({ storedBodies: ["<p>New body</p>"] });

    const ref = await editDraft(client, account, "draft-1", {
      removeAttachments: ["old-1"],
      subject: "Edited subject",
      to: [{ address: "to@example.com" }],
      body: "<p>New body</p>",
      isHtml: true,
      addAttachments: [{ name: "new.pdf", contentBytes: "bmV3", contentType: "application/pdf" }],
    });

    expect(ref.id).toBe("draft-1");
    expect(events).toEqual([
      "get-attachment:old-1",
      "delete-attachment:old-1",
      "patch:/me/messages/draft-1",
      "add:new.pdf",
      "read:/me/messages/draft-1",
    ]);
    expect(patches).toHaveLength(1);
    expect(patches[0]?.payload).toEqual({
      subject: "Edited subject",
      toRecipients: [{ emailAddress: { address: "to@example.com" } }],
      body: { contentType: "HTML", content: "<p>New body</p>" },
    });
  });

  it("re-applies the body once when Graph silently drops the first body patch", async () => {
    const { client, events, patches } = editFake({
      storedBodies: ["<p>Stale body</p>", "<p>Stale body</p>"],
    });

    const ref = await editDraft(client, account, "draft-1", {
      body: "<p>New body</p>",
      isHtml: true,
      addAttachments: [{ name: "new.pdf", contentBytes: "bmV3" }],
    });

    expect(ref.id).toBe("draft-1");
    expect(patches.map((call) => call.payload)).toEqual([
      { body: { contentType: "HTML", content: "<p>New body</p>" } },
      { body: { contentType: "HTML", content: "<p>New body</p>" } },
    ]);
    expect(events.filter((event) => event.startsWith("patch:"))).toHaveLength(2);
    expect(events.filter((event) => event.startsWith("read:"))).toHaveLength(1);
  });

  it("does not re-apply when the readback body matches, and never reads back without a body edit", async () => {
    const matching = editFake({ storedBodies: ["<p>New body</p>"] });
    await editDraft(matching.client, account, "draft-1", { body: "<p>New body</p>", isHtml: true });
    expect(matching.patches).toHaveLength(1);
    expect(matching.events.filter((event) => event.startsWith("read:"))).toHaveLength(1);

    const metadataOnly = editFake();
    await editDraft(metadataOnly.client, account, "draft-1", {
      subject: "Only metadata",
      removeAttachments: ["old-2"],
      addAttachments: [{ name: "new.pdf", contentBytes: "bmV3" }],
    });
    expect(metadataOnly.events.some((event) => event.startsWith("read:"))).toBe(false);
    expect(metadataOnly.patches).toHaveLength(1);
    expect(metadataOnly.patches[0]?.payload).toEqual({ subject: "Only metadata" });
  });

  it("returns the mutation reference when the readback itself fails", async () => {
    const { client, patches } = editFake({ readbackError: new Error("graph unavailable") });

    const ref = await editDraft(client, account, "draft-1", { body: "<p>New body</p>", isHtml: true });

    expect(ref.id).toBe("draft-1");
    expect(patches).toHaveLength(1);
  });
});

describe("markRead", () => {
  const account: AccountRecord = {
    email: "user@example.com",
    provider: "outlook",
    tokens: {},
    addedAt: "2026-01-01T00:00:00.000Z",
  };

  it("returns the resulting item reference with its native web link", async () => {
    const patches: Array<{ endpoint: string; payload: unknown; prefer?: string }> = [];
    const client = {
      api(endpoint: string) {
        return {
          header(name: string, value: string) {
            patches.push({ endpoint, payload: undefined, prefer: `${name}: ${value}` });
            return this;
          },
          async patch(payload: unknown) {
            patches[patches.length - 1]!.payload = payload;
            return { id: "message-1", webLink: "https://outlook.example/message-1" };
          },
        };
      },
    } as unknown as Client;

    await expect(markRead(client, account, "message-1", true)).resolves.toEqual({
      id: "message-1",
      webUrl: "https://outlook.example/message-1",
    });
    expect(patches).toEqual([
      {
        endpoint: "/me/messages/message-1",
        payload: { isRead: true },
        prefer: 'Prefer: return=representation, IdType="ImmutableId"',
      },
    ]);
  });
});
