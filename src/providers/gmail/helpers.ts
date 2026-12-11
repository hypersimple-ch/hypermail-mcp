import type { ParsedMail } from "mailparser";
import type { SendMailOptions } from "nodemailer";
import { applyParsedReference } from "../shared/reference-message.js";
import type { gmail_v1 } from "googleapis";
import MailComposer from "nodemailer/lib/mail-composer/index.js";

import { parseInlineImages } from "../shared/inline-images.js";

import type { AccountRecord } from "../../store/account-store.js";
import type {
  AttachmentContent,
  EmailAddress,
  EmailFull,
  EmailSummary,
  FolderInfo,
  EmailWebLinkFields,
  SendInput,
} from "../types.js";
import { withGmailQuotaRetry, type GmailRetryOptions } from "./retry.js";

// ── well-known folder ↔ Gmail label mapping ──

/** Map a well-known folder name to its Gmail system-label id. */
const WELL_KNOWN_TO_LABEL: Record<string, string> = {
  inbox: "INBOX",
  sentitems: "SENT",
  sent: "SENT",
  drafts: "DRAFT",
  draft: "DRAFT",
  deleteditems: "TRASH",
  trash: "TRASH",
  junkemail: "SPAM",
  spam: "SPAM",
  outbox: "", // Gmail has no outbox; sendEmail handles this.
};

export const KNOWN_SYSTEM_LABEL_IDS = new Set([
  "INBOX",
  "SENT",
  "DRAFT",
  "TRASH",
  "SPAM",
  "UNREAD",
  "STARRED",
  "IMPORTANT",
  "CHAT",
  "CATEGORY_PERSONAL",
  "CATEGORY_SOCIAL",
  "CATEGORY_PROMOTIONS",
  "CATEGORY_UPDATES",
  "CATEGORY_FORUMS",
]);

const FOLDER_SYSTEM_LABELS = new Set(["INBOX", "SPAM"]);

function normalizeLabelName(value: string): string {
  return value
    .trim()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
}

function isUserLabel(label: gmail_v1.Schema$Label): boolean {
  if (label.type) return label.type === "user";
  return (
    Boolean(label.id) &&
    !KNOWN_SYSTEM_LABEL_IDS.has(label.id!) &&
    !label.id!.startsWith("CATEGORY_")
  );
}

async function fetchGmailLabels(
  gmail: gmail_v1.Gmail,
  retryOptions?: GmailRetryOptions,
): Promise<gmail_v1.Schema$Label[]> {
  const call = () => gmail.users.labels.list({ userId: "me" });
  const res = retryOptions
    ? await withGmailQuotaRetry(call, retryOptions)
    : await call();
  return res.data.labels ?? [];
}

/** List all user-created label IDs in the mailbox. */
export async function listGmailUserLabelIds(
  gmail: gmail_v1.Gmail,
  retryOptions?: GmailRetryOptions,
): Promise<Set<string>> {
  if (!gmail.users.labels?.list) return new Set();
  const labels = await fetchGmailLabels(gmail, retryOptions);
  return new Set(labels.filter(isUserLabel).map((l) => l.id!));
}

export function resolveLabel(wellKnownOrId: string): string {
  const lower = wellKnownOrId.toLowerCase();
  return WELL_KNOWN_TO_LABEL[lower] ?? wellKnownOrId;
}

/**
 * Resolve a folder name or label ID to a Gmail label ID, matching well-known
 * names, system label IDs, and custom label IDs or display names.
 */
