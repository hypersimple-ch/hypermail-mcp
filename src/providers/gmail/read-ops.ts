import { writeAttachmentFile } from "../shared/attachment-files.js";

import type { gmail_v1 } from "googleapis";

import type { AccountRecord } from "../../store/account-store.js";
import type {
  AttachmentContent,
  EmailFull,
  EmailSummary,
  FolderInfo,
  ListEmailsOptions,
  ListEmailsResult,
  ListFoldersOptions,
  SearchEmailsOptions,
  EmailAddress,
} from "../types.js";
import { pool } from "../../pool.js";
import { GmailClientFactory } from "./client.js";
import {
  withGmailQuotaRetry,
  type GmailRetryOptions,
} from "./retry.js";
import {
  clampLimit,
  collectAttachmentParts,
  findDraftIdByMessageId,
  findHeader,
  isGmailDraftId,
  isGmailNotFoundError,
  listGmailDrafts,
  mapHeaderAddr,
  mapSummary,
  mapFolder,
  gmailMessageWebLink,
  parsePayload,
  resolveGmailLabel,
  type GmailMessageListEntry,
} from "./helpers.js";

/**
 * Browse operations for Gmail — list, search, read emails, attachments,
 * and folders.
 */

const SUMMARY_FIELDS =
  "threadId,labelIds,internalDate,payload(headers,mimeType,parts(filename,mimeType,body/attachmentId,parts(filename,mimeType,body/attachmentId,parts(filename,mimeType,body/attachmentId))))";

/**
 * Read-path retry settings. Tests replace `sleep`/`random` so the backoff is
 * fast and deterministic; production uses the defaults from `retry.ts`.
 */
export const gmailReadRetryOptions: GmailRetryOptions = {};

/** Override read-path retry behavior (test seam). */
export function setGmailReadRetryOptions(
  options: Partial<GmailRetryOptions>,
): void {
  Object.assign(gmailReadRetryOptions, options);
}

/** Cheap phase-one mask: summary headers plus label/date and the top-level MIME type. */
const METADATA_FIELDS = "threadId,labelIds,internalDate,payload(headers,mimeType)";
const SUMMARY_HEADERS = ["From", "To", "Subject"];

/**
 * Whether a top-level MIME type could carry attachments: any multipart except
 * `multipart/alternative`, or a non-text non-multipart top level. Unknown MIME
 * types are confirmed too. Accepted edge: a nonstandard `multipart/alternative`
 * containing image parts is missed (never observed in live samples).
 */
function mayCarryAttachments(mimeType: string | null | undefined): boolean {
  const mime = (mimeType ?? "").toLowerCase();
  if (mime === "multipart/alternative") return false;
  const topType = mime.split("/")[0] ?? "";
  return topType !== "text";
}

type HydratedSummary = { summary: EmailSummary; isDraft: boolean };

/** Phase one: cheap metadata summary (20 quota units); attachment flag unconfirmed. */
async function fetchMetadataSummary(
  gmail: gmail_v1.Gmail,
  account: AccountRecord,
  entry: GmailMessageListEntry,
): Promise<HydratedSummary & { mimeType?: string | null }> {
  const msgId = entry.id ?? "";
  const msgRes = await withGmailQuotaRetry(
    () =>
      gmail.users.messages.get({
        userId: "me",
        id: msgId,
        format: "metadata",
        metadataHeaders: SUMMARY_HEADERS,
        fields: METADATA_FIELDS,
      }),
    gmailReadRetryOptions,
  );
  const msg = msgRes.data;
  const summary = mapSummary(account, msgId, msg.payload?.headers ?? [], {
    labelIds: msg.labelIds,
    internalDate: msg.internalDate,
    hasAttachments: false,
    threadId: msg.threadId ?? entry.threadId,
  });
  return {
    summary,
    isDraft: msg.labelIds?.includes("DRAFT") ?? false,
    mimeType: msg.payload?.mimeType,
  };
}

/** Full-format summary fetch (60 quota units) with exact attachment detection. */
async function fetchSummary(
  gmail: gmail_v1.Gmail,
  account: AccountRecord,
  entry: GmailMessageListEntry,
): Promise<HydratedSummary> {
  const msgId = entry.id ?? "";
  const msgRes = await withGmailQuotaRetry(
    () =>
      gmail.users.messages.get({
        userId: "me",
        id: msgId,
        format: "full",
        fields: SUMMARY_FIELDS,
      }),
    gmailReadRetryOptions,
  );
  const msg = msgRes.data;
  const { attachments } = parsePayload(msg.payload ?? {});
  const summary = mapSummary(account, msgId, msg.payload?.headers ?? [], {
    labelIds: msg.labelIds,
    internalDate: msg.internalDate,
    hasAttachments: attachments.length > 0,
    threadId: msg.threadId ?? entry.threadId,
  });
  return { summary, isDraft: msg.labelIds?.includes("DRAFT") ?? false };
}

