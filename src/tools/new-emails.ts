import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { ResolvedTools } from "../config.js";
import type { AccountRecord } from "../store/account-store.js";
import type { Logger } from "../logger.js";
import {
  createNewEmailCursor,
  type CursorStore,
  type NewEmailProvider,
} from "../new-emails/index.js";
import {
  attachmentMetaOutputSchema,
  emailAddrOutputSchema,
  emailWebLinkOutputSchema,
  errMsg,
  fail,
  ok,
  shouldRegister,
} from "./shared.js";

const DEFAULT_LIMIT = 10;

export interface NewEmailRegistry {
  resolveBrowse(email: string): { provider: NewEmailProvider; account: AccountRecord };
}

export interface NewEmailToolContext {
  store: CursorStore;
  registry: NewEmailRegistry;
  tools: ResolvedTools;
  logger?: Logger;
}

export function registerNewEmailTool(
  server: McpServer,
  ctx: NewEmailToolContext,
): void {
  const { store, registry, tools, logger } = ctx;
  if (!shouldRegister("get_new_emails", tools)) return;

  const cursor = createNewEmailCursor({
    store,
    resolveProvider: (email) => registry.resolveBrowse(email),
    logger,
  });

  const newEmailOutputSchema = emailWebLinkOutputSchema.extend({
    account: z.string(),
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
    attachments: z.array(attachmentMetaOutputSchema).optional(),
    body: z.string(),
    bodyFormat: z.literal("markdown"),
    bodyTruncated: z.boolean(),
    bodyOriginalLength: z.number(),
  });

  const outputSchema = z.object({
    count: z.number(),
    emails: z.array(newEmailOutputSchema),
    errors: z.array(z.object({ account: z.string(), message: z.string() })),
  });

  server.registerTool(
    "get_new_emails",
    {
      description:
        "Fetch a bounded batch of inbox emails not previously returned by this tool. " +
        "Agents should call this on their own schedule. Bodies are returned as markdown and may be truncated. " +
        "Each email may include `webUrl`, a user-shareable native-client link that requires mailbox access, " +
        "or `webUrlUnavailableReason` when no link is available.",
      inputSchema: z.object({
        account: z
          .string()
          .email()
          .optional()
          .describe(
            "Email account to poll. If omitted, polls all accounts with one global limit.",
          ),
        limit: z
          .number()
          .int()
          .min(0)
          .default(DEFAULT_LIMIT)
          .optional()
          .describe(
            "Maximum emails to return. Defaults to 10. Use 0 to initialize/check without fetching bodies.",
          ),
      }),
      outputSchema,
    },
    async (args) => {
      const limit = args.limit ?? DEFAULT_LIMIT;
      try {
        const data = await cursor.nextBatch({ account: args.account, limit });
        return ok(data, data);
      } catch (err) {
        return fail(errMsg(err));
      }
    },
  );
}