export async function resolveGmailLabel(
  gmail: gmail_v1.Gmail,
  folderOrLabelId: string,
  retryOptions?: GmailRetryOptions,
): Promise<{ labelId: string; userLabelIds?: Set<string> }> {
  const trimmed = folderOrLabelId.trim();
  const lower = trimmed.toLowerCase();

  if (Object.prototype.hasOwnProperty.call(WELL_KNOWN_TO_LABEL, lower)) {
    return { labelId: WELL_KNOWN_TO_LABEL[lower]! };
  }
  if (KNOWN_SYSTEM_LABEL_IDS.has(trimmed)) {
    return { labelId: trimmed };
  }
  if (!gmail.users.labels?.list) {
    return { labelId: trimmed };
  }

  const labels = await fetchGmailLabels(gmail, retryOptions);
  const userLabelIds = new Set(labels.filter(isUserLabel).map((l) => l.id!));
  const normalized = normalizeLabelName(trimmed);
  const match =
    labels.find((l) => l.id === trimmed) ??
    labels.find((l) => l.name === trimmed) ??
    labels.find((l) => l.name?.trim().toLowerCase() === lower) ??
    labels.find((l) => l.name && normalizeLabelName(l.name) === normalized);

  if (match?.id) {
    return { labelId: match.id, userLabelIds };
  }

  throw new Error(`Gmail label not found: ${folderOrLabelId}`);
}

/**
 * For "archive" we must *remove* the INBOX label rather than add a
 * destination. Other destinations add the target label and strip folder-like
 * source labels (INBOX, SPAM, and any other user labels) while preserving
 * non-folder system labels such as UNREAD, STARRED, IMPORTANT, and SENT.
 */
export function resolveLabelsForMove(
  destinationId: string,
  currentLabelIds?: readonly string[],
  userLabelIds?: ReadonlySet<string>,
): { addLabelIds: string[]; removeLabelIds: string[] } {
  if (destinationId.trim().toLowerCase() === "archive") {
    return { addLabelIds: [], removeLabelIds: ["INBOX"] };
  }
  const dest = resolveLabel(destinationId);
  const remove = new Set<string>();
  for (const label of FOLDER_SYSTEM_LABELS) {
    if (label !== dest) remove.add(label);
  }
  if (currentLabelIds && userLabelIds) {
    for (const label of currentLabelIds) {
      if (label !== dest && userLabelIds.has(label)) {
        remove.add(label);
      }
    }
  }
  return { addLabelIds: [dest], removeLabelIds: [...remove] };
}

// ── map Gmail API responses to shared types ──

export interface GmailMessageListEntry {
  id?: string | null;
  threadId?: string | null;
}

export function mapHeaderAddr(
  raw: string | null | undefined,
): EmailAddress[] {
  if (!raw) return [];
  const addrs = raw.split(",");
  return addrs.map((a) => {
    const trimmed = a.trim();
    const match = trimmed.match(/^(.+?)\s*<(.+@.+)>$/);
    if (match) return { name: match[1]!.trim(), address: match[2]! };
    return { address: trimmed };
  });
}

type GmailMessage = gmail_v1.Schema$Message;
type GmailMessagePart = gmail_v1.Schema$MessagePart;

export function findHeader(
  headers: GmailMessagePart["headers"],
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const h = headers.find(
    (h) => h.name?.toLowerCase() === name.toLowerCase(),
  );
  return h?.value ?? undefined;
}

/** Decode Gmail's base64url-encoded body part into a UTF-8 string. */
export function decodeBody(body: gmail_v1.Schema$MessagePartBody): string {
  if (!body?.data) return "";
  return Buffer.from(
    body.data.replace(/-/g, "+").replace(/_/g, "/"),
    "base64",
  ).toString("utf-8");
}

interface ParsedPayload {
  bodyText?: string;
  bodyHtml?: string;
  attachments: NonNullable<EmailFull["attachments"]>;
}