/** Phase two: re-fetch with the full summary mask and compute the exact attachment flag. */
async function confirmAttachments(
  gmail: gmail_v1.Gmail,
  account: AccountRecord,
  meta: HydratedSummary,
): Promise<HydratedSummary> {
  const full = await fetchSummary(gmail, account, { id: meta.summary.id });
  return {
    summary: { ...meta.summary, hasAttachments: full.summary.hasAttachments },
    isDraft: full.isDraft,
  };
}

/** Concurrency of the hydration pool; also the size of the leading guard probe. */
const HYDRATE_CONCURRENCY = 10;

/**
 * Two-phase page hydration with a more-than-half guard.
 *
 * Phase one fetches metadata (20 quota units) for a leading probe of at most
 * one concurrency batch. MIME types are only knowable per item via
 * `messages.get`, so the probe is what makes the guard decidable before the
 * rest of the page is fetched. When more than half the probe needs confirming
 * (`> probe.length / 2`; for pages of at most one batch the probe IS the whole
 * page), phase one is skipped for the rest of the page: the rest is
 * full-fetched (60 units) directly, and only attachment-capable probe items
 * are confirmed — probe items that cannot carry attachments keep their
 * phase-one summary. The pathological 20N + 60N cost is bounded to 60N plus
 * at most one probe batch (≤ 200 units).
 *
 * Otherwise phase one completes for every page item and phase two re-fetches
 * only attachment-capable items with the full summary mask, computing
 * `hasAttachments` exactly as a full fetch does.
 */
async function hydratePage(
  gmail: gmail_v1.Gmail,
  account: AccountRecord,
  pageIds: GmailMessageListEntry[],
): Promise<HydratedSummary[]> {
  const probeIds = pageIds.slice(0, HYDRATE_CONCURRENCY);
  const probe = await pool(probeIds, HYDRATE_CONCURRENCY, (entry) =>
    fetchMetadataSummary(gmail, account, entry),
  );

  const confirmCount = probe.filter((meta) => mayCarryAttachments(meta.mimeType)).length;
  if (confirmCount > probe.length / 2) {
    // Keep phase-one summaries for probe items that cannot carry attachments;
    // confirm only the attachment-capable ones. The rest of the page skips
    // phase one entirely and is full-fetched directly.
    const confirmedProbe = await pool(probe, HYDRATE_CONCURRENCY, (meta) =>
      mayCarryAttachments(meta.mimeType)
        ? confirmAttachments(gmail, account, meta)
        : Promise.resolve({ summary: meta.summary, isDraft: meta.isDraft }),
    );
    const rest = await pool(pageIds.slice(probeIds.length), HYDRATE_CONCURRENCY, (entry) =>
      fetchSummary(gmail, account, entry),
    );
    return [...confirmedProbe, ...rest];
  }

  const rest = await pool(pageIds.slice(probeIds.length), HYDRATE_CONCURRENCY, (entry) =>
    fetchMetadataSummary(gmail, account, entry),
  );
  const metadata = [...probe, ...rest];
  return pool(metadata, HYDRATE_CONCURRENCY, (meta) =>
    mayCarryAttachments(meta.mimeType)
      ? confirmAttachments(gmail, account, meta)
      : Promise.resolve({ summary: meta.summary, isDraft: meta.isDraft }),
  );
}

export async function listEmails(
  clients: GmailClientFactory,
  account: AccountRecord,
  opts: ListEmailsOptions,
): Promise<ListEmailsResult> {
  return searchEmails(clients, account, {
    ...opts,
    folder: opts.folder ?? "inbox",
  });
}

function quoteSearchValue(value: string): string {
  return `"${value.replace(/([\\"])/g, "\\$1")}"`;
}

function buildSearchQuery(opts: SearchEmailsOptions): string | undefined {
  const parts = [opts.query];

  if (opts.unreadOnly) parts.push("is:unread");
  if (opts.from) parts.push(`from:${quoteSearchValue(opts.from)}`);
  if (opts.to) parts.push(`to:${quoteSearchValue(opts.to)}`);
  if (opts.cc) {
    const value = quoteSearchValue(opts.cc);
    parts.push(`(cc:${value} OR bcc:${value})`);
  }

  return (
    parts.filter((part): part is string => Boolean(part)).join(" ") || undefined
  );
}

