import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import { createPatch } from "diff";

import type { AccountRecord, AccountStore } from "../store/account-store.js";
import type { Registry } from "../providers/registry.js";
import type { AttachmentInput, EmailFull, EmailProvider, EmailReference, SendInput } from "../providers/types.js";
import type { ResolvedTools } from "../config.js";
import type { Logger } from "../logger.js";
import { selectBody } from "../html-to-markdown.js";
import { applyMarkdownDraftEdit, applyPlainTextDraftEdit } from "./markdown-draft-edit.js";
import { MIME_TYPES } from "./mime-types.js";
import {
  ok,
  fail,
  errMsg,
  composeBody,
  resolveAccountSignature,
  shouldRegister,
  emailReferenceOutputSchema,
} from "./shared.js";
import {
  type BodyEditExpectation,
  readDraftWithVerifiedBody,
} from "./edit-draft-verify.js";
import {
  editDraftSchema,
  type EditDraftArgs,
  sendEmailSchema,
  type SendEmailArgs,
} from "./compose-schemas.js";

function prepareAttachments(
  attachments: Array<{ filePath: string; name?: string }> | undefined,
): AttachmentInput[] | undefined {
  if (!attachments || attachments.length === 0) return undefined;
  return attachments.map((att) => {
    const fileData = readFileSync(att.filePath);
    const ext = extname(att.filePath).toLowerCase();
    return {
      name: att.name ?? basename(att.filePath),
      contentBytes: fileData.toString("base64"),
      contentType: MIME_TYPES[ext] ?? "application/octet-stream",
    };
  });
}

/** Body fields for the edit_draft response, selected by `output_format`. */
function draftBodyOutput(
  draft: EmailFull,
  outputFormat: "diff" | "markdown" | "html",
  preEditMarkdown: string | undefined,
): { draftHtml?: string; draftMarkdown?: string; diff?: string } {
  switch (outputFormat) {
    case "html":
      return { draftHtml: selectBody(draft, "html") };
    case "markdown":
      return { draftMarkdown: selectBody(draft, "markdown") };
    case "diff":
      if (preEditMarkdown === undefined) return {};
      return {
        diff: createPatch("draft.md", preEditMarkdown, selectBody(draft, "markdown"), undefined, undefined, { context: 3 }),
      };
  }
}