/** Walk the MIME part tree to extract text, HTML, and attachments. */
export function parsePayload(
  payload: GmailMessagePart,
  prefix = "",
): ParsedPayload {
  let bodyText: string | undefined;
  let bodyHtml: string | undefined;
  const attachments: NonNullable<EmailFull["attachments"]> = [];

  function walk(part: GmailMessagePart, partPrefix: string): void {
    const mime = part.mimeType ?? "";

    if (mime === "text/plain" && bodyText === undefined) {
      bodyText = decodeBody(part.body ?? {});
      return;
    }
    if (mime === "text/html" && bodyHtml === undefined) {
      bodyHtml = decodeBody(part.body ?? {});
      return;
    }

    if (part.parts) {
      for (let i = 0; i < part.parts.length; i++) {
        walk(part.parts[i]!, (partPrefix ? `${partPrefix}.` : "") + String(i));
      }
      return;
    }

    const topType = mime.split("/")[0] ?? "";
    const hasFilename = !!part.filename || !!part.body?.attachmentId;
    const isAttachment =
      hasFilename ||
      (!!mime && topType !== "text" && topType !== "multipart");

    if (isAttachment && part.body?.attachmentId) {
      attachments.push({
        id: part.body.attachmentId,
        name: part.filename ?? part.partId ?? "attachment",
        contentType: mime || undefined,
        size: part.body.size != null ? Number(part.body.size) : undefined,
      });
    }
  }

  walk(payload, prefix);
  return { bodyText, bodyHtml, attachments };
}

/** Recursively collect every MIME part with an attachmentId. */
export function collectAttachmentParts(
  payload: GmailMessagePart,
): GmailMessagePart[] {
  const parts: GmailMessagePart[] = [];
  const visit = (part: GmailMessagePart) => {
    if (part.body?.attachmentId) parts.push(part);
    for (const child of part.parts ?? []) visit(child);
  };
  visit(payload);
  return parts;
}

/** Build a native Gmail link for a Gmail message ID in this account. */
export function gmailMessageWebLink(
  account: AccountRecord,
  messageId: string | null | undefined,
): EmailWebLinkFields {
  if (!messageId) {
    return {
      webUrlUnavailableReason:
        "Gmail did not return a usable resulting message ID for a native web link.",
    };
  }

  return {
    webUrl: `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(account.email)}#all/${messageId}`,
  };
}

// ── Gmail draft identity ──

/**
 * Gmail drafts carry a stable container ID (`r-<digits>`) that survives
 * `drafts.update`, while `message.id` rotates on every update and on Gmail
 * web/mobile auto-save. Draft IDs never collide with hex message IDs or
 * `FMfcgz…` web tokens.
 */
export function isGmailDraftId(id: string): boolean {
  return /^r-?\d+$/.test(id);
}

/** Detect a Gmail API 404 across the shapes googleapis throws. */
export function isGmailNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const record = err as {
    code?: unknown;
    status?: unknown;
    response?: { status?: unknown; data?: { error?: { code?: unknown } } };
  };
  return (
    record.code === 404 ||
    record.status === 404 ||
    record.response?.status === 404 ||
    record.response?.data?.error?.code === 404
  );
}

/** List every draft in the mailbox, following pagination. */
export async function listGmailDrafts(
  gmail: gmail_v1.Gmail,
): Promise<gmail_v1.Schema$Draft[]> {
  const drafts: gmail_v1.Schema$Draft[] = [];
  let pageToken: string | undefined;
  do {
    const response = await gmail.users.drafts.list({ userId: "me", pageToken });
    drafts.push(...(response.data.drafts ?? []));
    pageToken = response.data.nextPageToken ?? undefined;
  } while (pageToken);
  return drafts;
}

/** Find the stable `draft.id` that currently owns an ephemeral `message.id`. */
export async function findDraftIdByMessageId(
  gmail: gmail_v1.Gmail,
  messageId: string,
): Promise<string | undefined> {
  let pageToken: string | undefined;
  do {
    const response = await gmail.users.drafts.list({ userId: "me", pageToken });
    const match = response.data.drafts?.find(
      (entry) => entry.message?.id === messageId,
    );
    if (match?.id) return match.id;
    pageToken = response.data.nextPageToken ?? undefined;
  } while (pageToken);
  return undefined;
}

/** Resolve the current ephemeral `message.id` behind a stable `draft.id`. */
export async function resolveDraftMessageId(
  gmail: gmail_v1.Gmail,
  draftId: string,
): Promise<string> {
  let messageId: string | null | undefined;
  try {
    const response = await gmail.users.drafts.get({
      userId: "me",
      id: draftId,
      format: "minimal",
    });
    messageId = response.data.message?.id;
  } catch (err) {
    if (isGmailNotFoundError(err)) throw new Error(`draft not found: ${draftId}`);
    throw err;
  }
  if (!messageId) throw new Error(`draft not found: ${draftId}`);
  return messageId;
}