/** Hydrate a draft by its stable `draft.id`, keeping `message.id` for the web link. */
async function fetchDraftSummary(
  gmail: gmail_v1.Gmail,
  account: AccountRecord,
  draft: gmail_v1.Schema$Draft,
): Promise<EmailSummary> {
  const draftId = draft.id ?? "";
  const messageId = draft.message?.id ?? undefined;

  if (messageId) {
    try {
      const msgRes = await withGmailQuotaRetry(
        () =>
          gmail.users.messages.get({
            userId: "me",
            id: messageId,
            format: "full",
            fields: SUMMARY_FIELDS,
          }),
        gmailReadRetryOptions,
      );
      const msg = msgRes.data;
      const { attachments } = parsePayload(msg.payload ?? {});
      return mapSummary(
        account,
        draftId,
        msg.payload?.headers ?? [],
        {
          labelIds: msg.labelIds,
          internalDate: msg.internalDate,
          hasAttachments: attachments.length > 0,
          threadId: msg.threadId,
        },
        msg.id ?? messageId,
      );
    } catch (err) {
      if (!isGmailNotFoundError(err)) throw err;
    }
  }

  let fallback;
  try {
    fallback = await withGmailQuotaRetry(
      () =>
        gmail.users.drafts.get({
          userId: "me",
          id: draftId,
          format: "full",
        }),
      gmailReadRetryOptions,
    );
  } catch (err) {
    if (isGmailNotFoundError(err)) throw new Error(`draft not found: ${draftId}`);
    throw err;
  }
  const msg = fallback.data.message;
  if (!msg) throw new Error(`draft not found: ${draftId}`);
  const { attachments } = parsePayload(msg.payload ?? {});
  return mapSummary(
    account,
    fallback.data.id ?? draftId,
    msg.payload?.headers ?? [],
    {
      labelIds: msg.labelIds,
      internalDate: msg.internalDate,
      hasAttachments: attachments.length > 0,
      threadId: msg.threadId,
    },
    msg.id,
  );
}

async function searchDrafts(
  gmail: gmail_v1.Gmail,
  account: AccountRecord,
  opts: { q?: string; limit: number; skip: number },
): Promise<ListEmailsResult> {
  const drafts: gmail_v1.Schema$Draft[] = [];
  let pageToken: string | undefined;

  do {
    const params: gmail_v1.Params$Resource$Users$Drafts$List = {
      userId: "me",
      maxResults: opts.limit,
    };
    if (opts.q) params.q = opts.q;
    if (pageToken) params.pageToken = pageToken;
    const res = await withGmailQuotaRetry(
      () => gmail.users.drafts.list(params),
      gmailReadRetryOptions,
    );
    drafts.push(...(res.data.drafts ?? []));
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken && drafts.length < opts.skip + opts.limit);

  const page = drafts.slice(opts.skip, opts.skip + opts.limit);
  const hasMore = opts.skip + opts.limit < drafts.length || Boolean(pageToken);

  if (page.length === 0) return { items: [], hasMore, limit: opts.limit };

  const items = await pool(page, 10, (draft) =>
    fetchDraftSummary(gmail, account, draft),
  );
  return { items, hasMore, limit: opts.limit };
}

export async function searchEmails(
  clients: GmailClientFactory,
  account: AccountRecord,
  opts: SearchEmailsOptions,
): Promise<ListEmailsResult> {
  const { gmail } = clients.get(account);
  const limit = clampLimit(opts.limit, 25, 100);
  const skip = opts.skip ?? 0;
  const q = buildSearchQuery(opts);
  const label = opts.folder
    ? (await resolveGmailLabel(gmail, opts.folder, gmailReadRetryOptions)).labelId
    : undefined;

  if (opts.folder && label === "") {
    return { items: [], hasMore: false, limit };
  }

  if (label === "DRAFT") {
    return searchDrafts(gmail, account, { q, limit, skip });
  }

  const params: gmail_v1.Params$Resource$Users$Messages$List = {
    userId: "me",
    maxResults: limit,
  };

  if (label) {
    params.labelIds = [label];
    if (label === "TRASH" || label === "SPAM") {
      params.includeSpamTrash = true;
    }
  }
  if (q) params.q = q;

  const allIds: GmailMessageListEntry[] = [];
  let pageToken: string | undefined;

  do {
    const res = await withGmailQuotaRetry(
      () =>
        gmail.users.messages.list(
          pageToken ? { ...params, pageToken } : params,
        ),
      gmailReadRetryOptions,
    );
    if (res.data.messages) allIds.push(...res.data.messages);
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken && allIds.length < skip + limit);

  const pageIds = allIds.slice(skip, skip + limit);
  const hasMore = skip + limit < allIds.length || Boolean(pageToken);

  if (pageIds.length === 0) {
    return { items: [], hasMore, limit };
  }

  const hydrated = await hydratePage(gmail, account, pageIds);

  if (!hydrated.some((item) => item.isDraft)) {
    return { items: hydrated.map((item) => item.summary), hasMore, limit };
  }

  // Drafts surfaced by a plain message search carry the ephemeral
  // `message.id`; upgrade them to the stable `draft.id` the write path expects.
  const draftIds = new Map<string, string>();
  const drafts = await withGmailQuotaRetry(
    () => listGmailDrafts(gmail),
    gmailReadRetryOptions,
  );
  for (const draft of drafts) {
    if (draft.id && draft.message?.id) draftIds.set(draft.message.id, draft.id);
  }

  const items = hydrated.map(({ summary }) => {
    const draftId = draftIds.get(summary.id);
    return draftId ? { ...summary, id: draftId } : summary;
  });

  return { items, hasMore, limit };
}

