import { describe, expect, it, vi } from "vitest";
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

describe("published MCP wire contract", () => {
  it("accepts a message ID reply reference through the published send_email tool", async () => {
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

  it("publishes diff as the default edit_draft output format and validates it through the output schema", async () => {
    let html = "<p>Old answer</p>";
    const provider = {
      id: "outlook",
      readEmail: vi.fn(async () => ({ id: "draft-1", bodyHtml: html })),
      editDraft: vi.fn(async (_account: AccountRecord, id: string, edit: { body?: string }) => {
        html = edit.body ?? html;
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
        arguments: {
          account: account.email,
          id: "draft-1",
          old_text: "Old answer",
          new_text: "New answer",
        },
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

describe("send_email and send_draft delegation", () => {
  const composeArgs = {
    account: account.email,
    to: [{ address: "recipient@example.com" }],
    subject: "Subject",
    body: "Body",
    include_signature: false,
  };

  it("sanitizes basic HTML before the provider sends", async () => {
    const provider = {
      id: "outlook",
      sendEmail: vi.fn(async () => ({ id: "sent-1" })),
    } as unknown as EmailProvider;

    const result = await registerHandler(provider, "send_email")(
      sendEmailSchema.parse({
        ...composeArgs,
        body: '<u>Titre</u>\n\n<div style="color:red"><script>alert(1)</script>Bonjour</div>',
        inReplyTo: false,
      }),
    );

    expect(result).not.toMatchObject({ isError: true });
    const input = vi.mocked(provider.sendEmail).mock.calls[0]![1];
    expect(input.body).toContain("<u>Titre</u>");
    expect(input.body).toContain("<div>Bonjour</div>");
    expect(input.body).not.toContain("<script>");
    expect(input.body).not.toContain("style=");
  });

  it("sends an empty reply reference as a new email and a message ID as a reply", async () => {
    const provider = {
      id: "outlook",
      sendEmail: vi.fn(async () => ({ id: "sent-1" })),
    } as unknown as EmailProvider;
    const handler = registerHandler(provider, "send_email");

    await handler(sendEmailSchema.parse({ ...composeArgs, inReplyTo: "" }));
    await handler(sendEmailSchema.parse({ ...composeArgs, inReplyTo: "msg-123", replyAll: true }));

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
      ...composeArgs,
      subject: "Reply",
      body: "Reply body",
      inReplyTo: "source-message-with-https://mail.example/source",
    });
    const forward = await handler({
      ...composeArgs,
      subject: "Forward",
      body: "Forward body",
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

    const result = await registerHandler(provider, "send_email")({
      ...composeArgs,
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

    const result = await registerHandler(provider, "send_draft")({
      account: account.email,
      id: "draft-1",
    });

    expect(structured(result)).toEqual({
      sent: true,
      id: "sent-1",
      webUrl: "https://mail.example/sent-1",
    });
  });

  it("appends the resolved Gmail signature in preference to the local fallback", async () => {
    const provider = {
      id: "gmail",
      getSignature: vi.fn(async () => "<b>Native</b>"),
      sendEmail: vi.fn(async () => ({ id: "sent-1" })),
    } as unknown as EmailProvider;
    const gmailAccount: AccountRecord = { ...account, provider: "gmail", signature: "<i>Local</i>" };

    const result = await registerHandler(provider, "send_email", gmailAccount)(
      sendEmailSchema.parse({ ...composeArgs, include_signature: true, inReplyTo: false }),
    );

    expect(result).not.toMatchObject({ isError: true });
    const body = vi.mocked(provider.sendEmail).mock.calls[0]![1].body;
    expect(body).toContain("<p>Body</p>");
    expect(body.split("<b>Native</b>")).toHaveLength(2);
    expect(body).not.toContain("<i>Local</i>");
  });

  it.each(["absent", "rejected"])("fails without sending when signature lookup is %s", async (failure) => {
    const provider = {
      id: "gmail",
      getSignature:
        failure === "rejected"
          ? vi.fn(async () => {
              throw new Error("Gmail settings unavailable");
            })
          : vi.fn(async () => undefined),
      sendEmail: vi.fn(async () => ({ id: "sent-1" })),
    } as unknown as EmailProvider;
    const gmailAccount: AccountRecord = { ...account, provider: "gmail" };

    const result = await registerHandler(provider, "send_email", gmailAccount)(
      sendEmailSchema.parse({ ...composeArgs, include_signature: true, inReplyTo: false }),
    );

    expect(result).toMatchObject({ isError: true });
    expect(errorText(result)).toBe(
      failure === "rejected"
        ? "Gmail settings unavailable"
        : "include_signature is true but no Gmail signature or local fallback signature is configured. Set a signature in Gmail or use set_account_settings to configure a local fallback.",
    );
    expect(provider.sendEmail).not.toHaveBeenCalled();
  });

  it("fails without sending when inReplyTo and forwardMessageId are both set", async () => {
    const provider = {
      id: "outlook",
      sendEmail: vi.fn(async () => ({ id: "sent-1" })),
    } as unknown as EmailProvider;

    const result = await registerHandler(provider, "send_email")(
      sendEmailSchema.parse({
        ...composeArgs,
        inReplyTo: "msg-1",
        forwardMessageId: "msg-2",
      }),
    );

    expect(result).toMatchObject({ isError: true });
    expect(errorText(result)).toContain("mutually exclusive");
    expect(provider.sendEmail).not.toHaveBeenCalled();
  });
});

describe("draft_email wiring", () => {
  it("delegates to the Draft Editor and returns its result under draft: true", async () => {
    const provider = {
      id: "outlook",
      saveDraft: vi.fn(async () => ({ id: "draft-1" })),
      readEmail: vi.fn(async () => ({
        id: "draft-1-final",
        bodyHtml: "<p>Draft body</p>",
        webUrl: "https://mail.example/draft-1-final",
      })),
    } as unknown as EmailProvider;

    const result = await registerHandler(provider, "draft_email")(
      sendEmailSchema.parse({
        account: account.email,
        to: [{ address: "recipient@example.com" }],
        subject: "Subject",
        body: "Draft body",
        include_signature: false,
        inReplyTo: "",
      }),
    );

    expect(provider.saveDraft).toHaveBeenCalledWith(
      account,
      expect.objectContaining({
        to: [{ address: "recipient@example.com" }],
        subject: "Subject",
        body: expect.stringContaining("<p>Draft body</p>"),
        isHtml: true,
        inReplyTo: "",
      }),
    );
    expect(structured(result)).toMatchObject({
      draft: true,
      id: "draft-1-final",
      webUrl: "https://mail.example/draft-1-final",
      draftMarkdown: "Draft body",
    });
  });

  it("maps a Draft Editor failure to an error result", async () => {
    const provider = {
      id: "outlook",
      saveDraft: vi.fn(async () => {
        throw new Error("draft folder unavailable");
      }),
      readEmail: vi.fn(),
    } as unknown as EmailProvider;

    const result = await registerHandler(provider, "draft_email")(
      sendEmailSchema.parse({
        account: account.email,
        to: [{ address: "recipient@example.com" }],
        subject: "Subject",
        body: "Draft body",
        include_signature: false,
        inReplyTo: "",
      }),
    );

    expect(result).toMatchObject({ isError: true });
    expect(errorText(result)).toBe("draft folder unavailable");
    expect(structured(result)).toBeUndefined();
  });
});

describe("edit_draft wiring", () => {
  it("delegates to the Draft Editor and returns its result under edited: true", async () => {
    const provider = {
      id: "outlook",
      editDraft: vi.fn(async () => ({ id: "draft-2" })),
      readEmail: vi.fn(async () => ({
        id: "draft-2",
        subject: "Updated",
        bodyHtml: "<p>Body</p>",
        attachments: [{ id: "att-1", name: "a.txt" }],
      })),
    } as unknown as EmailProvider;

    const result = await registerHandler(provider)(
      editDraftSchema.parse({
        account: account.email,
        id: "draft-1",
        subject: "Updated",
        remove_attachments: ["att-old"],
      }),
    );

    expect(provider.editDraft).toHaveBeenCalledWith(
      account,
      "draft-1",
      expect.objectContaining({ subject: "Updated", removeAttachments: ["att-old"] }),
    );
    expect(structured(result)).toMatchObject({
      edited: true,
      id: "draft-2",
      attachments: [{ id: "att-1", name: "a.txt" }],
    });
    expect(structured(result)).not.toHaveProperty("diff");
  });

  it("maps a Draft Editor failure to an error result", async () => {
    const provider = {
      id: "outlook",
      editDraft: vi.fn(async () => {
        throw new Error("draft not found: draft-1");
      }),
      readEmail: vi.fn(),
    } as unknown as EmailProvider;

    const result = await registerHandler(provider)(
      editDraftSchema.parse({ account: account.email, id: "draft-1", subject: "Updated" }),
    );

    expect(result).toMatchObject({ isError: true });
    expect(errorText(result)).toBe("draft not found: draft-1");
    expect(structured(result)).toBeUndefined();
  });
});

describe("published send_email input schema", () => {
  const base = {
    account: account.email,
    to: [{ address: "recipient@example.com" }],
    subject: "Subject",
    body: "Body",
    include_signature: false,
  };

  it("accepts message IDs and false for inReplyTo without emitting enum/const in JSON Schema, while rejecting true", () => {
    const schema = z.toJSONSchema(sendEmailSchema) as { properties?: { inReplyTo?: unknown } };
    const serialized = JSON.stringify(schema.properties?.inReplyTo);
    expect(serialized).not.toContain('"const"');
    expect(serialized).not.toContain('"enum"');
    expect(() =>
      sendEmailSchema.parse({ ...base, inReplyTo: true }),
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
    expect(sendEmailSchema.parse({ ...base, inReplyTo: "" }).inReplyTo).toBe("");
    expect(sendEmailSchema.parse({ ...base, inReplyTo: "msg-123", replyAll: true })).toMatchObject({
      inReplyTo: "msg-123",
      replyAll: true,
    });
  });

  it("maps legacy false and \"false\" reply references to an empty string", () => {
    expect(sendEmailSchema.parse({ ...base, inReplyTo: false }).inReplyTo).toBe("");
    expect(sendEmailSchema.parse({ ...base, inReplyTo: "false" }).inReplyTo).toBe("");
  });

  it("rejects true and a missing reply reference with a clear error", () => {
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
});