export function registerComposeTools(
  server: McpServer,
  ctx: {
    store: AccountStore;
    registry: Registry;
    tools: ResolvedTools;
    logger?: Logger;
  },
): void {
  const { store, registry, tools, logger } = ctx;

  async function handleSendOrDraft(
    args: SendEmailArgs,
    action: (
      provider: EmailProvider,
      account: AccountRecord,
      msg: SendInput,
    ) => Promise<EmailReference>,
    resultKey: string,
    toolName: string,
  ) {
    try {
      const to = args.to ?? [];
      const { provider, account } = registry.resolveByEmail(args.account);
      logger?.debug("compose", "start", {
        tool: toolName,
        account: account.email,
        provider: provider.id,
        toCount: to.length,
        bccCount: args.bcc?.length ?? 0,
        hasReply: !!args.inReplyTo,
        hasForward: !!args.forwardMessageId,
        attachmentCount: args.attachments?.length ?? 0,
      });
      const signature = args.include_signature
        ? await resolveAccountSignature(provider, account)
        : undefined;
      if (args.include_signature && !signature) {
        return fail(
          provider.id === "gmail"
            ? "include_signature is true but no Gmail signature or local fallback signature is configured. Set a signature in Gmail or use set_account_settings to configure a local fallback."
            : "include_signature is true but no signature is configured for this account. " +
              "Set up a signature first with set_account_settings.",
        );
      }
      const composed = composeBody({
        body: args.body,
        signature,
        style: account.style,
        includeSignature: args.include_signature,
      });
      logger?.debug("compose", "composed", {
        tool: toolName,
        account: account.email,
        provider: provider.id,
        format: "markdown",
        isHtml: composed.isHtml,
        includeSignature: args.include_signature,
      });
      if (args.inReplyTo && args.forwardMessageId) {
        return fail(
          "inReplyTo and forwardMessageId are mutually exclusive — use one or the other",
        );
      }

      // Process file attachments: read + encode each file
      const processedAttachments = prepareAttachments(args.attachments);
      logger?.debug("compose", "attachmentsProcessed", {
        tool: toolName,
        account: account.email,
        provider: provider.id,
        attachmentCount: processedAttachments?.length ?? 0,
      });

      const res = await action(provider, account, {
        to,
        cc: args.cc,
        bcc: args.bcc,
        subject: args.subject ?? "",
        body: composed.body,
        isHtml: composed.isHtml,
        inReplyTo: args.inReplyTo,
        replyAll: args.replyAll,
        forwardMessageId: args.forwardMessageId,
        attachments: processedAttachments,
      });
      logger?.debug("compose", "providerActionSuccess", {
        tool: toolName,
        account: account.email,
        provider: provider.id,
        hasId: !!res.id,
      });
      const result: Record<string, unknown> = { [resultKey]: true, ...res };
      if (toolName === "draft_email" && res.id) {
        try {
          const draft = await provider.readEmail(account, res.id);
          // Readback is the authoritative representation of the saved draft.
          // Its link may differ from the mutation response after provider-side moves.
          result.id = draft.id;
          delete result.webUrl;
          delete result.webUrlUnavailableReason;
          if (draft.webUrl !== undefined) result.webUrl = draft.webUrl;
          if (draft.webUrlUnavailableReason !== undefined) {
            result.webUrlUnavailableReason = draft.webUrlUnavailableReason;
          }
          result.draftMarkdown = selectBody(draft, "markdown");
          logger?.debug("compose", "draftReadbackSuccess", {
            tool: toolName,
            account: account.email,
            provider: provider.id,
            hasDraftBody: draft.bodyHtml !== undefined || draft.bodyText !== undefined,
          });
        } catch (readErr) {
          const message = errMsg(readErr);
          result.warning =
            "Draft was created, but reading it back for draftMarkdown failed. " +
            "Use read_email with the returned id to inspect it, or continue with send_draft if appropriate.";
          result.draftReadbackError = message;
          logger?.debug("compose", "draftReadbackError", {
            tool: toolName,
            account: account.email,
            provider: provider.id,
            message,
          });
        }
      }
      return ok(result, result);
    } catch (err) {
      logger?.debug("compose", "error", {
        tool: toolName,
        account: args.account,
        message: errMsg(err),
      });
      return fail(errMsg(err));
    }
  }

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
      async (args) =>
        handleSendOrDraft(
          args as SendEmailArgs,
          (p, a, m) => p.sendEmail(a, m),
          "sent",
          "send_email",
        ),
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
      async (args) =>
        handleSendOrDraft(
          args as SendEmailArgs,
          (p, a, m) => p.saveDraft(a, m),
          "draft",
          "draft_email",
        ),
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
          const { provider, account } = registry.resolveByEmail(a.account);
          const hasNewText = a.new_text !== undefined;
          const hasBodyAlias = a.body !== undefined;
          const hasOldText = a.old_text !== undefined;
          if (hasNewText && hasBodyAlias) {
            return fail("Provide only one of new_text or deprecated body, not both.");
          }
          if (hasBodyAlias && !hasOldText) {
            return fail(
              "Body-only full replacement is no longer supported. " +
                "Provide old_text copied from the current draft HTML and use body as the replacement, or use new_text.",
            );
          }
          if (hasNewText && !hasOldText) {
            return fail("new_text requires old_text so only the selected section is edited.");
          }
          if (hasOldText && !hasNewText && !hasBodyAlias) {
            return fail("old_text requires new_text with the replacement content.");
          }

          const replacementText = a.new_text ?? a.body;
          const signature = replacementText !== undefined && a.include_signature
            ? await resolveAccountSignature(provider, account)
            : undefined;
          if (replacementText !== undefined && a.include_signature && !signature) {
            return fail(
              provider.id === "gmail"
                ? "include_signature is true but no Gmail signature or local fallback signature is configured. Set a signature in Gmail or use set_account_settings to configure a local fallback."
                : "include_signature is true but no signature is configured for this account. " +
                  "Set up a signature first with set_account_settings.",
            );
          }

          let bodyPayload: string | undefined;
          let isHtmlPayload: boolean | undefined;
          let bodyExpectation: BodyEditExpectation | undefined;
          let preEditMarkdown: string | undefined;
          if (replacementText !== undefined) {
            const existing = await provider.readEmail(account, a.id);
            preEditMarkdown = selectBody(existing, "markdown");
            const options = {
              signature,
              style: account.style,
              includeSignature: !!a.include_signature,
            };
            bodyPayload = existing.bodyHtml
              ? applyMarkdownDraftEdit(existing.bodyHtml, a.old_text ?? "", replacementText, options)
              : applyPlainTextDraftEdit(existing.bodyText ?? "", a.old_text ?? "", replacementText, options);
            isHtmlPayload = true;
            bodyExpectation = {
              expectedBody: bodyPayload,
            };
          }

          const preparedAttachments = prepareAttachments(a.new_attachments);
          const hasDraftUpdate =
            a.to !== undefined ||
            a.cc !== undefined ||
            a.bcc !== undefined ||
            a.subject !== undefined ||
            bodyPayload !== undefined;
          const hasRemovals = (a.remove_attachments?.length ?? 0) > 0;
          const hasAdditions = (preparedAttachments?.length ?? 0) > 0;

          let currentId = a.id;
          let mutationReference: EmailReference = { id: currentId };
          if (provider.editDraft) {
            if (hasDraftUpdate || hasRemovals || hasAdditions) {
              mutationReference = await provider.editDraft(account, currentId, {
                to: a.to,
                cc: a.cc,
                bcc: a.bcc,
                subject: a.subject,
                body: bodyPayload,
                isHtml: isHtmlPayload,
                removeAttachments: hasRemovals ? a.remove_attachments : undefined,
                addAttachments: preparedAttachments,
              });
              currentId = mutationReference.id;
            }
          } else {
            if (hasRemovals) {
              mutationReference = await provider.removeAttachmentsFromDraft(account, currentId, a.remove_attachments!);
              currentId = mutationReference.id;
            }
            if (hasDraftUpdate) {
              const res = await provider.updateDraft(account, currentId, {
                to: a.to,
                cc: a.cc,
                bcc: a.bcc,
                subject: a.subject,
                body: bodyPayload,
                isHtml: isHtmlPayload,
              });
              currentId = res.id;
              mutationReference = res;
            }
            if (preparedAttachments) {
              for (const att of preparedAttachments) {
                const attRes = await provider.addAttachmentToDraft(
                  account,
                  currentId,
                  att.name,
                  att.contentBytes,
                  att.contentType,
                );
                currentId = attRes.id;
                mutationReference = { ...mutationReference, id: currentId };
              }
            }
          }


          let draft;
          if (bodyExpectation) {
            try {
              draft = await readDraftWithVerifiedBody(
                provider,
                account,
                currentId,
                bodyExpectation,
              );
            } catch (error) {
              throw new Error(`Draft ${currentId} was saved but reading it back failed: ${errMsg(error)}`);
            }

            if (!draft && provider.id === "outlook" && bodyPayload !== undefined) {
              const res = await provider.updateDraft(account, currentId, {
                body: bodyPayload,
                isHtml: isHtmlPayload,
              });
              currentId = res.id;
              mutationReference = res;
              draft = await readDraftWithVerifiedBody(
                provider,
                account,
                currentId,
                bodyExpectation,
              );
            }

            if (!draft) {
              return fail(
                "Draft body edit was not observable after saving. " +
                  "Retry edit_draft, or recreate the draft with draft_email before sending.",
              );
            }
          } else {
            try {
              draft = await provider.readEmail(account, currentId);
            } catch (error) {
              if (a.new_attachments?.length || a.remove_attachments?.length) {
                throw new Error(`Draft ${currentId} was changed but final attachment metadata could not be read: ${errMsg(error)}`);
              }
              // Recipient-only edits can still return their mutation reference.
              draft = undefined;
            }
          }

          const reference = draft
            ? {
                id: draft.id,
                ...(draft.webUrl !== undefined ? { webUrl: draft.webUrl } : {}),
                ...(draft.webUrlUnavailableReason !== undefined
                  ? { webUrlUnavailableReason: draft.webUrlUnavailableReason }
                  : {}),
              }
            : mutationReference;
          const outputFormat = a.output_format ?? "diff";
          const result = {
            edited: true as const,
            ...reference,
            ...(draft ? draftBodyOutput(draft, outputFormat, preEditMarkdown) : {}),
            ...(draft ? { attachments: draft.attachments } : {}),
          };
          return ok(result, result);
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
          const { provider, account } = registry.resolveByEmail(args.account);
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
