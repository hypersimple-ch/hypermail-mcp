import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { AccountStore } from "../store/account-store.js";
import type { Registry } from "../providers/registry.js";
import type { ResolvedTools } from "../config.js";
import type { Logger } from "../logger.js";
import {
  composeBody,
  createDraftEditor,
  prepareAttachments,
  resolveRequiredSignature,
} from "../drafts/index.js";
import {
  ok,
  fail,
  errMsg,
  shouldRegister,
  emailReferenceOutputSchema,
} from "./shared.js";
import {
  editDraftSchema,
  type EditDraftArgs,
  sendEmailSchema,
  type SendEmailArgs,
} from "./compose-schemas.js";

export function registerComposeTools(
  server: McpServer,
  ctx: {
    store: AccountStore;
    registry: Pick<Registry, "resolveCompose">;
    tools: ResolvedTools;
    logger?: Logger;
  },
): void {
  const { registry, tools, logger } = ctx;

  // ---------- send_email ----------

  const sendEmailOutputSchema = {
    sent: z.literal(true),
    ...emailReferenceOutputSchema.shape,
  };

  if (shouldRegister("send_email", tools)) {
    server.registerTool(
      "send_email",
      {
        description:
          "Send an email from the given account in Markdown (basic HTML is allowed and sanitized). " +
          "Use a blank line between paragraphs. Applies account " +
          "style preferences and appends Gmail's signature first, falling back to the local " +
          "signature only when Gmail returns none, when `include_signature` is true. " +
          "Do not also include a signature in the body. Fails if no signature exists or lookup fails. " +
          "`inReplyTo` is required: pass a message ID to send as a reply (or reply-all) " +
          "which preserves thread history and conversation threading, or an empty string " +
          "for a new email (legacy `false` is also accepted as an empty string). " +
          "When `forwardMessageId` is set, sends as a forward of the " +
          "specified message, preserving the original content. " +
          "`inReplyTo` and `forwardMessageId` are mutually exclusive. " +
          "`subject` may be omitted for replies and forwards; it is then derived from the " +
          "referenced message (`Re: …` / `Fwd: …`). New emails still require a subject. " +
          "Returns the resulting message's shareable `webUrl` when available; " +
          "recipients must have access to the mailbox to open it.",
        inputSchema: sendEmailSchema,
        outputSchema: sendEmailOutputSchema,
      },
      async (args) => {
        const a = args as SendEmailArgs;
        const to = a.to ?? [];
        try {
          const { provider, account } = registry.resolveCompose(a.account);
          logger?.debug("compose", "start", {
            tool: "send_email",
            account: account.email,
            provider: account.provider,
            toCount: to.length,
            bccCount: a.bcc?.length ?? 0,
            hasReply: !!a.inReplyTo,
            hasForward: !!a.forwardMessageId,
            attachmentCount: a.attachments?.length ?? 0,
          });
          if (a.inReplyTo && a.forwardMessageId) {
            return fail(
              "inReplyTo and forwardMessageId are mutually exclusive — use one or the other",
            );
          }
          const signature = await resolveRequiredSignature(
            provider,
            account,
            a.include_signature,
          );
          const composed = composeBody({
            body: a.body,
            signature,
            style: account.style,
            includeSignature: a.include_signature,
          });
          logger?.debug("compose", "composed", {
            tool: "send_email",
            account: account.email,
            provider: account.provider,
            format: "markdown",
            isHtml: composed.isHtml,
            includeSignature: a.include_signature,
          });
          const processedAttachments = prepareAttachments(a.attachments);
          logger?.debug("compose", "attachmentsProcessed", {
            tool: "send_email",
            account: account.email,
            provider: account.provider,
            attachmentCount: processedAttachments?.length ?? 0,
          });
          const res = await provider.sendEmail(account, {
            to,
            cc: a.cc,
            bcc: a.bcc,
            subject: a.subject ?? "",
            body: composed.body,
            isHtml: composed.isHtml,
            inReplyTo: a.inReplyTo,
            replyAll: a.replyAll,
            forwardMessageId: a.forwardMessageId,
            attachments: processedAttachments,
          });
          logger?.debug("compose", "providerActionSuccess", {
            tool: "send_email",
            account: account.email,
            provider: account.provider,
            hasId: !!res.id,
          });
          return ok(
            { sent: true as const, ...res },
            { sent: true as const, ...res },
          );
        } catch (err) {
          logger?.debug("compose", "error", {
            tool: "send_email",
            account: a.account,
            message: errMsg(err),
          });
          return fail(errMsg(err));
        }
      },
    );
  }

  // ---------- draft_email ----------

  const draftEmailOutputSchema = {
    draft: z.literal(true),
    ...emailReferenceOutputSchema.shape,
    draftMarkdown: z.string().optional(),
    warning: z.string().optional(),
    draftReadbackError: z.string().optional(),
  };

  if (shouldRegister("draft_email", tools)) {
    server.registerTool(
      "draft_email",
      {
        description:
          "Create a draft email from the given account without sending it. " +
          "Body content should be Markdown (basic HTML is allowed and sanitized); use a blank line between paragraphs. " +
          "Works identically to send_email — when `include_signature` is true, uses Gmail's " +
          "signature first and local fallback only when Gmail returns none. Do not also include " +
          "a signature in the body; fails if no signature exists or lookup fails. Applies style " +
          "and supports replies and forwards — but saves the message to the Drafts folder " +
          "instead of sending. `inReplyTo` is required: a message ID saves the draft as a reply, " +
          "an empty string saves a new email (legacy `false` is also accepted as an empty string). " +
          "`subject` may be omitted for replies and forwards; it is then " +
          "derived from the referenced message (`Re: …` / `Fwd: …`). New emails still require " +
          "a subject. Returns the draft message ID and the draft's " +
          "Markdown body (`draftMarkdown`). Copy selections from this complete current body " +
          "or read_email in Markdown. Explicit HTML remains available through read_email(format: 'html'). Returns the " +
          "draft's shareable `webUrl` when available; recipients must have " +
          "access to the mailbox to open it.",
        inputSchema: sendEmailSchema,
        outputSchema: draftEmailOutputSchema,
      },
      async (args) => {
        const a = args as SendEmailArgs;
        try {
          const { provider, account } = registry.resolveCompose(a.account);
          const res = await createDraftEditor(provider, { logger }).createDraft(
            account,
            {
              to: a.to ?? [],
              cc: a.cc,
              bcc: a.bcc,
              subject: a.subject,
              body: a.body,
              includeSignature: a.include_signature,
              inReplyTo: a.inReplyTo,
              replyAll: a.replyAll,
              forwardMessageId: a.forwardMessageId,
              attachments: a.attachments,
            },
          );
          return ok(
            { draft: true as const, ...res },
            { draft: true as const, ...res },
          );
        } catch (err) {
          return fail(errMsg(err));
        }
      },
    );
  }

  // ---------- edit_draft ----------

  const editDraftOutputSchema = {
    edited: z.literal(true),
    ...emailReferenceOutputSchema.shape,
    diff: z.string().optional().describe("Unified patch with 3 lines of context between the pre-edit Markdown body and the verified saved body; returned when `output_format` is 'diff' (default) and the body was edited. Omitted for recipient/subject/attachment-only edits."),
    draftMarkdown: z.string().optional().describe("Updated Markdown body; returned when `output_format` is 'markdown'."),
    draftHtml: z.string().optional().describe("Updated raw HTML body; returned when `output_format` is 'html'."),
    attachments: z.array(z.object({ id: z.string(), name: z.string(), contentType: z.string().optional(), size: z.number().optional() })).optional(),
  };

  if (shouldRegister("edit_draft", tools)) {
    server.registerTool(
      "edit_draft",
      {
        description:
          "Edit an existing draft email by ID. Only the fields you provide " +
          "are updated — unmentioned fields stay unchanged. Body edits work " +
          "like an exact text edit: provide `old_text` copied from the current " +
          "draft Markdown (draftMarkdown or a complete current read_email Markdown body) and `new_text` in Markdown (basic HTML is allowed and sanitized) to replace that exact section. " +
          "Use a blank line between paragraphs. The match " +
          "must occur exactly once, and all unselected content — including " +
          "reply/forward history — is preserved. Deprecated `body` is accepted " +
          "only as an alias for `new_text` when `old_text` is also provided. " +
          "Returns the draft ID and the body change in the requested " +
          "`output_format`: `diff` (default) is a unified patch with 3 lines of context " +
          "between the pre-edit Markdown body and the verified saved body — it reflects " +
          "what the provider actually saved, and is omitted for recipient/subject/attachment-only edits. " +
          "Explicit 'markdown' returns the full saved body as `draftMarkdown`, 'html' as `draftHtml`. " +
          "`output_format` selects only the response body; edit input stays Markdown (with sanitized basic HTML). " +
          "Does not support changing `inReplyTo` or `forwardMessageId` — " +
          "those are set at creation time via `draft_email`. Returns the " +
          "draft's shareable `webUrl` when available; recipients must have " +
          "access to the mailbox to open it.",
        inputSchema: editDraftSchema,
        outputSchema: editDraftOutputSchema,
      },
      async (args) => {
        const a = args as EditDraftArgs;
        try {
          const { provider, account } = registry.resolveCompose(a.account);
          const res = await createDraftEditor(provider, { logger }).editDraft(
            account,
            {
              id: a.id,
              to: a.to,
              cc: a.cc,
              bcc: a.bcc,
              subject: a.subject,
              oldText: a.old_text,
              newText: a.new_text,
              bodyAlias: a.body,
              includeSignature: a.include_signature,
              newAttachments: a.new_attachments,
              removeAttachments: a.remove_attachments,
              outputFormat: a.output_format,
            },
          );
          return ok(
            { edited: true as const, ...res },
            { edited: true as const, ...res },
          );
        } catch (err) {
          return fail(errMsg(err));
        }
      },
    );
  }

  // ---------- send_draft ----------

  const sendDraftOutputSchema = {
    sent: z.literal(true),
    ...emailReferenceOutputSchema.shape,
  };

  if (shouldRegister("send_draft", tools)) {
    server.registerTool(
      "send_draft",
      {
        description:
          "Send an existing draft email by ID. " +
          "Use this with draft IDs returned by `draft_email` or `edit_draft`. " +
          "Returns the resulting message's shareable `webUrl` when available; " +
          "recipients must have access to the mailbox to open it.",
        inputSchema: {
          account: z.string().email(),
          id: z.string().min(1).describe("Draft message ID to send"),
        },
        outputSchema: sendDraftOutputSchema,
      },
      async (args) => {
        try {
          const { provider, account } = registry.resolveCompose(args.account);
          const res = await provider.sendDraft(account, args.id);
          const data = { sent: true as const, ...res };
          return ok(data, data);
        } catch (err) {
          return fail(errMsg(err));
        }
      },
    );
  }
}