import { createPatch } from "diff";

import type { AccountRecord } from "../store/account-store.js";
import type {
  DraftEditInput,
  EmailAddress,
  EmailFull,
  EmailReference,
  SendInput,
} from "../providers/types.js";
import type { Logger } from "../logger.js";
import { selectBody } from "../html-to-markdown.js";
import { errMsg } from "../errors.js";
import {
  composeBody,
  prepareAttachments,
  resolveRequiredSignature,
} from "./compose-body.js";
import {
  applyMarkdownDraftEdit,
  applyPlainTextDraftEdit,
} from "./markdown-draft-edit.js";
import { type BodyEditExpectation, readDraftWithVerifiedBody } from "./verify.js";

/**
 * Provider capability required by the draft editor. Deliberately omits `id`:
 * every provider-specific branch in draft handling must be expressed through
 * behavior (capabilities, results), never through provider identity.
 */
export interface DraftProvider {
  readEmail(account: AccountRecord, id: string): Promise<EmailFull>;
  saveDraft(account: AccountRecord, msg: SendInput): Promise<EmailReference>;
  editDraft(
    account: AccountRecord,
    id: string,
    edit: DraftEditInput,
  ): Promise<EmailReference>;
  getSignature?(account: AccountRecord): Promise<string | undefined>;
}

export type DraftAttachmentFile = { filePath: string; name?: string };

export interface CreateDraftInput {
  to: EmailAddress[];
  cc?: EmailAddress[];
  bcc?: EmailAddress[];
  subject?: string;
  body: string;
  includeSignature: boolean;
  inReplyTo: string;
  replyAll?: boolean;
  forwardMessageId?: string;
  attachments?: DraftAttachmentFile[];
}

export interface CreateDraftResult extends EmailReference {
  draftMarkdown?: string;
  warning?: string;
  draftReadbackError?: string;
}

export type EditDraftOutputFormat = "diff" | "markdown" | "html";

export interface EditDraftRequest {
  id: string;
  to?: EmailAddress[];
  cc?: EmailAddress[];
  bcc?: EmailAddress[];
  subject?: string;
  oldText?: string;
  newText?: string;
  bodyAlias?: string;
  includeSignature?: boolean;
  newAttachments?: DraftAttachmentFile[];
  removeAttachments?: string[];
  outputFormat?: EditDraftOutputFormat;
}

export interface EditDraftResult extends EmailReference {
  diff?: string;
  draftMarkdown?: string;
  draftHtml?: string;
  attachments?: EmailFull["attachments"];
}

export interface DraftEditorOptions {
  logger?: Logger;
  verifyDelaysMs?: readonly number[];
}

export interface DraftEditor {
  createDraft(
    account: AccountRecord,
    input: CreateDraftInput,
  ): Promise<CreateDraftResult>;
  editDraft(
    account: AccountRecord,
    req: EditDraftRequest,
  ): Promise<EditDraftResult>;
}

/** Body fields for the edit_draft response, selected by `output_format`. */
function draftBodyOutput(
  draft: EmailFull,
  outputFormat: EditDraftOutputFormat,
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
        diff: createPatch(
          "draft.md",
          preEditMarkdown,
          selectBody(draft, "markdown"),
          undefined,
          undefined,
          { context: 3 },
        ),
      };
  }
}

function referenceOf(draft: EmailFull): EmailReference {
  return {
    id: draft.id,
    ...(draft.webUrl !== undefined ? { webUrl: draft.webUrl } : {}),
    ...(draft.webUrlUnavailableReason !== undefined
      ? { webUrlUnavailableReason: draft.webUrlUnavailableReason }
      : {}),
  };
}