async function readDraftEmail(
  gmail: gmail_v1.Gmail,
  account: AccountRecord,
  id: string,
): Promise<EmailFull> {
  let res;
  try {
    res = await withGmailQuotaRetry(
      () => gmail.users.drafts.get({ userId: "me", id, format: "full" }),
      gmailReadRetryOptions,
    );
  } catch (err) {
    if (isGmailNotFoundError(err)) throw new Error(`draft not found: ${id}`);
    throw err;
  }
  const msg = res.data.message;
  if (!msg) throw new Error(`draft not found: ${id}`);

  const headers = msg.payload?.headers ?? [];
  const { bodyText, bodyHtml, attachments } = parsePayload(msg.payload ?? {});
  const summary = mapSummary(
    account,
    res.data.id ?? id,
    headers,
    {
      labelIds: msg.labelIds,
      internalDate: msg.internalDate,
      threadId: msg.threadId,
    },
    msg.id,
  );

  return {
    ...summary,
    cc: mapHeaderAddr(findHeader(headers, "Cc")),
    bcc: mapHeaderAddr(findHeader(headers, "Bcc")),
    bodyText,
    bodyHtml,
    attachments: attachments.length > 0 ? attachments : undefined,
    hasAttachments: attachments.length > 0,
  };
}

export async function readEmail(
  clients: GmailClientFactory,
  account: AccountRecord,
  id: string,
): Promise<EmailFull> {
  const { gmail } = clients.get(account);

  if (isGmailDraftId(id)) return readDraftEmail(gmail, account, id);

  let res;
  try {
    res = await withGmailQuotaRetry(
      () =>
        gmail.users.messages.get({
          userId: "me",
          id,
          format: "full",
        }),
      gmailReadRetryOptions,
    );
  } catch (err) {
    if (id.startsWith("FMfcgz")) {
      throw new Error(
        `Gmail web URL token (${id}) is not a Gmail API message ID; use search_emails to find the message ID.`,
      );
    }
    if (isGmailNotFoundError(err)) {
      throw new Error(
        `message not found: ${id}; it may have been deleted or the ID is stale — call search_emails for a fresh ID`,
      );
    }
    throw err;
  }

  const msg = res.data;
  if (!msg) throw new Error(`message not found: ${id}`);

  const headers = msg.payload?.headers ?? [];
  const { bodyText, bodyHtml, attachments } = parsePayload(msg.payload ?? {});

  // A draft read by its ephemeral message ID still reports the stable draft ID,
  // so the caller can pass it straight back into edit_draft/send_draft.
  const draftId = msg.labelIds?.includes("DRAFT")
    ? await withGmailQuotaRetry(
        () => findDraftIdByMessageId(gmail, id),
        gmailReadRetryOptions,
      ).catch(() => undefined)
    : undefined;

  const summary = mapSummary(
    account,
    draftId ?? id,
    headers,
    {
      labelIds: msg.labelIds,
      internalDate: msg.internalDate,
      threadId: msg.threadId,
    },
    id,
  );

  return {
    ...summary,
    cc: mapHeaderAddr(findHeader(headers, "Cc")),
    bcc: mapHeaderAddr(findHeader(headers, "Bcc")),
    bodyText,
    bodyHtml,
    attachments: attachments.length > 0 ? attachments : undefined,
    hasAttachments: attachments.length > 0,
  };
}

