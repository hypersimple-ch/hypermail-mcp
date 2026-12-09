import { z } from "zod";

import { emailAddrSchema } from "./shared.js";

export const sendEmailSchema = z
  .object({
    account: z.string().email(),
    to: z
      .array(emailAddrSchema)
      .default([])
      .describe(
        "Primary recipients. Optional when `inReplyTo` is set (defaults to the original sender, or all recipients when `replyAll` is true).",
      ),
    cc: z.array(emailAddrSchema).optional(),
  bcc: z.array(emailAddrSchema).optional(),
  subject: z
    .string()
    .optional()
    .describe(
      "Subject line. Required for new emails; optional for replies and forwards, where it is derived from the referenced message (`Re: …` / `Fwd: …`) when omitted.",
    ),
  body: z.string().describe(
    "Email content in Markdown (basic HTML is allowed and sanitized). Use a blank line between paragraphs.",
  ),
  include_signature: z
    .boolean()
    .describe(
      "Whether to append the HTML signature: Gmail first, local fallback only when Gmail returns none; other providers use local. " +
        "If true, don't include a signature in the body param to avoid double signature. " +
        "Returns an error if true but no signature is configured for this account.",
    ),
  inReplyTo: z
    .preprocess(
      (value) => (value === false || value === "false" ? "" : value),
      z.string({
        error:
          "inReplyTo is required: pass the message ID to reply to, or an empty string for a new email",
      }),
    )
    .describe(
      "Message ID to reply to. A non-empty ID sends as a threaded reply " +
        "which includes the quoted thread history automatically. " +
        "Pass an empty string for a new email (not a reply); legacy `false` " +
        "and `\"false\"` are accepted and treated the same as an empty string.",
    ),
  replyAll: z
    .boolean()
    .default(false)
    .optional()
    .describe(
      "When true and `inReplyTo` is set, reply to all recipients " +
        "instead of just the sender.",
    ),
  forwardMessageId: z
    .string()
    .optional()
    .describe(
      "Message ID to forward. When set, sends as a forward of the " +
        "specified message, preserving the original content. " +
        "Mutually exclusive with `inReplyTo`.",
    ),
  attachments: z
    .array(
      z.object({
        filePath: z.string().min(1).describe("Absolute path to a local file"),
        name: z
          .string()
          .optional()
          .describe("Attachment filename. Defaults to the file's basename."),
      }),
    )
    .optional()
    .describe(
      "File attachments to include. The server reads the files from " +
        "disk and base64-encodes them automatically.",
    ),
  })
  .superRefine((data, ctx) => {
    const isReply = typeof data.inReplyTo === "string" && data.inReplyTo.length > 0;
    if (!isReply && data.to.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: "At least one recipient in `to` is required unless replying (`inReplyTo` is set).",
      });
    }
    const isForward =
      typeof data.forwardMessageId === "string" && data.forwardMessageId.length > 0;
    if (!isReply && !isForward && !data.subject?.trim()) {
      ctx.addIssue({
        code: "custom",
        path: ["subject"],
        message:
          "subject is required unless replying (`inReplyTo` is set) or forwarding (`forwardMessageId` is set).",
      });
    }
  });

export type SendEmailArgs = z.infer<typeof sendEmailSchema>;

export const editDraftSchema = z.object({
  account: z.string().email(),
  id: z.string().min(1).describe("Draft message ID to edit"),
  to: z.array(emailAddrSchema).optional(),
  cc: z.array(emailAddrSchema).optional(),
  bcc: z.array(emailAddrSchema).optional(),
  subject: z.string().optional(),
  output_format: z
    .enum(["diff", "markdown", "html"])
    .default("diff")
    .optional()
    .describe(
      "Format of the response body only, never of the input: 'diff' (default) returns a unified patch " +
        "with 3 lines of context between the pre-edit Markdown body and the verified saved body as `diff` " +
        "(omitted for recipient/subject/attachment-only edits), 'markdown' returns the saved draft as " +
        "`draftMarkdown`, 'html' returns the raw saved HTML as `draftHtml`. " +
        "`old_text`/`new_text`/`body` are always Markdown.",
    ),
  old_text: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Exact current Markdown word, phrase or block to replace in the draft body. " +
        "Copy from draftMarkdown or a complete current read_email Markdown body, never a truncated preview. " +
        "Must match exactly once; unselected HTML is preserved. Unsafe structural selections are rejected.",
    ),
  new_text: z
    .string()
    .optional()
    .describe(
      "Replacement content for `old_text` in Markdown (basic HTML is allowed and sanitized). " +
        "Use a blank line between paragraphs. The replacement is converted to HTML " +
        "with optional `include_signature`, then inserted where `old_text` matched.",
    ),
  body: z
    .string()
    .optional()
    .describe(
      "Deprecated alias for `new_text`, in Markdown (basic HTML is allowed and sanitized). " +
        "Use a blank line between paragraphs. Body-only full replacement is " +
        "not supported; provide `old_text` with this field.",
    ),
  include_signature: z
    .boolean()
    .optional()
    .describe(
      "Whether to append the HTML signature to the replacement section: Gmail first, " +
        "local fallback only when Gmail returns none; other providers use local. If true, don't include a signature in " +
        "`new_text`/`body`. Only meaningful when replacement content is provided. " +
        "Returns an error if true but no signature is configured for this account.",
    ),
  new_attachments: z
    .array(
      z.object({
        filePath: z.string().min(1).describe("Absolute path to a local file"),
        name: z
          .string()
          .optional()
          .describe("Attachment filename. Defaults to the file's basename."),
      }),
    )
    .optional()
    .describe(
      "New file attachments to add to the draft. The server reads " +
        "the files from disk and base64-encodes them automatically.",
    ),
  remove_attachments: z
    .array(z.string().min(1))
    .optional()
    .describe("Attachment IDs to remove from the draft. Get attachment IDs from read_email."),
});

export type EditDraftArgs = z.infer<typeof editDraftSchema>;