export function createDraftEditor(
  provider: DraftProvider,
  opts?: DraftEditorOptions,
): DraftEditor {
  return {
    async createDraft(account, input) {
      opts?.logger?.debug("compose", "start", {
        tool: "draft_email",
        account: account.email,
        toCount: input.to.length,
        bccCount: input.bcc?.length ?? 0,
        hasReply: !!input.inReplyTo,
        hasForward: !!input.forwardMessageId,
        attachmentCount: input.attachments?.length ?? 0,
      });
      if (input.inReplyTo && input.forwardMessageId) {
        throw new Error(
          "inReplyTo and forwardMessageId are mutually exclusive — use one or the other",
        );
      }
      const signature = await resolveRequiredSignature(
        provider,
        account,
        input.includeSignature,
      );
      const composed = composeBody({
        body: input.body,
        signature,
        style: account.style,
        includeSignature: input.includeSignature,
      });
      opts?.logger?.debug("compose", "composed", {
        tool: "draft_email",
        account: account.email,
        format: "markdown",
        isHtml: composed.isHtml,
        includeSignature: input.includeSignature,
      });
      const processedAttachments = prepareAttachments(input.attachments);
      opts?.logger?.debug("compose", "attachmentsProcessed", {
        tool: "draft_email",
        account: account.email,
        attachmentCount: processedAttachments?.length ?? 0,
      });

      const res = await provider.saveDraft(account, {
        to: input.to,
        cc: input.cc,
        bcc: input.bcc,
        subject: input.subject ?? "",
        body: composed.body,
        isHtml: composed.isHtml,
        inReplyTo: input.inReplyTo,
        replyAll: input.replyAll,
        forwardMessageId: input.forwardMessageId,
        attachments: processedAttachments,
      });

      opts?.logger?.debug("compose", "providerActionSuccess", {
        tool: "draft_email",
        account: account.email,
        hasId: !!res.id,
      });
      if (!res.id) return { ...res };

      try {
        // Readback is the authoritative representation of the saved draft.
        // Its link may differ from the mutation response after provider-side moves.
        const draft = await provider.readEmail(account, res.id);
        opts?.logger?.debug("compose", "draftReadbackSuccess", {
          tool: "draft_email",
          account: account.email,
          hasDraftBody:
            draft.bodyHtml !== undefined || draft.bodyText !== undefined,
        });
        return {
          ...referenceOf(draft),
          draftMarkdown: selectBody(draft, "markdown"),
        };
      } catch (readErr) {
        const message = errMsg(readErr);
        opts?.logger?.debug("compose", "draftReadbackError", {
          tool: "draft_email",
          account: account.email,
          message,
        });
        return {
          ...res,
          warning:
            "Draft was created, but reading it back for draftMarkdown failed. " +
            "Use read_email with the returned id to inspect it, or continue with send_draft if appropriate.",
          draftReadbackError: message,
        };
      }
    },

    async editDraft(account, req) {
      const hasNewText = req.newText !== undefined;
      const hasBodyAlias = req.bodyAlias !== undefined;
      const hasOldText = req.oldText !== undefined;
      if (hasNewText && hasBodyAlias) {
        throw new Error(
          "Provide only one of new_text or deprecated body, not both.",
        );
      }
      if (hasBodyAlias && !hasOldText) {
        throw new Error(
          "Body-only full replacement is no longer supported. " +
            "Provide old_text copied from the current draft HTML and use body as the replacement, or use new_text.",
        );
      }
      if (hasNewText && !hasOldText) {
        throw new Error(
          "new_text requires old_text so only the selected section is edited.",
        );
      }
      if (hasOldText && !hasNewText && !hasBodyAlias) {
        throw new Error(
          "old_text requires new_text with the replacement content.",
        );
      }

      const replacementText = req.newText ?? req.bodyAlias;
      let bodyPayload: string | undefined;
      let isHtmlPayload: boolean | undefined;
      let bodyExpectation: BodyEditExpectation | undefined;
      let preEditMarkdown: string | undefined;
      if (replacementText !== undefined) {
        const signature = await resolveRequiredSignature(
          provider,
          account,
          !!req.includeSignature,
        );
        const existing = await provider.readEmail(account, req.id);
        preEditMarkdown = selectBody(existing, "markdown");
        const options = {
          signature,
          style: account.style,
          includeSignature: !!req.includeSignature,
        };
        bodyPayload = existing.bodyHtml
          ? applyMarkdownDraftEdit(
              existing.bodyHtml,
              req.oldText ?? "",
              replacementText,
              options,
            )
          : applyPlainTextDraftEdit(
              existing.bodyText ?? "",
              req.oldText ?? "",
              replacementText,
              options,
            );
        isHtmlPayload = true;
        bodyExpectation = { expectedBody: bodyPayload };
      }

      // Prepare attachments before any mutation so a missing file aborts with
      // zero provider writes.
      const preparedAttachments = prepareAttachments(req.newAttachments);
      const hasDraftUpdate =
        req.to !== undefined ||
        req.cc !== undefined ||
        req.bcc !== undefined ||
        req.subject !== undefined ||
        bodyPayload !== undefined;
      const hasRemovals = (req.removeAttachments?.length ?? 0) > 0;
      const hasAdditions = (preparedAttachments?.length ?? 0) > 0;

      let currentId = req.id;
      let mutationReference: EmailReference = { id: currentId };
      if (hasDraftUpdate || hasRemovals || hasAdditions) {
        mutationReference = await provider.editDraft(account, currentId, {
          to: req.to,
          cc: req.cc,
          bcc: req.bcc,
          subject: req.subject,
          body: bodyPayload,
          isHtml: isHtmlPayload,
          removeAttachments: hasRemovals ? req.removeAttachments : undefined,
          addAttachments: preparedAttachments,
        });
        currentId = mutationReference.id;
      }

      let draft: EmailFull | undefined;
      if (bodyExpectation) {
        try {
          draft = await readDraftWithVerifiedBody(
            provider,
            account,
            currentId,
            bodyExpectation,
            opts?.verifyDelaysMs,
          );
        } catch (error) {
          throw new Error(
            `Draft ${currentId} was saved but reading it back failed: ${errMsg(error)}`,
          );
        }
        if (!draft) {
          throw new Error(
            "Draft body edit was not observable after saving. " +
              "Retry edit_draft, or recreate the draft with draft_email before sending.",
          );
        }
      } else {
        try {
          draft = await provider.readEmail(account, currentId);
        } catch (error) {
          if (hasRemovals || hasAdditions) {
            throw new Error(
              `Draft ${currentId} was changed but final attachment metadata could not be read: ${errMsg(error)}`,
            );
          }
          // Recipient-only edits can still return their mutation reference.
          draft = undefined;
        }
      }

      const reference = draft ? referenceOf(draft) : mutationReference;
      const outputFormat = req.outputFormat ?? "diff";
      return {
        ...reference,
        ...(draft ? draftBodyOutput(draft, outputFormat, preEditMarkdown) : {}),
        ...(draft ? { attachments: draft.attachments } : {}),
      };
    },
  };
}
