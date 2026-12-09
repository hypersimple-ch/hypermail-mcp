import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { registerComposeTools } from "./compose.js";
import { editDraftSchema, sendEmailSchema } from "./compose-schemas.js";
import type { ResolvedTools } from "../config.js";
import type { EmailProvider } from "../providers/types.js";
import type { Registry } from "../providers/registry.js";
import type { AccountRecord, AccountStore } from "../store/account-store.js";
import { createLogger, type Logger } from "../logger.js";

type Handler = (args: Record<string, unknown>) => Promise<unknown>;

const tools: ResolvedTools = {
  enabledTools: new Set(["send_email", "draft_email", "edit_draft", "send_draft"]),
  disabledTools: null,
};

const account: AccountRecord = {
  email: "user@example.com",
  provider: "outlook",
  tokens: {},
  addedAt: "2026-01-01T00:00:00.000Z",
};

function registerHandler(
  provider: EmailProvider,
  toolName = "edit_draft",
  logger?: Logger,
  accountFixture: AccountRecord = account,
): Handler {
  const handlers = new Map<string, Handler>();
  const server = {
    registerTool: vi.fn((name: string, _config: unknown, cb: Handler) => {
      handlers.set(name, cb);
    }),
  };
  const registry = {
    resolveByEmail: vi.fn(() => ({ provider, account: accountFixture })),
  } as unknown as Registry;

  registerComposeTools(server as never, {
    store: {} as AccountStore,
    registry,
    tools,
    logger,
  });

  const handler = handlers.get(toolName);
  if (!handler) throw new Error(`${toolName} was not registered`);
  return handler;
}

function structured(result: unknown): Record<string, unknown> | undefined {
  return (result as { structuredContent?: Record<string, unknown> }).structuredContent;
}

function errorText(result: unknown): string | undefined {
  return (result as { content?: Array<{ text: string }> }).content?.[0]?.text;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Markdown and sanitized HTML composition", () => {
  it.each(["send_email", "draft_email"])("sanitizes basic HTML before %s mutates the provider", async (toolName) => {
    const provider = {
      id: "outlook",
      sendEmail: vi.fn(async () => ({ id: "sent-1" })),
      saveDraft: vi.fn(async () => ({ id: "draft-1" })),
      readEmail: vi.fn(),
    } as unknown as EmailProvider;
    const result = await registerHandler(provider, toolName)(sendEmailSchema.parse({
      account: account.email,
      to: [{ address: "recipient@example.com" }],
      subject: "Subject",
      body: '<u>Titre</u>\n\n<div style="color:red"><script>alert(1)</script>Bonjour</div>',
      include_signature: false,
      inReplyTo: false,
    }));
    expect(result).not.toMatchObject({ isError: true });
    const action = toolName === "send_email" ? vi.mocked(provider.sendEmail) : vi.mocked(provider.saveDraft);
    expect(action).toHaveBeenCalledTimes(1);
    const body = action.mock.calls[0]![1];
    expect(body.body).toContain("<u>Titre</u>");
    expect(body.body).toContain("<div>Bonjour</div>");
    expect(body.body).not.toContain("<script>");
    expect(body.body).not.toContain("style=");
  });

  it.each(["new_text", "body"])("sanitizes HTML in %s before removing attachments", async (field) => {
    let html = "<p>Avant Old answer après</p>";
    const provider = {
      id: "outlook",
      readEmail: vi.fn(async () => ({ id: "draft-1", bodyHtml: html })),
      updateDraft: vi.fn(async (_account, id, update) => {
        html = update.body ?? html;
        return { id };
      }),
      removeAttachmentsFromDraft: vi.fn(async (_account, id) => ({ id })),
      addAttachmentToDraft: vi.fn(),
    } as unknown as EmailProvider;
    const result = await registerHandler(provider)(editDraftSchema.parse({
      account: account.email,
      id: "draft-1",
      old_text: "Old answer",
      [field]: "Bonjour <u>vous</u><script>x()</script>",
      remove_attachments: ["att-1"],
    }));
    expect(result).not.toMatchObject({ isError: true });
    expect(vi.mocked(provider.removeAttachmentsFromDraft)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(provider.updateDraft)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(provider.updateDraft).mock.calls[0]![2].body).toBe("<p>Avant Bonjour <u>vous</u> après</p>");
  });

  it("rejects absent selections without saving", async () => {
    const provider = {
      id: "outlook",
      readEmail: vi.fn(async () => ({ id: "draft-1", bodyHtml: "<p>Old answer</p>" })),
      updateDraft: vi.fn(),
    } as unknown as EmailProvider;
    const result = await registerHandler(provider)({
      account: account.email, id: "draft-1", old_text: "Missing", new_text: "New answer",
    });
    expect(result).toMatchObject({ isError: true });
    expect(errorText(result)).toContain("old_text");
    expect(provider.updateDraft).not.toHaveBeenCalled();
  });

  it("allows an empty replacement while preserving history", async () => {
    let html = "<p>Old answer</p><blockquote>Older thread</blockquote>";
    const provider = {
      id: "outlook",
      readEmail: vi.fn(async () => ({ id: "draft-1", bodyHtml: html })),
      updateDraft: vi.fn(async (_account, id, update) => {
        html = update.body ?? html;
        return { id };
      }),
    } as unknown as EmailProvider;
    const result = await registerHandler(provider)(editDraftSchema.parse({
      account: account.email, id: "draft-1", old_text: "Old answer", new_text: "",
    }));
    expect(structured(result)).toMatchObject({
      edited: true,
      diff:
        "Index: draft.md\n" +
        "===================================================================\n" +
        "--- draft.md\n" +
        "+++ draft.md\n" +
        "@@ -1,3 +1,1 @@\n" +
        "-Old answer\n" +
        "-\n" +
        " > Older thread\n" +
        "\\ No newline at end of file\n",
    });
    expect(html).toBe("<blockquote>Older thread</blockquote>");
  });
});

