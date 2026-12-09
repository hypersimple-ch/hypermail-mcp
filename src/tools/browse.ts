import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { Registry } from "../providers/registry.js";
import type { ResolvedTools } from "../config.js";
import type { AccountStore } from "../store/account-store.js";
import type { Logger } from "../logger.js";
import { selectBody } from "../html-to-markdown.js";
import { pool } from "../pool.js";
import { DEFAULT_BODY_CAP, capBody } from "./body-cap.js";
import {
  ok,
  fail,
  errMsg,
  emailAddrOutputSchema,
  emailSummaryOutputSchema,
  emailWebLinkOutputSchema,
  attachmentMetaOutputSchema,
  shouldRegister,
} from "./shared.js";
import { compareReceivedAtDesc } from "../providers/shared/sort.js";
import { registerNewEmailTool } from "./new-emails.js";

export function registerBrowseTools(
  server: McpServer,
  ctx: {
    store: AccountStore;
    registry: Registry;
    tools: ResolvedTools;
    logger?: Logger;
  },
): void {
  const { store, registry, tools, logger } = ctx;

  // ---------- email ops ----------

  const searchEmailSummaryOutputSchema = emailSummaryOutputSchema.extend({
    account: z.string(),
  });

  const searchEmailsOutputSchema = z.object({
    account: z.string(),
    count: z.number(),
    items: z.array(searchEmailSummaryOutputSchema),
    skip: z.number(),
    hasMore: z.boolean(),
    limit: z.number().describe(
      "The limit actually applied after clamping (providers cap at 100). " +
      "For all-account searches this is the per-account fetch limit (`min(skip + limit, 100)`).",
    ),
    accounts: z.array(z.string()).optional(),
    errors: z.array(z.object({ account: z.string(), message: z.string() })).optional(),
  });

  registerNewEmailTool(server, { store, registry, tools, logger });

  if (shouldRegister("search_emails", tools)) {
    const criterionSchema = z.string().trim().min(1).optional();
    const searchEmailsInputSchema = z.object({
      account: z.string().email().optional(),
      query: criterionSchema.describe("Optional free-text search query."),
      from: criterionSchema.describe("Match the sender."),
      to: criterionSchema.describe("Match a direct recipient."),
      cc: criterionSchema.describe("Match a CC or BCC recipient."),
      folder: criterionSchema.describe(
        "Optional folder name or ID. When omitted, searches all mail excluding Spam and Trash.",
      ),
      unreadOnly: z.boolean().optional().describe("Only return unread emails."),
      limit: z.number().int().positive().optional().describe(
        "Maximum number of items to return. Providers clamp to 100; the response reports the effective limit.",
      ),
      skip: z.number().int().min(0).optional(),
    });

    server.registerTool(
      "search_emails",
      {
        description:
          "List or search emails using optional free text, address, folder, and unread filters. " +
          "`cc` searches both CC and BCC, and supplied criteria combine with AND. " +
          "When `folder` is omitted, searches all mail excluding Spam and Trash. " +
          "Pass `account` to query one account, or omit it to query all registered accounts in parallel " +
          "merged by date descending. Supports pagination via `skip` and `hasMore`; " +
          "`limit` is clamped to 100 by providers and the response reports the effective `limit` applied. " +
          "Each item may include `webUrl`, a user-shareable native-client link that requires mailbox access, " +
          "or `webUrlUnavailableReason` when no link is available. " +
          "Items from Gmail and Outlook also carry `conversationId` for grouping hits by thread; IMAP omits it.",
        inputSchema: searchEmailsInputSchema,
        outputSchema: searchEmailsOutputSchema,
      },
      async (args) => {
        const skip = args.skip ?? 0;
        const limit = args.limit ?? 25;
        const searchOptions = {
          ...(args.query ? { query: args.query } : {}),
          ...(args.from ? { from: args.from } : {}),
          ...(args.to ? { to: args.to } : {}),
          ...(args.cc ? { cc: args.cc } : {}),
          ...(args.folder ? { folder: args.folder } : {}),
          ...(args.unreadOnly !== undefined ? { unreadOnly: args.unreadOnly } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
          ...(args.skip !== undefined ? { skip: args.skip } : {}),
        };

        if (args.account) {
          try {
            const { provider, account } = registry.resolveByEmail(args.account);
            const { items, hasMore, limit: effectiveLimit } = await provider.searchEmails(account, searchOptions);
            const data = {
              account: account.email,
              count: items.length,
              items: items.map((item) => ({ ...item, account: account.email })),
              skip,
              hasMore,
              limit: effectiveLimit,
              errors: [],
            };
            return ok(data, data);
          } catch (err) {
            return fail(errMsg(err));
          }
        }

        const accounts = store.listAccounts();
        if (accounts.length === 0) {
          return fail("no accounts registered. Call add_account first.");
        }

        const perAccountOptions = {
          ...searchOptions,
          skip: 0,
          limit: Math.min(skip + limit, 100),
        };

        const results = await Promise.all(
          accounts.map(async (stored) => {
            try {
              const { provider, account } = registry.resolveByEmail(stored.email);
              const { items, hasMore, limit: effectiveLimit } = await provider.searchEmails(
                account,
                perAccountOptions,
              );
              return {
                account: account.email,
                items: items.map((item) => ({ ...item, account: account.email })),
                hasMore,
                limit: effectiveLimit,
              };
            } catch (err) {
              return {
                account: stored.email,
                error: errMsg(err),
              };
            }
          }),
        );

        const sortedItems = results
          .flatMap((result) => result.items ?? [])
          .sort(compareReceivedAtDesc);
        const items = sortedItems.slice(skip, skip + limit);
        const hasMore =
          sortedItems.length > skip + limit ||
          results.some((result) => "hasMore" in result && Boolean(result.hasMore));
        const errors = results
          .filter((result): result is { account: string; error: string } =>
            "error" in result,
          )
          .map((result) => ({ account: result.account, message: result.error }));
        const effectiveLimits = results
          .map((result) => ("limit" in result ? result.limit : undefined))
          .filter((value): value is number => value !== undefined);
        const effectiveLimit = effectiveLimits.length > 0
          ? Math.max(...effectiveLimits)
          : perAccountOptions.limit;
        const data = {
          account: "all",
          accounts: accounts.map((account) => account.email),
          count: items.length,
          items,
          skip,
          hasMore,
          limit: effectiveLimit,
          errors,
        };
        return ok(data, data);
      },
    );
  }

  const readEmailItemSchema = z.object({
    id: z.string(),
    subject: z.string(),
    from: emailAddrOutputSchema.optional(),
    to: z.array(emailAddrOutputSchema).optional(),
    cc: z.array(emailAddrOutputSchema).optional(),
    bcc: z.array(emailAddrOutputSchema).optional(),
    receivedAt: z.string().optional(),
    preview: z.string().optional(),
    isRead: z.boolean().optional(),
    hasAttachments: z.boolean().optional(),
    folder: z.string().optional(),
    conversationId: z.string().optional(),
    attachments: z.array(attachmentMetaOutputSchema).optional(),
    webUrl: z.string().url().optional(),
    webUrlUnavailableReason: z.string().optional(),
    body: z.string(),
    bodyFormat: z.enum(["markdown", "html"]),
    bodyTruncated: z.boolean(),
    bodyOriginalLength: z.number(),
  });

  const readEmailErrorSchema = z.object({
    id: z.string(),
    error: z.string(),
  });

  // One merged object refined to exactly one shape: the MCP SDK's
  // output-schema normalization only accepts objects, not top-level unions.
  const readEmailOutputSchema = z
    .object({
      id: z.string().optional(),
      subject: z.string().optional(),
      from: emailAddrOutputSchema.optional(),
      to: z.array(emailAddrOutputSchema).optional(),
      cc: z.array(emailAddrOutputSchema).optional(),
      bcc: z.array(emailAddrOutputSchema).optional(),
      receivedAt: z.string().optional(),
      preview: z.string().optional(),
      isRead: z.boolean().optional(),
      hasAttachments: z.boolean().optional(),
      folder: z.string().optional(),
      conversationId: z.string().optional(),
      attachments: z.array(attachmentMetaOutputSchema).optional(),
      webUrl: z.string().url().optional(),
      webUrlUnavailableReason: z.string().optional(),
      body: z.string().optional(),
      bodyFormat: z.enum(["markdown", "html"]).optional(),
      bodyTruncated: z.boolean().optional(),
      bodyOriginalLength: z.number().optional(),
      count: z.number().int().optional(),
      results: z.array(z.union([readEmailItemSchema, readEmailErrorSchema])).optional(),
    })
    .refine(
      (v) => (v.count !== undefined && v.results !== undefined) !== (v.body !== undefined),
      { message: "response must be either a single read or a batch (count + results)" },
    );

  if (shouldRegister("read_email", tools)) {
    server.registerTool(
      "read_email",
      {
        description:
          "Fetch one email by `id`, or up to 25 by `ids` (exactly one of the two). " +
          "Body is returned as `body` with `bodyFormat` indicating the format. " +
          "Default format is 'markdown' — HTML is automatically converted to save context tokens. " +
          "Bodies are capped at 20,000 characters by default; raise or disable `bodyCap` for the complete body. " +
          "`bodyTruncated` is true only when the returned body was actually cut, and `bodyOriginalLength` " +
          "always reports the full length of the selected body. " +
          "With `ids`, the response has `count` and `results` in input order; each entry is either a " +
          "single-read-shaped item or `{ id, error }` when that message failed. " +
          "The response may include `webUrl`, a user-shareable native-client link that requires mailbox access, " +
          "`webUrlUnavailableReason` when no link is available, and `conversationId` " +
          "(Gmail thread or Outlook conversation) on providers that expose one.",
        inputSchema: z
          .object({
            account: z.string().email(),
            id: z.string().min(1).optional(),
            ids: z.array(z.string().min(1)).min(1).max(25).optional(),
            format: z
              .enum(["markdown", "html"])
              .default("markdown")
              .optional()
              .describe(
                "Output body format. 'markdown' converts HTML to Markdown (default), " +
                  "'html' returns the raw HTML. Plain-text-only messages retain their original body.",
              ),
            bodyCap: z
              .number()
              .int()
              .nonnegative()
              .default(DEFAULT_BODY_CAP)
              .optional()
              .describe(
                "Maximum characters of the selected body to return (default 20,000); " +
                  "set 0 for the complete body. Applied after the body format is selected.",
              ),
          })
          .refine((v) => (v.id !== undefined) !== (v.ids !== undefined), {
            message: "Provide exactly one of `id` or `ids`",
          }),
        outputSchema: readEmailOutputSchema,
      },
      async (args) => {
        try {
          const { provider, account } = registry.resolveByEmail(args.account);
          const format = args.format ?? "markdown";
          const readItem = async (id: string) => {
            const msg = await provider.readEmail(account, id);
            const capped = capBody(selectBody(msg, format), args.bodyCap);
            return {
              id: msg.id,
              subject: msg.subject,
              from: msg.from,
              to: msg.to,
              cc: msg.cc,
              bcc: msg.bcc,
              receivedAt: msg.receivedAt,
              preview: msg.preview,
              isRead: msg.isRead,
              hasAttachments: msg.hasAttachments,
              folder: msg.folder,
              conversationId: msg.conversationId,
              attachments: msg.attachments,
              webUrl: msg.webUrl,
              webUrlUnavailableReason: msg.webUrlUnavailableReason,
              body: capped.body,
              bodyFormat: format,
              bodyTruncated: capped.bodyTruncated,
              bodyOriginalLength: capped.bodyOriginalLength,
            };
          };
          if (args.ids) {
            const results = await pool(args.ids, 10, async (id) => {
              try {
                return await readItem(id);
              } catch (err) {
                return { id, error: errMsg(err) };
              }
            });
            const data = { count: results.length, results };
            return ok(data, data as Record<string, unknown>);
          }
          const data = await readItem(args.id!);
          return ok(data, data as Record<string, unknown>);
        } catch (err) {
          return fail(errMsg(err));
        }
      },
    );
  }

  const readAttachmentOutputSchema = emailWebLinkOutputSchema.extend({
    name: z.string(),
    contentType: z.string().optional(),
    path: z.string(),
  });

  if (shouldRegister("read_attachment", tools)) {
    server.registerTool(
      "read_attachment",
      {
        description:
          "Download an email attachment to a temporary file and return its path. " +
          "Use messageId and attachmentId from a prior read_email call. The response may include the parent " +
          "message's `webUrl`, a user-shareable native-client link that requires mailbox access, or " +
          "`webUrlUnavailableReason` when no link is available.",
        inputSchema: z.object({
          account: z.string().email(),
          messageId: z.string().min(1),
          attachmentId: z.string().min(1),
        }),
        outputSchema: readAttachmentOutputSchema,
      },
      async (args) => {
        try {
          const { provider, account } = registry.resolveByEmail(args.account);
          const res = await provider.readAttachment(
            account,
            args.messageId,
            args.attachmentId,
          );
          return ok(res, res as unknown as Record<string, unknown>);
        } catch (err) {
          return fail(errMsg(err));
        }
      },
    );
  }
}