export function mapSummary(
  account: AccountRecord,
  id: string,
  headers: GmailMessagePart["headers"],
  flags: {
    labelIds?: (string | null)[] | null;
    internalDate?: string | null;
    hasAttachments?: boolean;
    threadId?: string | null;
  },
  webLinkMessageId: string | null | undefined = id,
): EmailSummary {
  return {
    id,
    ...gmailMessageWebLink(account, webLinkMessageId),
    subject: findHeader(headers, "Subject") ?? "",
    from: mapHeaderAddr(findHeader(headers, "From"))[0],
    to: mapHeaderAddr(findHeader(headers, "To")),
    receivedAt: flags.internalDate
      ? new Date(Number(flags.internalDate)).toISOString()
      : undefined,
    preview: undefined,
    isRead: !(flags.labelIds?.includes("UNREAD") ?? false),
    hasAttachments: flags.hasAttachments ?? false,
    conversationId: flags.threadId ?? undefined,
  };
}

export function mapFolder(label: gmail_v1.Schema$Label): FolderInfo {
  return {
    id: label.id ?? "",
    displayName: label.name ?? "",
    parentFolderId: undefined,
    childFolderCount: 0,
    totalItemCount: label.messagesTotal ?? 0,
    unreadItemCount: label.messagesUnread ?? 0,
  };
}

// ── limit clamping ──

export function clampLimit(
  v: number | undefined,
  dflt: number,
  max: number,
): number {
  if (!v || v <= 0) return dflt;
  return Math.min(v, max);
}

// ── RFC 2822 message building (reuses nodemailer) ──

export function base64urlEncode(buf: Buffer): string {
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/**
 * Build a raw RFC 2822 message string from send/draft input.
 * Uses nodemailer's MailComposer for MIME construction, then
 * base64url-encodes the result for the Gmail API `raw` field.
 */
export async function buildRawMessage(
  account: AccountRecord,
  msg: SendInput,
  messageId?: string,
  reference?: ParsedMail,
): Promise<{ raw: string; threadId?: string }> {
  const { body: transformed, images } = parseInlineImages(msg.body);

  const mailOptions: SendMailOptions = {
    from: { name: account.displayName ?? "", address: account.email },
    to: msg.to.map((address) => ({ ...address, name: address.name ?? "" })),
    subject: msg.subject,
    attachDataUrls: true,
  };

  if (msg.isHtml) {
    mailOptions.html = transformed;
  } else {
    mailOptions.text = transformed;
  }

  if (msg.cc && msg.cc.length > 0) {
    mailOptions.cc = msg.cc.map((address) => ({ ...address, name: address.name ?? "" }));
  }
  if (msg.bcc && msg.bcc.length > 0) {
    mailOptions.bcc = msg.bcc.map((address) => ({ ...address, name: address.name ?? "" }));
  }

  if (images.length > 0) {
    mailOptions.attachments = images.map((img) => ({
      filename: img.filename,
      content: Buffer.from(img.contentBytes, "base64"),
      contentType: img.contentType,
      cid: img.cid,
    }));
  }

  // Add file attachments from msg.attachments
  if (msg.attachments && msg.attachments.length > 0) {
    const fileAttachments = msg.attachments.map((att) => ({
      filename: att.name,
      content: Buffer.from(att.contentBytes, "base64"),
      contentType: att.contentType,
    }));
    mailOptions.attachments = [
      ...(mailOptions.attachments ?? []),
      ...fileAttachments,
    ];
  }

  if (messageId) {
    mailOptions.messageId = messageId;
  }

  if (reference) applyParsedReference(mailOptions, reference, msg, account.email);
  const compiled = new MailComposer(mailOptions).compile();
  compiled.keepBcc = true;
  const raw = await new Promise<Buffer>((resolve, reject) => {
    compiled.build((error: Error | null, bytes: Buffer) => error ? reject(error) : resolve(bytes));
  });

  return { raw: base64urlEncode(raw) };
}