function isInvalidAttachmentTokenError(err: unknown): boolean {
  const candidates: unknown[] = [];
  if (err instanceof Error) candidates.push(err.message);
  else if (typeof err === "string") candidates.push(err);
  if (err && typeof err === "object") {
    const record = err as {
      message?: unknown;
      errors?: Array<{ message?: unknown }>;
      response?: {
        data?: {
          error?: {
            message?: unknown;
            errors?: Array<{ message?: unknown }>;
          };
        };
      };
    };
    candidates.push(record.message, record.response?.data?.error?.message);
    for (const item of record.errors ?? []) candidates.push(item?.message);
    for (const item of record.response?.data?.error?.errors ?? []) candidates.push(item?.message);
  }
  return candidates.some(
    (value) => typeof value === "string" && value.toLowerCase().includes("invalid attachment token"),
  );
}

export async function readAttachment(
  clients: GmailClientFactory,
  account: AccountRecord,
  id: string,
  attachmentId: string,
): Promise<AttachmentContent> {
  const { gmail } = clients.get(account);

  let messageId = id;
  let payload: gmail_v1.Schema$MessagePart | undefined;

  if (isGmailDraftId(id)) {
    let draft;
    try {
      draft = await withGmailQuotaRetry(
        () => gmail.users.drafts.get({ userId: "me", id, format: "full" }),
        gmailReadRetryOptions,
      );
    } catch (err) {
      if (isGmailNotFoundError(err)) throw new Error(`draft not found: ${id}`);
      throw err;
    }
    const draftMessageId = draft.data.message?.id;
    if (!draftMessageId) throw new Error(`draft not found: ${id}`);
    messageId = draftMessageId;
    payload = draft.data.message?.payload ?? undefined;
  } else {
    const msgRes = await withGmailQuotaRetry(
      () =>
        gmail.users.messages.get({
          userId: "me",
          id,
          format: "full",
        }),
      gmailReadRetryOptions,
    );
    payload = msgRes.data.payload ?? undefined;
  }

  const currentAttachments = payload
    ? collectAttachmentParts(payload).map((part) => ({
        id: part.body!.attachmentId!,
        name: part.filename || "attachment",
        contentType: part.mimeType ?? undefined,
      }))
    : [];
  const exactMatch = currentAttachments.find((a) => a.id === attachmentId);
  const resolved = exactMatch ?? (currentAttachments.length === 1 ? currentAttachments[0] : undefined);

  const targetId = resolved?.id ?? attachmentId;
  const name = resolved?.name ?? "attachment";
  const contentType = resolved?.contentType;

  let attRes;
  try {
    attRes = await withGmailQuotaRetry(
      () =>
        gmail.users.messages.attachments.get({
          userId: "me",
          messageId,
          id: targetId,
        }),
      gmailReadRetryOptions,
    );
  } catch (err) {
    if (!exactMatch && currentAttachments.length > 1 && isInvalidAttachmentTokenError(err)) {
      const choices = currentAttachments.map(({ name: itemName, id }) => ({ name: itemName, id }));
      throw new Error(
        `Attachment ID is stale. Retry read_attachment with one of these current attachments: ${JSON.stringify(choices)}`,
      );
    }
    throw err;
  }

  const data = attRes.data.data;
  if (data == null) throw new Error("attachment data is missing");

  const buf = Buffer.from(
    data.replace(/-/g, "+").replace(/_/g, "/"),
    "base64",
  );

  const outPath = await writeAttachmentFile(name, buf);

  return {
    name,
    contentType,
    path: outPath,
    ...gmailMessageWebLink(account, messageId),
  };
}

export async function listFolders(
  clients: GmailClientFactory,
  account: AccountRecord,
  _opts: ListFoldersOptions,
): Promise<FolderInfo[]> {
  const { gmail } = clients.get(account);
  const res = await withGmailQuotaRetry(
    () => gmail.users.labels.list({ userId: "me" }),
    gmailReadRetryOptions,
  );
  const labels = res.data.labels ?? [];
  if (!gmail.users.labels.get) {
    return labels.map(mapFolder);
  }
  const hydrated = await pool(labels, HYDRATE_CONCURRENCY, async (label) => {
    if (
      !label.id ||
      (label.messagesTotal != null && label.messagesUnread != null)
    ) {
      return label;
    }
    try {
      const detail = await withGmailQuotaRetry(
        () => gmail.users.labels.get({ userId: "me", id: label.id! }),
        gmailReadRetryOptions,
      );
      return detail.data ?? label;
    } catch (err) {
      if (isGmailNotFoundError(err)) return label;
      throw err;
    }
  });
  return hydrated.map(mapFolder);
}