describe("draft_email", () => {
  it("returns authoritative Markdown and final identity when readback succeeds", async () => {
    const provider = {
      id: "outlook",
      saveDraft: vi.fn(async () => ({ id: "draft-1", webUrl: "https://mutation.example/draft-1" })),
      readEmail: vi.fn(async () => ({
        id: "draft-1-final",
        subject: "Subject",
        bodyHtml: "<p>Draft body</p>",
        webUrl: "https://mail.example/draft-1-final",
      })),
    } as unknown as EmailProvider;
    const handler = registerHandler(provider, "draft_email");

    const result = await handler({
      account: account.email,
      to: [{ address: "recipient@example.com" }],
      subject: "Subject",
      body: "Draft body",
      include_signature: false,
      inReplyTo: false,
    });

    expect(provider.saveDraft).toHaveBeenCalledWith(
      account,
      expect.objectContaining({
        subject: "Subject",
        body: expect.stringContaining("Draft body"),
        isHtml: true,
        inReplyTo: false,
      }),
    );
    expect(provider.readEmail).toHaveBeenCalledWith(account, "draft-1");
    expect(structured(result)).toMatchObject({
      draft: true,
      id: "draft-1-final",
      webUrl: "https://mail.example/draft-1-final",
      draftMarkdown: "Draft body",
    });
  });

  it("normalizes legacy inReplyTo \"false\" to an empty string when forwarding", async () => {
    const provider = {
      id: "outlook",
      saveDraft: vi.fn(async () => ({ id: "draft-1" })),
      readEmail: vi.fn(async () => ({
        id: "draft-1",
        bodyHtml: "<p>Draft body</p>",
      })),
    } as unknown as EmailProvider;
    const handler = registerHandler(provider, "draft_email");
    const args = sendEmailSchema.parse({
      account: account.email,
      to: [{ address: "recipient@example.com" }],
      subject: "Forwarded subject",
      body: "Forwarded body",
      include_signature: false,
      inReplyTo: "false",
      forwardMessageId: "message-to-forward",
    });

    const result = await handler(args);

    expect(result).not.toMatchObject({ isError: true });
    expect(provider.saveDraft).toHaveBeenCalledWith(
      account,
      expect.objectContaining({
        inReplyTo: "",
        forwardMessageId: "message-to-forward",
      }),
    );
  });

  it("drafts a forward without a subject and passes it through for provider derivation", async () => {
    const provider = {
      id: "outlook",
      saveDraft: vi.fn(async () => ({ id: "draft-1" })),
      readEmail: vi.fn(async () => ({
        id: "draft-1",
        bodyHtml: "<p>Forwarded body</p>",
      })),
    } as unknown as EmailProvider;
    const handler = registerHandler(provider, "draft_email");

    const result = await handler({
      account: account.email,
      to: [{ address: "recipient@example.com" }],
      body: "Forwarded body",
      include_signature: false,
      inReplyTo: false,
      forwardMessageId: "source-message",
    });

    expect(result).not.toMatchObject({ isError: true });
    expect(provider.saveDraft).toHaveBeenCalledWith(
      account,
      expect.objectContaining({
        subject: "",
        forwardMessageId: "source-message",
      }),
    );
    expect(structured(result)).toMatchObject({ draft: true, id: "draft-1" });
  });

  it("accepts message IDs and false for inReplyTo without emitting enum/const in JSON Schema, while rejecting true", () => {
    const schema = z.toJSONSchema(sendEmailSchema) as { properties?: { inReplyTo?: unknown } };
    const serialized = JSON.stringify(schema.properties?.inReplyTo);
    expect(serialized).not.toContain('"const"');
    expect(serialized).not.toContain('"enum"');
    expect(() =>
      sendEmailSchema.parse({
        account: account.email,
        to: [{ address: "recipient@example.com" }],
        subject: "Subject",
        body: "Body",
        include_signature: false,
        inReplyTo: true,
      }),
    ).toThrow();
  });

  it("publishes inReplyTo as a required plain string", () => {
    const schema = z.toJSONSchema(sendEmailSchema) as {
      properties?: { inReplyTo?: Record<string, unknown> };
      required?: string[];
    };
    expect(schema.properties?.inReplyTo).toMatchObject({ type: "string" });
    expect(schema.properties?.inReplyTo).not.toHaveProperty("enum");
    expect(schema.properties?.inReplyTo).not.toHaveProperty("const");
    expect(schema.properties?.inReplyTo).not.toHaveProperty("anyOf");
    expect(schema.required ?? []).toContain("inReplyTo");
  });

  it("treats an empty string as a new email and a non-empty ID as a reply", () => {
    const base = {
      account: account.email,
      to: [{ address: "recipient@example.com" }],
      subject: "Subject",
      body: "Body",
      include_signature: false,
    };
    expect(sendEmailSchema.parse({ ...base, inReplyTo: "" }).inReplyTo).toBe("");
    expect(sendEmailSchema.parse({ ...base, inReplyTo: "msg-123", replyAll: true })).toMatchObject({
      inReplyTo: "msg-123",
      replyAll: true,
    });
  });

  it("maps legacy false and \"false\" reply references to an empty string", () => {
    const base = {
      account: account.email,
      to: [{ address: "recipient@example.com" }],
      subject: "Subject",
      body: "Body",
      include_signature: false,
    };
    expect(sendEmailSchema.parse({ ...base, inReplyTo: false }).inReplyTo).toBe("");
    expect(sendEmailSchema.parse({ ...base, inReplyTo: "false" }).inReplyTo).toBe("");
  });

  it("rejects true and a missing reply reference with a clear error", () => {
    const base = {
      account: account.email,
      to: [{ address: "recipient@example.com" }],
      subject: "Subject",
      body: "Body",
      include_signature: false,
    };
    for (const invalid of [{ ...base, inReplyTo: true }, base]) {
      const result = sendEmailSchema.safeParse(invalid);
      expect(result.success).toBe(false);
      if (!result.success) {
        const issue = result.error.issues.find((i) => i.path[0] === "inReplyTo");
        expect(issue?.message).toMatch(/inReplyTo is required/);
      }
    }
  });

  it("allows omitting to on replies (especially replyAll) while still requiring to for new emails and forwards", () => {
    const replyAllParsed = sendEmailSchema.parse({
      account: account.email,
      subject: "Re: Subject",
      body: "Reply body",
      include_signature: false,
      inReplyTo: "msg-123",
      replyAll: true,
    });
    expect(replyAllParsed.to).toEqual([]);

    const replySingleParsed = sendEmailSchema.parse({
      account: account.email,
      to: [],
      subject: "Re: Subject",
      body: "Reply body",
      include_signature: false,
      inReplyTo: "msg-123",
    });
    expect(replySingleParsed.to).toEqual([]);

    for (const invalid of [
      { account: account.email, subject: "New", body: "Body", include_signature: false, inReplyTo: false },
      { account: account.email, to: [], subject: "New", body: "Body", include_signature: false, inReplyTo: "false" },
      { account: account.email, subject: "Empty", body: "Body", include_signature: false, inReplyTo: "" },
      { account: account.email, subject: "Fwd", body: "Body", include_signature: false, inReplyTo: false, forwardMessageId: "msg-123" },
    ]) {
      expect(() => sendEmailSchema.parse(invalid)).toThrow(/At least one recipient in `to` is required/);
    }
  });

  it("requires subject only for new emails, deriving it from the referenced message otherwise", () => {
    const schema = z.toJSONSchema(sendEmailSchema) as { required?: string[] };
    expect(schema.required ?? []).not.toContain("subject");

    for (const omitted of [
      { account: account.email, to: [{ address: "recipient@example.com" }], body: "Body", include_signature: false, inReplyTo: "msg-123" },
      { account: account.email, body: "Body", include_signature: false, inReplyTo: "msg-123", replyAll: true },
      { account: account.email, to: [{ address: "recipient@example.com" }], body: "Body", include_signature: false, inReplyTo: false, forwardMessageId: "msg-123" },
    ]) {
      expect(sendEmailSchema.parse(omitted).subject).toBeUndefined();
    }
    expect(
      sendEmailSchema.parse({
        account: account.email,
        to: [{ address: "recipient@example.com" }],
        subject: "",
        body: "Body",
        include_signature: false,
        inReplyTo: false,
        forwardMessageId: "msg-123",
      }).subject,
    ).toBe("");

    for (const missing of [
      { account: account.email, to: [{ address: "recipient@example.com" }], body: "Body", include_signature: false, inReplyTo: false },
      { account: account.email, to: [{ address: "recipient@example.com" }], subject: "   ", body: "Body", include_signature: false, inReplyTo: false },
    ]) {
      expect(() => sendEmailSchema.parse(missing)).toThrow(/subject is required unless replying/);
    }
  });

  it("returns the mutation link with a warning when draft readback fails", async () => {
    const provider = {
      id: "outlook",
      saveDraft: vi.fn(async () => ({
        id: "draft-1",
        webUrlUnavailableReason: "Provider does not expose a sent-item link.",
      })),
      readEmail: vi.fn(async () => {
        throw new Error("Id is malformed.");
      }),
    } as unknown as EmailProvider;
    const handler = registerHandler(provider, "draft_email");

    const result = await handler({
      account: account.email,
      to: [{ address: "recipient@example.com" }],
      subject: "Subject",
      body: "Draft body",
      include_signature: false,
      inReplyTo: false,
    });

    expect(result).not.toMatchObject({ isError: true });
    expect(provider.readEmail).toHaveBeenCalledWith(account, "draft-1");
    expect(structured(result)).toMatchObject({
      draft: true,
      id: "draft-1",
      warning: expect.stringContaining("Draft was created"),
      draftReadbackError: "Id is malformed.",
      webUrlUnavailableReason: "Provider does not expose a sent-item link.",
    });
  });

  it("emits sanitized debug logs for draft readback failures", async () => {
    const lines: string[] = [];
    const logger = createLogger({ enabled: true, write: (line) => lines.push(line) });
    const provider = {
      id: "outlook",
      saveDraft: vi.fn(async () => ({ id: "draft-1" })),
      readEmail: vi.fn(async () => {
        throw new Error("Id is malformed.");
      }),
    } as unknown as EmailProvider;
    const handler = registerHandler(provider, "draft_email", logger);

    const result = await handler({
      account: account.email,
      to: [{ address: "recipient@example.com" }],
      subject: "Secret subject should not be logged",
      body: "SECRET BODY SHOULD NOT BE LOGGED",
      include_signature: false,
      inReplyTo: false,
    });

    expect(structured(result)).toMatchObject({ draft: true, id: "draft-1" });
    const logText = lines.join("\n");
    expect(logText).not.toContain("SECRET BODY");
    expect(logText).not.toContain("Secret subject");
    const events = lines.map((line) =>
      (JSON.parse(line.replace(/^\[hypermail-mcp\] debug /, "")) as { event: string }).event,
    );
    expect(events).toEqual(expect.arrayContaining([
      "start",
      "composed",
      "attachmentsProcessed",
      "providerActionSuccess",
      "draftReadbackError",
    ]));
  });
});

describe("send_email and send_draft", () => {
  it("accepts a message ID reply reference through the published MCP tool contract", async () => {
    const provider = {
      id: "outlook",
      sendEmail: vi.fn(async () => ({ id: "sent-1" })),
    } as unknown as EmailProvider;
    const server = new McpServer({ name: "compose-contract", version: "1" });
    const registry = {
      resolveByEmail: vi.fn(() => ({ provider, account })),
    } as unknown as Registry;
    registerComposeTools(server, { store: {} as AccountStore, registry, tools });
    const client = new Client({ name: "test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const { tools: listed } = await client.listTools();
      const send = listed.find((tool) => tool.name === "send_email");
      const schema = send?.inputSchema as
        | { properties?: Record<string, unknown>; required?: string[] }
        | undefined;
      expect(schema?.properties?.inReplyTo).toMatchObject({ type: "string" });
      expect(schema?.required ?? []).toContain("inReplyTo");

      const result = await client.callTool({
        name: "send_email",
        arguments: {
          account: account.email,
          to: [{ address: "recipient@example.com" }],
          subject: "Re: Subject",
          body: "Reply body",
          include_signature: false,
          inReplyTo: "msg-123",
        },
      });
      expect(result.isError).toBeFalsy();
      expect(vi.mocked(provider.sendEmail)).toHaveBeenCalledWith(
        account,
        expect.objectContaining({ inReplyTo: "msg-123" }),
      );
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("sends an empty reply reference as a new email and a message ID as a reply", async () => {
    const provider = {
      id: "outlook",
      sendEmail: vi.fn(async () => ({ id: "sent-1" })),
    } as unknown as EmailProvider;
    const handler = registerHandler(provider, "send_email");
    const base = {
      account: account.email,
      to: [{ address: "recipient@example.com" }],
      subject: "Subject",
      body: "Body",
      include_signature: false,
    };

    await handler(sendEmailSchema.parse({ ...base, inReplyTo: "" }));
    await handler(sendEmailSchema.parse({ ...base, inReplyTo: "msg-123", replyAll: true }));

    expect(vi.mocked(provider.sendEmail).mock.calls[0]![1]).toMatchObject({ inReplyTo: "" });
    expect(vi.mocked(provider.sendEmail).mock.calls[1]![1]).toMatchObject({
      inReplyTo: "msg-123",
      replyAll: true,
    });
  });

  it("uses only the provider result link for replies and forwards", async () => {
    const provider = {
      id: "outlook",
      sendEmail: vi.fn(async (_account: AccountRecord, input) => ({
        id: input.inReplyTo ? "reply-result" : "forward-result",
        webUrl: input.inReplyTo
          ? "https://mail.example/result/reply"
          : "https://mail.example/result/forward",
      })),
    } as unknown as EmailProvider;
    const handler = registerHandler(provider, "send_email");

    const reply = await handler({
      account: account.email,
      to: [{ address: "recipient@example.com" }],
      subject: "Reply",
      body: "Reply body",
      include_signature: false,
      inReplyTo: "source-message-with-https://mail.example/source",
    });
    const forward = await handler({
      account: account.email,
      to: [{ address: "recipient@example.com" }],
      subject: "Forward",
      body: "Forward body",
      include_signature: false,
      inReplyTo: false,
      forwardMessageId: "source-message-with-https://mail.example/source",
    });

    expect(structured(reply)).toMatchObject({
      id: "reply-result",
      webUrl: "https://mail.example/result/reply",
    });
    expect(structured(forward)).toMatchObject({
      id: "forward-result",
      webUrl: "https://mail.example/result/forward",
    });
    expect(JSON.stringify(structured(reply))).not.toContain("source");
    expect(JSON.stringify(structured(forward))).not.toContain("source");
  });

  it("keeps an unresolvable Outlook-style send successful", async () => {
    const provider = {
      id: "outlook",
      sendEmail: vi.fn(async () => ({
        id: "",
        webUrlUnavailableReason: "Outlook did not return a resolvable sent item.",
      })),
    } as unknown as EmailProvider;
    const handler = registerHandler(provider, "send_email");

    const result = await handler({
      account: account.email,
      to: [{ address: "recipient@example.com" }],
      subject: "Subject",
      body: "Body",
      include_signature: false,
      inReplyTo: false,
    });

    expect(result).not.toMatchObject({ isError: true });
    expect(structured(result)).toEqual({
      sent: true,
      id: "",
      webUrlUnavailableReason: "Outlook did not return a resolvable sent item.",
    });
  });

  it("returns the provider result link when sending a draft", async () => {
    const provider = {
      id: "outlook",
      sendDraft: vi.fn(async () => ({
        id: "sent-1",
        webUrl: "https://mail.example/sent-1",
      })),
    } as unknown as EmailProvider;
    const handler = registerHandler(provider, "send_draft");

    const result = await handler({ account: account.email, id: "draft-1" });

    expect(structured(result)).toEqual({
      sent: true,
      id: "sent-1",
      webUrl: "https://mail.example/sent-1",
    });
  });
});

describe("edit_draft", () => {
  it("returns a unified diff between the pre-edit body and the verified saved body by default", async () => {
    let html = "<p>Old answer</p><blockquote>Older thread</blockquote>";
    const provider = {
      id: "outlook",
      readEmail: vi.fn(async () => ({ id: "draft-1", bodyHtml: html })),
      updateDraft: vi.fn(async (_account: AccountRecord, id: string, update: { body?: string }) => {
        html = update.body ?? html;
        return { id };
      }),
    } as unknown as EmailProvider;

    const result = await registerHandler(provider)({
      account: account.email,
      id: "draft-1",
      old_text: "Old answer",
      new_text: "New **answer**",
    });

    expect(result).not.toMatchObject({ isError: true });
    expect(structured(result)).toMatchObject({ edited: true, id: "draft-1" });
    expect(structured(result)?.diff).toBe(
      "Index: draft.md\n" +
        "===================================================================\n" +
        "--- draft.md\n" +
        "+++ draft.md\n" +
        "@@ -1,3 +1,3 @@\n" +
        "-Old answer\n" +
        "+New **answer**\n" +
        " \n" +
        " > Older thread\n" +
        "\\ No newline at end of file\n",
    );
    expect(structured(result)).not.toHaveProperty("draftMarkdown");
    expect(structured(result)).not.toHaveProperty("draftHtml");
  });

  it("limits the unified patch to 3 lines of context around the change", async () => {
    const paragraphs = (middle: string) =>
      Array.from({ length: 9 }, (_, i) => `<p>${i === 4 ? middle : `line${i + 1}`}</p>`).join("");
    let html = paragraphs("line5");
    const provider = {
      id: "outlook",
      readEmail: vi.fn(async () => ({ id: "draft-1", bodyHtml: html })),
      updateDraft: vi.fn(async (_account: AccountRecord, id: string, update: { body?: string }) => {
        html = update.body ?? html;
        return { id };
      }),
    } as unknown as EmailProvider;

    const result = await registerHandler(provider)({
      account: account.email,
      id: "draft-1",
      old_text: "line5",
      new_text: "CHANGED",
    });

    expect(result).not.toMatchObject({ isError: true });
    expect(structured(result)?.diff).toBe(
      "Index: draft.md\n" +
        "===================================================================\n" +
        "--- draft.md\n" +
        "+++ draft.md\n" +
        "@@ -6,7 +6,7 @@\n" +
        " \n" +
        " line4\n" +
        " \n" +
        "-line5\n" +
        "+CHANGED\n" +
        " \n" +
        " line6\n" +
        " \n",
    );
  });

  it("diffs the verified readback after retrying a stale save, not the first read", async () => {
    vi.useFakeTimers();
    const originalHtml = "<p>Old answer</p>";
    let currentHtml = originalHtml;
    let readCalls = 0;
    const provider = {
      id: "outlook",
      readEmail: vi.fn(async () => {
        readCalls += 1;
        // The first readback after the save is stale; the retry sees the saved body.
        return { id: "draft-1", bodyHtml: readCalls <= 2 ? originalHtml : currentHtml };
      }),
      updateDraft: vi.fn(async (_account: AccountRecord, id: string, update: { body?: string }) => {
        currentHtml = update.body ?? currentHtml;
        return { id };
      }),
    } as unknown as EmailProvider;

    const pending = registerHandler(provider)({
      account: account.email,
      id: "draft-1",
      old_text: "Old answer",
      new_text: "New answer",
    });
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result).not.toMatchObject({ isError: true });
    expect(readCalls).toBeGreaterThanOrEqual(3);
    expect(structured(result)?.diff).toBe(
      "Index: draft.md\n" +
        "===================================================================\n" +
        "--- draft.md\n" +
        "+++ draft.md\n" +
        "@@ -1,1 +1,1 @@\n" +
        "-Old answer\n" +
        "\\ No newline at end of file\n" +
        "+New answer\n" +
        "\\ No newline at end of file\n",
    );
  });

  it("replaces only old_text and preserves reply history", async () => {
    const originalHtml =
      "<p>Old answer</p><div style=\"line-height:12px\"><br></div><blockquote>Older thread</blockquote>";
    let currentHtml = originalHtml;
    const provider = {
      id: "outlook",
      readEmail: vi.fn(async () => ({
        id: "draft-1",
        subject: "Subject",
        bodyHtml: currentHtml,
        webUrl: "https://mail.example/draft-1-final",
      })),
      updateDraft: vi.fn(async (_account: AccountRecord, id: string, update) => {
        currentHtml = update.body ?? currentHtml;
        return { id, webUrl: "https://mutation.example/draft-1" };
      }),
    } as unknown as EmailProvider;
    const handler = registerHandler(provider);

    const result = await handler({
      account: account.email,
      id: "draft-1",
      old_text: "Old answer",
      new_text: "New **answer**",
    });

    expect(provider.updateDraft).toHaveBeenCalledWith(
      account,
      "draft-1",
      expect.objectContaining({
        body:
          "<p>New <strong>answer</strong></p>\n<div style=\"line-height:12px\"><br></div><blockquote>Older thread</blockquote>",
        isHtml: true,
      }),
    );
    expect(structured(result)).toMatchObject({
      edited: true,
      id: "draft-1",
      webUrl: "https://mail.example/draft-1-final",
    });
    expect(structured(result)?.diff).toBe(
      "Index: draft.md\n" +
        "===================================================================\n" +
        "--- draft.md\n" +
        "+++ draft.md\n" +
        "@@ -1,4 +1,4 @@\n" +
        "-Old answer\n" +
        "+New **answer**\n" +
        " \n" +
        "   \n" +
        " \n",
    );
    expect(structured(result)).not.toHaveProperty("draftMarkdown");
  });

  it("rejects deprecated body without old_text", async () => {
    const provider = {
      id: "outlook",
      readEmail: vi.fn(),
      updateDraft: vi.fn(),
    } as unknown as EmailProvider;
    const handler = registerHandler(provider);

    const result = await handler({
      account: account.email,
      id: "draft-1",
      body: "Replace everything",
    });

    expect(result).toMatchObject({ isError: true });
    expect(errorText(result)).toContain("Body-only full replacement is no longer supported");
    expect(provider.readEmail).not.toHaveBeenCalled();
    expect(provider.updateDraft).not.toHaveBeenCalled();
  });

  it("rejects ambiguous old_text matches", async () => {
    const provider = {
      id: "outlook",
      readEmail: vi.fn(async () => ({
        id: "draft-1",
        subject: "Subject",
        bodyHtml: "<p>Same</p><p>Same</p><blockquote>history</blockquote>",
      })),
      updateDraft: vi.fn(),
    } as unknown as EmailProvider;
    const handler = registerHandler(provider);

    const result = await handler({
      account: account.email,
      id: "draft-1",
      old_text: "Same",
      new_text: "Updated",
    });

    expect(result).toMatchObject({ isError: true });
    expect(errorText(result)).toContain("old_text matched multiple sections");
    expect(provider.updateDraft).not.toHaveBeenCalled();
  });


  it("fails when a body edit is not observable after saving", async () => {
    vi.useFakeTimers();
    const provider = {
      id: "gmail",
      readEmail: vi.fn(async () => ({
        id: "draft-1",
        subject: "Subject",
        bodyHtml: "<p>Old answer</p>",
      })),
      updateDraft: vi.fn(async (_account: AccountRecord, id: string) => ({ id })),
    } as unknown as EmailProvider;
    const handler = registerHandler(provider);

    const pending = handler({
      account: account.email,
      id: "draft-1",
      old_text: "Old answer",
      new_text: "New answer",
    });
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result).toMatchObject({ isError: true });
    expect(errorText(result)).toContain("Draft body edit was not observable");
    expect(structured(result)).toBeUndefined();
  });

  it("replays Outlook body updates after stale attachment handling", async () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), "hypermail-compose-test-"));
    const filePath = join(dir, "note.txt");
    writeFileSync(filePath, "attachment");

    try {
      const originalHtml = "<p>Old answer</p>";
      const updatedHtml = "<p>New answer</p>\n";
      let currentHtml = originalHtml;
      let updateCalls = 0;
      const provider = {
        id: "outlook",
        readEmail: vi.fn(async () => ({
          id: "draft-1",
          subject: "Subject",
          bodyHtml: currentHtml,
        })),
        updateDraft: vi.fn(async (_account: AccountRecord, id: string, update) => {
          updateCalls += 1;
          if (updateCalls > 1) currentHtml = update.body ?? currentHtml;
          return { id };
        }),
        addAttachmentToDraft: vi.fn(async (_account, draftId: string) => ({
          id: draftId,
          attachment: { id: "att-1", name: "note.txt" },
        })),
      } as unknown as EmailProvider;
      const handler = registerHandler(provider);

      const pending = handler({
        account: account.email,
        id: "draft-1",
        old_text: "Old answer",
        new_text: "New answer",
        new_attachments: [{ filePath }],
      });
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(provider.addAttachmentToDraft).toHaveBeenCalled();
      expect(provider.updateDraft).toHaveBeenCalledTimes(2);
      expect(provider.updateDraft).toHaveBeenLastCalledWith(
        account,
        "draft-1",
        expect.objectContaining({ body: updatedHtml, isHtml: true }),
      );
      expect(structured(result)).toMatchObject({
        edited: true,
        id: "draft-1",
        diff:
          "Index: draft.md\n" +
          "===================================================================\n" +
          "--- draft.md\n" +
          "+++ draft.md\n" +
          "@@ -1,1 +1,1 @@\n" +
          "-Old answer\n" +
          "\\ No newline at end of file\n" +
          "+New answer\n" +
          "\\ No newline at end of file\n",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not call updateDraft for attachment-only edits", async () => {
    const provider = {
      id: "outlook",
      updateDraft: vi.fn(),
      removeAttachmentsFromDraft: vi.fn(async () => ({ id: "draft-1" })),
      readEmail: vi.fn(async () => ({
        id: "draft-1",
        subject: "Subject",
        bodyHtml: "<p>Body</p>",
      })),
    } as unknown as EmailProvider;
    const handler = registerHandler(provider);

    const result = await handler({
      account: account.email,
      id: "draft-1",
      remove_attachments: ["att-1"],
    });

    expect(provider.updateDraft).not.toHaveBeenCalled();
    expect(provider.removeAttachmentsFromDraft).toHaveBeenCalledWith(
      account,
      "draft-1",
      ["att-1"],
    );
    expect(structured(result)).toMatchObject({ edited: true, id: "draft-1" });
    expect(structured(result)).not.toHaveProperty("diff");
    expect(structured(result)).not.toHaveProperty("draftMarkdown");
    expect(structured(result)).not.toHaveProperty("draftHtml");
  });

  it.each([
    { name: "recipient-only", args: { to: [{ address: "new@example.com" }] } },
    { name: "subject-only", args: { subject: "Updated subject" } },
  ])("omits the diff for $name edits", async ({ args }) => {
    const provider = {
      id: "outlook",
      readEmail: vi.fn(async () => ({ id: "draft-1", bodyHtml: "<p>Unchanged body</p>" })),
      updateDraft: vi.fn(async (_account: AccountRecord, id: string) => ({ id })),
    } as unknown as EmailProvider;

    const result = await registerHandler(provider)({
      account: account.email,
      id: "draft-1",
      ...args,
    });

    expect(result).not.toMatchObject({ isError: true });
    expect(structured(result)).toMatchObject({ edited: true, id: "draft-1" });
    expect(structured(result)).not.toHaveProperty("diff");
    expect(structured(result)).not.toHaveProperty("draftMarkdown");
    expect(structured(result)).not.toHaveProperty("draftHtml");
  });

  it("publishes diff as the default output format and validates the diff through the MCP output schema", async () => {
    let html = "<p>Old answer</p>";
    const provider = {
      id: "outlook",
      readEmail: vi.fn(async () => ({ id: "draft-1", bodyHtml: html })),
      updateDraft: vi.fn(async (_account: AccountRecord, id: string, update: { body?: string }) => {
        html = update.body ?? html;
        return { id };
      }),
    } as unknown as EmailProvider;
    const server = new McpServer({ name: "edit-diff-contract", version: "1" });
    const registry = {
      resolveByEmail: vi.fn(() => ({ provider, account })),
    } as unknown as Registry;
    registerComposeTools(server, { store: {} as AccountStore, registry, tools });
    const client = new Client({ name: "test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const { tools: listed } = await client.listTools();
      const edit = listed.find((tool) => tool.name === "edit_draft");
      const inputSchema = edit?.inputSchema as
        | { properties?: Record<string, unknown> }
        | undefined;
      expect(inputSchema?.properties?.output_format).toMatchObject({
        type: "string",
        enum: ["diff", "markdown", "html"],
        default: "diff",
      });
      const outputSchema = edit?.outputSchema as
        | { properties?: Record<string, unknown> }
        | undefined;
      expect(outputSchema?.properties?.diff).toMatchObject({ type: "string" });

      const result = await client.callTool({
        name: "edit_draft",
        arguments: { account: account.email, id: "draft-1", old_text: "Old answer", new_text: "New answer" },
      });
      expect(result.isError).toBeFalsy();
      expect(structured(result)).toMatchObject({ edited: true, id: "draft-1" });
      expect(structured(result)?.diff).toContain("-Old answer");
      expect(structured(result)?.diff).toContain("+New answer");
      expect(structured(result)).not.toHaveProperty("draftMarkdown");
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("combined draft replacement identity", () => {
  it("removes original IDs before body edits/additions and returns final attachment metadata", async () => {
    const dir = mkdtempSync(join(tmpdir(), "compose-replacement-"));
    const path = join(dir, "new.txt"); writeFileSync(path, "new bytes");
    try {
      let current = "original"; let body = "<p>before</p>"; let attachments = [{ id: "original-remove", name: "remove.txt" }, { id: "original-keep", name: "keep.txt" }];
      const operations: string[] = [];
      const assertCurrent = (id: string) => { if (id !== current) throw new Error(`stale ID: ${id}`); };
      const provider = {
        id: "gmail",
        readEmail: async (_account: AccountRecord, id: string) => { assertCurrent(id); return { id, subject: "Subject", bodyHtml: body, attachments }; },
        removeAttachmentsFromDraft: async (_account: AccountRecord, id: string, ids: string[]) => {
          assertCurrent(id); if (ids.join(",") !== "original-remove") throw new Error("removal ID was not original");
          operations.push("remove"); current = "removed"; attachments = [{ id: "removed-keep", name: "keep.txt" }]; return { id: current };
        },
        updateDraft: async (_account: AccountRecord, id: string, update: { body?: string }) => {
          assertCurrent(id); operations.push("update"); body = update.body!; current = "updated"; attachments = [{ id: "updated-keep", name: "keep.txt" }]; return { id: current };
        },
        addAttachmentToDraft: async (_account: AccountRecord, id: string, name: string) => {
          assertCurrent(id); operations.push("add"); current = "final"; attachments = [{ id: "final-keep", name: "keep.txt" }, { id: "final-new", name }]; return { id: current, attachment: attachments[1]! };
        },
      } as unknown as EmailProvider;
      const result = await registerHandler(provider)({ account: account.email, id: "original", old_text: "before", new_text: "after", remove_attachments: ["original-remove"], new_attachments: [{ filePath: path }] });
      expect(structured(result)).toEqual({
        edited: true,
        id: "final",
        diff:
          "Index: draft.md\n" +
          "===================================================================\n" +
          "--- draft.md\n" +
          "+++ draft.md\n" +
          "@@ -1,1 +1,1 @@\n" +
          "-before\n" +
          "\\ No newline at end of file\n" +
          "+after\n" +
          "\\ No newline at end of file\n",
        attachments: [{ id: "final-keep", name: "keep.txt" }, { id: "final-new", name: "new.txt" }],
      });
      expect(operations).toEqual(["remove", "update", "add"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("Markdown draft persistence through provider normalization", () => {
  it("edits a block and then a word without replay or losing adjacent HTML", async () => {
    const tail = '<div class="signature">Signature</div><!--thread--><blockquote>History</blockquote>';
    let html = '<p>Bonjour <strong>Alice</strong>.</p><p>Merci.</p>' + tail;
    const provider = {
      id: "outlook",
      readEmail: vi.fn(async () => ({ id: "draft", subject: "Test", bodyHtml: html })),
      updateDraft: vi.fn(async (_account, id, update) => {
        const normalized = update.body!.replace(/<\/p>\n<p>/g, "</p><p>");
        html = normalized.startsWith("<html>") ? normalized : '<html><head><meta charset="utf-8"></head><body>' + normalized + '</body></html>';
        return { id };
      }),
    } as unknown as EmailProvider;
    const handler = registerHandler(provider);
    const block = await handler({ account: account.email, id: "draft", old_text: "Merci.", new_text: "Merci **beaucoup**.\n\nÀ bientôt." });
    expect(structured(block)).toMatchObject({
      edited: true,
      diff:
        "Index: draft.md\n" +
        "===================================================================\n" +
        "--- draft.md\n" +
        "+++ draft.md\n" +
        "@@ -1,7 +1,9 @@\n" +
        " Bonjour **Alice**.\n" +
        " \n" +
        "-Merci.\n" +
        "+Merci **beaucoup**.\n" +
        " \n" +
        "+À bientôt.\n" +
        "+\n" +
        " Signature\n" +
        " \n" +
        " > History\n" +
        "\\ No newline at end of file\n",
    });
    const word = await handler({ account: account.email, id: "draft", old_text: "Alice", new_text: "Bob" });
    expect(structured(word)?.diff).toBe(
      "Index: draft.md\n" +
        "===================================================================\n" +
        "--- draft.md\n" +
        "+++ draft.md\n" +
        "@@ -1,4 +1,4 @@\n" +
        "-Bonjour **Alice**.\n" +
        "+Bonjour **Bob**.\n" +
        " \n" +
        " Merci **beaucoup**.\n" +
        " \n",
    );
    expect(html).toContain(tail);
    expect(provider.updateDraft).toHaveBeenCalledTimes(2);
    expect(structured(word)).not.toHaveProperty("draftHtml");
  });

  it("returns the full saved body for explicit markdown and html requests, never a diff", async () => {
    let html = "<p>Hello <strong>Alice</strong>.</p><blockquote>History</blockquote>";
    const provider = {
      id: "outlook",
      readEmail: vi.fn(async () => ({ id: "draft", bodyHtml: html })),
      updateDraft: vi.fn(async (_account, id, update) => {
        html = update.body!;
        return { id };
      }),
    } as unknown as EmailProvider;
    const handler = registerHandler(provider);
    const markdown = await handler({ account: account.email, id: "draft", old_text: "Alice", new_text: "Bob", output_format: "markdown" });
    expect(structured(markdown)).toMatchObject({ edited: true, draftMarkdown: "Hello **Bob**.\n\n> History" });
    expect(structured(markdown)).not.toHaveProperty("draftHtml");
    expect(structured(markdown)).not.toHaveProperty("diff");
    const raw = await handler({ account: account.email, id: "draft", old_text: "Bob", new_text: "Carol", output_format: "html" });
    expect(structured(raw)).toMatchObject({ edited: true, draftHtml: html });
    expect(structured(raw)?.draftHtml).toContain("<strong>Carol</strong>");
    expect(structured(raw)).not.toHaveProperty("draftMarkdown");
    expect(structured(raw)).not.toHaveProperty("diff");
  });

  it.each(["Missing", "aa", "*Alice"])("rejects absent, overlapping or unsafe selection %s before all mutations", async old_text => {
    const provider = {
      id: "outlook",
      readEmail: async () => ({ id: "draft", bodyHtml: "<p>aaaa <strong>Alice</strong></p>" }),
      updateDraft: vi.fn(),
      removeAttachmentsFromDraft: vi.fn(),
      addAttachmentToDraft: vi.fn(),
    } as unknown as EmailProvider;
    const result = await registerHandler(provider)({ account: account.email, id: "draft", old_text, new_text: "Bob", remove_attachments: ["a"], new_attachments: [{ filePath: "/missing" }] });
    expect(result).toMatchObject({ isError: true });
    expect(provider.updateDraft).not.toHaveBeenCalled();
    expect(provider.removeAttachmentsFromDraft).not.toHaveBeenCalled();
    expect(provider.addAttachmentToDraft).not.toHaveBeenCalled();
  });

  it("maps literal plain-text offsets rather than interpreting HTML or Markdown", async () => {
    let html: string | undefined;
    const text = "Hello *Alice* <tag> & witness.";
    const provider = {
      id: "gmail",
      readEmail: async () => ({ id: "draft", bodyText: text, bodyHtml: html }),
      updateDraft: async (...[_account, id, update]: Parameters<EmailProvider["updateDraft"]>) => { html = update.body; return { id }; },
    } as unknown as EmailProvider;
    const result = await registerHandler(provider)({ account: account.email, id: "draft", old_text: "*Alice*", new_text: "**Bob**" });
    expect(structured(result)).toMatchObject({
      edited: true,
      diff:
        "Index: draft.md\n" +
        "===================================================================\n" +
        "--- draft.md\n" +
        "+++ draft.md\n" +
        "@@ -1,1 +1,1 @@\n" +
        "-Hello *Alice* <tag> & witness.\n" +
        "\\ No newline at end of file\n" +
        "+Hello **Bob** <tag> & witness.\n" +
        "\\ No newline at end of file\n",
    });
    expect(html).toBe("<p>Hello <strong>Bob</strong> &lt;tag&gt; &amp; witness.</p>");
  });
});

describe("effective account signatures", () => {
  const native = "<b>Native</b>";
  const local = "<i>Local</i>";
  const missingGmailSignature =
    "include_signature is true but no Gmail signature or local fallback signature is configured. Set a signature in Gmail or use set_account_settings to configure a local fallback.";

  function fixture(signature: string | undefined = local) {
    const gmailAccount: AccountRecord = { ...account, provider: "gmail", signature };
    let html = "<p>Old answer</p>";
    const sentBodies: string[] = [];
    const provider = {
      id: "gmail",
      getSignature: vi.fn(async (): Promise<string | undefined> => native),
      readEmail: vi.fn(async () => ({ id: "draft-1", bodyHtml: html })),
      sendEmail: vi.fn(async (_account: AccountRecord, input: Parameters<EmailProvider["sendEmail"]>[1]) => {
        sentBodies.push(input.body);
        return { id: "sent-1" };
      }),
      saveDraft: vi.fn(async (_account: AccountRecord, input: Parameters<EmailProvider["saveDraft"]>[1]) => {
        html = input.body;
        return { id: "draft-1" };
      }),
      updateDraft: vi.fn(async (_account: AccountRecord, id: string, update: Parameters<EmailProvider["updateDraft"]>[2]) => {
        html = update.body ?? html;
        return { id };
      }),
      removeAttachmentsFromDraft: vi.fn(async () => ({ id: "draft-1" })),
      addAttachmentToDraft: vi.fn(async () => ({ id: "draft-1" })),
      sendDraft: vi.fn(async () => {
        sentBodies.push(html);
        return { id: "sent-1" };
      }),
    };
    return {
      provider,
      account: gmailAccount,
      sentBodies,
      html: () => html,
      setHtml: (value: string) => { html = value; },
      handler: (toolName: string) => registerHandler(provider as unknown as EmailProvider, toolName, undefined, gmailAccount),
    };
  }

  function composeArgs(includeSignature = true) {
    return sendEmailSchema.parse({
      account: account.email,
      to: [{ address: "recipient@example.com" }],
      subject: "Subject",
      body: "Message body",
      include_signature: includeSignature,
      inReplyTo: false,
    });
  }

  describe.each(["send_email", "draft_email"])("%s", (toolName) => {
    it.each([
      { name: "prefers native over local", native, local, expected: native, excluded: local },
      { name: "uses native without local", native, local: undefined, expected: native, excluded: local },
      { name: "falls back on empty native", native: "", local, expected: local, excluded: native },
      { name: "falls back on absent native", native: undefined, local, expected: local, excluded: native },
    ])("$name", async (scenario) => {
      const state = fixture();
      state.account.signature = scenario.local;
      state.provider.getSignature.mockResolvedValue(scenario.native);

      const result = await state.handler(toolName)(composeArgs());
      const html = toolName === "send_email" ? state.sentBodies[0]! : state.html();

      expect(structured(result)).toMatchObject(toolName === "send_email" ? { sent: true } : { draft: true });
      expect(html).toContain("<p>Message body</p>");
      expect(html.split(scenario.expected)).toHaveLength(2);
      expect(html).not.toContain(scenario.excluded);
    });

    it("omits both sources and skips native lookup when inclusion is false", async () => {
      const state = fixture();
      state.provider.getSignature.mockRejectedValue(new Error("Lookup must not run"));

      const result = await state.handler(toolName)(composeArgs(false));
      const html = toolName === "send_email" ? state.sentBodies[0]! : state.html();

      expect(structured(result)).toMatchObject(toolName === "send_email" ? { sent: true } : { draft: true });
      expect(html).toContain("<p>Message body</p>");
      expect(html).not.toContain(native);
      expect(html).not.toContain(local);
      expect(state.provider.getSignature).not.toHaveBeenCalled();
    });
  });

  describe.each(["send_email", "draft_email", "edit_draft"])("%s signature failures", (toolName) => {
    it.each(["absent", "empty", "rejected"])("blocks every mutation when native lookup is %s", async (failure) => {
      const state = fixture();
      if (failure === "rejected") {
        state.provider.getSignature.mockRejectedValue(new Error("Gmail settings unavailable"));
      } else {
        state.account.signature = undefined;
        state.provider.getSignature.mockResolvedValue(failure === "empty" ? "" : undefined);
      }
      const args = toolName === "edit_draft"
        ? editDraftSchema.parse({
          account: account.email,
          id: "draft-1",
          old_text: "Old answer",
          new_text: "New answer",
          include_signature: true,
          remove_attachments: ["att-1"],
          new_attachments: [{ filePath: "/must-not-be-opened" }],
        })
        : composeArgs();

      const result = await state.handler(toolName)(args);

      expect(result).toMatchObject({ isError: true });
      expect(errorText(result)).toBe(failure === "rejected" ? "Gmail settings unavailable" : missingGmailSignature);
      expect(state.html()).toBe("<p>Old answer</p>");
      expect(state.sentBodies).toEqual([]);
      expect(state.provider.sendEmail).not.toHaveBeenCalled();
      expect(state.provider.saveDraft).not.toHaveBeenCalled();
      expect(state.provider.updateDraft).not.toHaveBeenCalled();
      expect(state.provider.removeAttachmentsFromDraft).not.toHaveBeenCalled();
      expect(state.provider.addAttachmentToDraft).not.toHaveBeenCalled();
    });
  });

  it.each([true, false])("preserves surrounding HTML/history in a block edit with inclusion=%s", async (includeSignature) => {
    const state = fixture();
    const before = '<p data-preserve="before">Unselected introduction</p>';
    const after = '<div style="line-height:12px"><br></div><!--thread--><blockquote>Older thread</blockquote>';
    state.setHtml(before + "<p>Old answer</p>" + after);
    if (!includeSignature) state.provider.getSignature.mockRejectedValue(new Error("Lookup must not run"));

    const result = await state.handler("edit_draft")(editDraftSchema.parse({
      account: account.email,
      id: "draft-1",
      old_text: "Old answer",
      new_text: "New **answer**",
      include_signature: includeSignature,
    }));

    expect(structured(result)).toMatchObject({ edited: true });
    expect(state.html().startsWith(before)).toBe(true);
    expect(state.html().endsWith(after)).toBe(true);
    const replacement = state.html().slice(before.length, -after.length);
    expect(replacement).toContain("<p>New <strong>answer</strong></p>");
    expect(replacement).not.toContain("Old answer");
    expect(state.html()).not.toContain(local);
    if (includeSignature) {
      expect(replacement.split(native)).toHaveLength(2);
    } else {
      expect(state.html()).not.toContain(native);
      expect(state.provider.getSignature).not.toHaveBeenCalled();
    }
    expect(structured(result)?.diff).toContain("-Old answer");
    expect(structured(result)?.diff).toContain("+New **answer**");
    expect(structured(result)).not.toHaveProperty("draftMarkdown");
  });

  it.each(["metadata", "attachment"])("does not resolve a signature for a %s-only edit", async (kind) => {
    const state = fixture();
    const originalHtml = "<p>Unchanged body</p>" + local + "<blockquote>Older thread</blockquote>";
    state.setHtml(originalHtml);
    state.provider.getSignature.mockRejectedValue(new Error("Lookup must not run"));

    const result = await state.handler("edit_draft")(editDraftSchema.parse({
      account: account.email,
      id: "draft-1",
      include_signature: true,
      ...(kind === "metadata" ? { subject: "Updated subject" } : { remove_attachments: ["att-1"] }),
    }));

    expect(structured(result)).toMatchObject({ edited: true });
    expect(structured(result)).not.toHaveProperty("diff");
    expect(structured(result)).not.toHaveProperty("draftMarkdown");
    expect(state.html()).toBe(originalHtml);
    expect(state.provider.getSignature).not.toHaveBeenCalled();
    if (kind === "metadata") {
      expect(state.provider.updateDraft).toHaveBeenCalledWith(state.account, "draft-1", expect.objectContaining({ subject: "Updated subject", body: undefined }));
    } else {
      expect(state.provider.removeAttachmentsFromDraft).toHaveBeenCalledWith(state.account, "draft-1", ["att-1"]);
      expect(state.provider.updateDraft).not.toHaveBeenCalled();
    }
  });

  it("sends the stored draft without looking up or reappending a signature", async () => {
    const state = fixture();
    const storedHtml = "<p>Stored draft</p>" + local;
    state.setHtml(storedHtml);
    state.provider.getSignature.mockRejectedValue(new Error("Lookup must not run"));

    const result = await state.handler("send_draft")({ account: account.email, id: "draft-1" });

    expect(structured(result)).toMatchObject({ sent: true, id: "sent-1" });
    expect(state.sentBodies).toEqual([storedHtml]);
    expect(state.html()).toBe(storedHtml);
    expect(state.provider.getSignature).not.toHaveBeenCalled();
    expect(state.provider.updateDraft).not.toHaveBeenCalled();
    expect(state.provider.saveDraft).not.toHaveBeenCalled();
  });

  it.each(["send_email", "draft_email", "edit_draft"])("keeps local-only provider behavior for %s", async (toolName) => {
    const state = fixture();
    const { getSignature: _unused, ...localProvider } = state.provider;
    localProvider.id = "outlook";
    const localAccount: AccountRecord = { ...account, signature: local };
    const handler = registerHandler(localProvider as unknown as EmailProvider, toolName, undefined, localAccount);
    const args = toolName === "edit_draft"
      ? editDraftSchema.parse({ account: account.email, id: "draft-1", old_text: "Old answer", new_text: "New answer", include_signature: true })
      : composeArgs();

    const result = await handler(args);
    const html = toolName === "send_email" ? state.sentBodies[0]! : state.html();
    expect(structured(result)).toMatchObject(toolName === "send_email" ? { sent: true } : toolName === "draft_email" ? { draft: true } : { edited: true });
    expect(html.split(local)).toHaveLength(2);
    expect(html).not.toContain(native);

    localAccount.signature = undefined;
    localProvider.sendEmail.mockClear();
    localProvider.saveDraft.mockClear();
    localProvider.updateDraft.mockClear();
    const missing = await handler(args);
    expect(missing).toMatchObject({ isError: true });
    expect(errorText(missing)).toBe("include_signature is true but no signature is configured for this account. Set up a signature first with set_account_settings.");
    expect(localProvider.sendEmail).not.toHaveBeenCalled();
    expect(localProvider.saveDraft).not.toHaveBeenCalled();
    expect(localProvider.updateDraft).not.toHaveBeenCalled();
  });
});

describe("compound edit_draft batching and regression cases", () => {
  it("batches compound edit via provider.editDraft and reports final Markdown and attachments", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hypermail-compose-batch-"));
    try {
      const fileA = join(dir, "a.txt");
      const fileB = join(dir, "b.pdf");
      writeFileSync(fileA, "alpha");
      writeFileSync(fileB, "beta");

      const provider = {
        id: "gmail",
        readEmail: vi.fn(async (_acc: AccountRecord, id: string) => {
          if (id === "draft-1") {
            return { id: "draft-1", bodyHtml: "<p>Old answer</p>", attachments: [{ id: "att-old", name: "old.pdf" }] };
          }
          return {
            id: "draft-2",
            bodyHtml: "<p>New answer</p>",
            attachments: [
              { id: "att-a", name: "a.txt", contentType: "text/plain" },
              { id: "att-b", name: "b.pdf", contentType: "application/pdf" },
            ],
            webUrl: "https://mail.google.com/mail/u/#all/draft-2",
          };
        }),
        editDraft: vi.fn(async () => ({ id: "draft-2", webUrl: "https://mail.google.com/mail/u/#all/draft-2" })),
        updateDraft: vi.fn(),
        removeAttachmentsFromDraft: vi.fn(),
        addAttachmentToDraft: vi.fn(),
      } as unknown as EmailProvider;

      const result = await registerHandler(provider, "edit_draft", undefined, { ...account, provider: "gmail" })(
        editDraftSchema.parse({
          account: account.email,
          id: "draft-1",
          subject: "New subject",
          old_text: "Old answer",
          new_text: "New answer",
          remove_attachments: ["att-old"],
          new_attachments: [{ filePath: fileA }, { filePath: fileB }],
        }),
      );

      expect(provider.editDraft).toHaveBeenCalledTimes(1);
      expect(provider.editDraft).toHaveBeenCalledWith(
        expect.objectContaining({ email: account.email }),
        "draft-1",
        expect.objectContaining({
          subject: "New subject",
          removeAttachments: ["att-old"],
          addAttachments: [
            { name: "a.txt", contentBytes: Buffer.from("alpha").toString("base64"), contentType: "text/plain" },
            { name: "b.pdf", contentBytes: Buffer.from("beta").toString("base64"), contentType: "application/pdf" },
          ],
        }),
      );
      expect(provider.updateDraft).not.toHaveBeenCalled();
      expect(provider.removeAttachmentsFromDraft).not.toHaveBeenCalled();
      expect(provider.addAttachmentToDraft).not.toHaveBeenCalled();
      expect(structured(result)).toMatchObject({
        edited: true,
        id: "draft-2",
        diff:
          "Index: draft.md\n" +
          "===================================================================\n" +
          "--- draft.md\n" +
          "+++ draft.md\n" +
          "@@ -1,1 +1,1 @@\n" +
          "-Old answer\n" +
          "\\ No newline at end of file\n" +
          "+New answer\n" +
          "\\ No newline at end of file\n",
        attachments: [
          { id: "att-a", name: "a.txt", contentType: "text/plain" },
          { id: "att-b", name: "b.pdf", contentType: "application/pdf" },
        ],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails before any mutation when a second attachment file is missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hypermail-compose-missing-"));
    try {
      const fileA = join(dir, "exists.txt");
      writeFileSync(fileA, "present");
      const missingFile = join(dir, "missing.txt");

      const provider = {
        id: "gmail",
        readEmail: vi.fn(async () => ({ id: "draft-1", bodyHtml: "<p>Old</p>" })),
        editDraft: vi.fn(),
        updateDraft: vi.fn(),
        removeAttachmentsFromDraft: vi.fn(),
        addAttachmentToDraft: vi.fn(),
      } as unknown as EmailProvider;

      const result = await registerHandler(provider, "edit_draft", undefined, { ...account, provider: "gmail" })(
        editDraftSchema.parse({
          account: account.email,
          id: "draft-1",
          old_text: "Old",
          new_text: "New",
          remove_attachments: ["att-1"],
          new_attachments: [{ filePath: fileA }, { filePath: missingFile }],
        }),
      );

      expect(result).toMatchObject({ isError: true });
      expect(provider.editDraft).not.toHaveBeenCalled();
      expect(provider.removeAttachmentsFromDraft).not.toHaveBeenCalled();
      expect(provider.updateDraft).not.toHaveBeenCalled();
      expect(provider.addAttachmentToDraft).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to sequential mutations without editDraft and skips writes on empty edits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hypermail-compose-seq-"));
    try {
      const fileA = join(dir, "extra.txt");
      writeFileSync(fileA, "extra");

      const seqProvider = {
        id: "outlook",
        readEmail: vi.fn(async (_acc: AccountRecord, id: string) => ({
          id,
          bodyHtml: "<p>Body</p>",
          attachments: [{ id: "att-new", name: "extra.txt" }],
        })),
        removeAttachmentsFromDraft: vi.fn(async () => ({ id: "draft-2" })),
        updateDraft: vi.fn(async () => ({ id: "draft-3" })),
        addAttachmentToDraft: vi.fn(async () => ({ id: "draft-4", attachment: { id: "att-new", name: "extra.txt" } })),
      } as unknown as EmailProvider;

      const seqRes = await registerHandler(seqProvider)(editDraftSchema.parse({
        account: account.email,
        id: "draft-1",
        subject: "Changed",
        remove_attachments: ["att-1"],
        new_attachments: [{ filePath: fileA }],
      }));

      expect(seqProvider.removeAttachmentsFromDraft).toHaveBeenCalledWith(account, "draft-1", ["att-1"]);
      expect(seqProvider.updateDraft).toHaveBeenCalledWith(account, "draft-2", expect.objectContaining({ subject: "Changed" }));
      expect(seqProvider.addAttachmentToDraft).toHaveBeenCalledWith(account, "draft-3", "extra.txt", Buffer.from("extra").toString("base64"), "text/plain");
      expect(structured(seqRes)).toMatchObject({ edited: true, id: "draft-4" });

      const batchProvider = {
        id: "gmail",
        readEmail: vi.fn(async () => ({ id: "draft-1", bodyHtml: "<p>Same</p>" })),
        editDraft: vi.fn(),
      } as unknown as EmailProvider;
      const emptyRes = await registerHandler(batchProvider, "edit_draft", undefined, { ...account, provider: "gmail" })(
        editDraftSchema.parse({ account: account.email, id: "draft-1" }),
      );
      expect(batchProvider.editDraft).not.toHaveBeenCalled();
      expect(structured(emptyRes)).toMatchObject({ edited: true, id: "draft-1" });
      expect(structured(emptyRes)).not.toHaveProperty("diff");
      expect(structured(emptyRes)).not.toHaveProperty("draftMarkdown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
