import type { gmail_v1 } from "googleapis";
import { Buffer } from "node:buffer";

import { simpleParser, type ParsedMail } from "mailparser";
import { buildParsedDraft, matchingAttachmentIndex } from "../shared/draft-mime.js";

import type { AccountRecord } from "../../store/account-store.js";
import type {
  CreateFolderInput,
  DraftEditInput,
  DraftUpdateInput,
  EmailReference,
  FolderInfo,
  SendInput,
} from "../types.js";
import {
  GmailClientFactory,
} from "./client.js";
import {
  base64urlEncode,
  buildRawMessage,
  collectAttachmentParts,
  isGmailDraftId,
  isGmailNotFoundError,
  listGmailDrafts,
  mapFolder,
  gmailMessageWebLink,
  resolveDraftMessageId,
  resolveLabel,
  resolveLabelsForMove,
} from "./helpers.js";

/**
 * Write operations for Gmail — send, draft, move, mark, folders.
 */

export async function resolveDraftId(gmail: gmail_v1.Gmail, id: string): Promise<string> {
  if (isGmailDraftId(id)) return id;

  const drafts = await listGmailDrafts(gmail);
  const active = drafts.find((entry) => entry.id === id || entry.message?.id === id);
  if (active?.id) return active.id;

  // `id` is neither a draft container ID nor the message ID of an active draft.
  let labelIds: (string | null)[] | null | undefined;
  let threadId: string | undefined;
  try {
    const message = await gmail.users.messages.get({ userId: "me", id, format: "minimal" });
    labelIds = message.data.labelIds;
    threadId = message.data.threadId ?? undefined;
  } catch {
    throw new Error(`draft not found: ${id}`);
  }

  if (labelIds?.includes("SENT") && !labelIds.includes("DRAFT")) {
    throw new Error(`draft not found: ${id} (message was already sent)`);
  }
  if (labelIds?.includes("TRASH")) {
    throw new Error(`draft not found: ${id} (message is in Trash)`);
  }
  if (!labelIds?.includes("DRAFT")) {
    throw new Error(`draft not found: ${id} (message is not a draft)`);
  }

  const replacements = drafts.filter(
    (entry) => entry.id && threadId && entry.message?.threadId === threadId,
  );
  if (replacements.length === 1) {
    throw new Error(
      `draft message ${id} is stale; current draft ID is ${replacements[0]!.id}`,
    );
  }

  throw new Error(`draft not found: ${id}`);
}

async function prepareMessage(gmail: gmail_v1.Gmail, account: AccountRecord, msg: SendInput) {
  const referenceId = msg.forwardMessageId || msg.inReplyTo;
  if (!referenceId) return buildRawMessage(account, msg);
  let raw: string | null | undefined;
  let threadId: string | null | undefined;
  if (isGmailDraftId(referenceId)) {
    let draft;
    try {
      draft = await gmail.users.drafts.get({ userId: "me", id: referenceId, format: "raw" });
    } catch (err) {
      if (isGmailNotFoundError(err)) throw new Error(`reference message not found: ${referenceId}`);
      throw err;
    }
    raw = draft.data.message?.raw;
    threadId = draft.data.message?.threadId;
  } else {
    const response = await gmail.users.messages.get({ userId: "me", id: referenceId, format: "raw" });
    raw = response.data.raw;
    threadId = response.data.threadId;
  }
  if (!raw) throw new Error(`reference message not found: ${referenceId}`);
  const parsed = await simpleParser(Buffer.from(raw, "base64url"), { skipImageLinks: true });
  const result = await buildRawMessage(account, msg, undefined, parsed);
  return { ...result, threadId: msg.forwardMessageId ? undefined : threadId ?? undefined };
}

function messageReference(account: AccountRecord, id: string | null | undefined): EmailReference {
  if (!id) throw new Error("Gmail mutation succeeded but response has no message ID");
  return { id, ...gmailMessageWebLink(account, id) };
}

function draftReference(
  account: AccountRecord,
  draftId: string | null | undefined,
  messageId: string | null | undefined,
): EmailReference {
  if (!draftId) throw new Error("Gmail mutation succeeded but response has no draft ID");
  return { id: draftId, ...gmailMessageWebLink(account, messageId) };
}

export async function sendEmail(clients: GmailClientFactory, account: AccountRecord, msg: SendInput): Promise<EmailReference> {
  const { gmail } = clients.get(account);
  const message = await prepareMessage(gmail, account, msg);
  const response = await gmail.users.messages.send({ userId: "me", requestBody: message });
  return messageReference(account, response.data.id);
}

export async function saveDraft(clients: GmailClientFactory, account: AccountRecord, msg: SendInput): Promise<EmailReference> {
  const { gmail } = clients.get(account);
  const message = await prepareMessage(gmail, account, msg);
  const response = await gmail.users.drafts.create({ userId: "me", requestBody: { message } });
  return draftReference(account, response.data.id, response.data.message?.id);
}

export async function updateDraft(clients: GmailClientFactory, account: AccountRecord, id: string, update: DraftUpdateInput): Promise<EmailReference> {
  return editDraft(clients, account, id, update);
}

export function isTrashDestination(destinationId: string): boolean {
  const lower = destinationId.toLowerCase();
  return lower === "deleteditems" || lower === "trash";
}

export async function moveEmail(
  clients: GmailClientFactory,
  account: AccountRecord,
  id: string,
  destinationId: string,
): Promise<EmailReference> {
  if (isTrashDestination(destinationId)) {
    return trashEmail(clients, account, id);
  }

  const { gmail } = clients.get(account);
  const { addLabelIds, removeLabelIds } =
    resolveLabelsForMove(destinationId);

  if (isGmailDraftId(id)) {
    const messageId = await resolveDraftMessageId(gmail, id);
    await gmail.users.messages.modify({
      userId: "me",
      id: messageId,
      requestBody: { addLabelIds, removeLabelIds },
    });
    return draftReference(account, id, messageId);
  }

  await gmail.users.messages.modify({
    userId: "me",
    id,
    requestBody: { addLabelIds, removeLabelIds },
  });
  return { id, ...gmailMessageWebLink(account, id) };
}

export async function trashEmail(
  clients: GmailClientFactory,
  account: AccountRecord,
  id: string,
): Promise<EmailReference> {
  const { gmail } = clients.get(account);
  const messageId = isGmailDraftId(id) ? await resolveDraftMessageId(gmail, id) : id;
  const res = await gmail.users.messages.trash({
    userId: "me",
    id: messageId,
  });
  return messageReference(account, res.data.id ?? messageId);
}

export async function sendDraft(clients: GmailClientFactory, account: AccountRecord, id: string): Promise<EmailReference> {
  const { gmail } = clients.get(account);
  const draftId = await resolveDraftId(gmail, id);
  let response;
  try {
    response = await gmail.users.drafts.send({ userId: "me", requestBody: { id: draftId } });
  } catch (err) {
    if (isGmailNotFoundError(err)) throw new Error(`draft not found: ${id}`);
    throw err;
  }
  return messageReference(account, response.data.id);
}

async function attachmentParts(gmail: gmail_v1.Gmail, messageId: string) {
  const response = await gmail.users.messages.get({ userId: "me", id: messageId, format: "full" });
  return response.data.payload ? collectAttachmentParts(response.data.payload) : [];
}

async function attachmentBytes(gmail: gmail_v1.Gmail, messageId: string, attachmentId: string): Promise<Buffer> {
  const response = await gmail.users.messages.attachments.get({ userId: "me", messageId, id: attachmentId });
  if (response.data.data == null) throw new Error(`attachment data missing: ${attachmentId}`);
  return Buffer.from(response.data.data, "base64url");
}

export async function addAttachmentToDraft(clients: GmailClientFactory, account: AccountRecord, id: string, name: string, contentBytes: string, contentType = "application/octet-stream") {
  const { gmail } = clients.get(account);
  const draftId = isGmailDraftId(id) ? id : await resolveDraftId(gmail, id);
  let response;
  try {
    response = await gmail.users.drafts.get({ userId: "me", id: draftId, format: "raw" });
  } catch (err) {
    if (isGmailNotFoundError(err)) throw new Error(`draft not found: ${id}`);
    throw err;
  }
  if (!response.data.message?.raw) throw new Error(`draft not found: ${id}`);
  const parsed = await simpleParser(Buffer.from(response.data.message.raw, "base64url"), { skipImageLinks: true });
  const bytes = Buffer.from(contentBytes, "base64");
  const ordinal = parsed.attachments.filter((attachment) => attachment.filename === name && attachment.contentType === contentType && attachment.content.equals(bytes)).length;
  const added = { filename: name, content: bytes, contentType, contentDisposition: "attachment" } as typeof parsed.attachments[number];
  const raw = await buildParsedDraft(parsed, {}, [...parsed.attachments, added]);
  const updated = await gmail.users.drafts.update({ userId: "me", id: draftId, requestBody: { message: { raw: base64urlEncode(raw), threadId: response.data.message.threadId } } });
  const updatedMessageId = updated.data.message?.id;
  if (!updatedMessageId) throw new Error("Gmail mutation succeeded but response has no message ID");
  const referenceId = updated.data.id ?? draftId;
  let matching = 0;
  for (const part of await attachmentParts(gmail, updatedMessageId)) {
    if (part.filename !== name || part.mimeType !== contentType) continue;
    const id = part.body!.attachmentId!;
    if ((await attachmentBytes(gmail, updatedMessageId, id)).equals(bytes) && matching++ === ordinal) return { id: referenceId, attachment: { id, name, contentType } };
  }
  throw new Error(`Gmail draft ${referenceId} was updated but added attachment is not readable`);
}

async function removeMatchingAttachments(
  gmail: gmail_v1.Gmail,
  messageId: string,
  attachments: ParsedMail["attachments"],
  attachmentIds: string[],
): Promise<ParsedMail["attachments"]> {
  const retained = [...attachments];
  const parts = await attachmentParts(gmail, messageId);
  for (const id of new Set(attachmentIds)) {
    const part = parts.find((entry) => entry.body?.attachmentId === id);
    let bytes: Buffer;
    try {
      bytes = await attachmentBytes(gmail, messageId, id);
    } catch {
      throw new Error(`attachment not found: ${id}`);
    }
    const index = part
      ? matchingAttachmentIndex(retained, part.filename ?? undefined, part.mimeType ?? undefined, bytes)
      : retained.findIndex((attachment) => attachment.content.equals(bytes));
    if (index < 0) throw new Error(`cannot map attachment MIME part: ${id}`);
    retained.splice(index, 1);
  }
  return retained;
}

export async function editDraft(
  clients: GmailClientFactory,
  account: AccountRecord,
  id: string,
  edit: DraftEditInput,
): Promise<EmailReference> {
  const { gmail } = clients.get(account);
  const isDraftId = isGmailDraftId(id);
  const draftId = isDraftId ? id : await resolveDraftId(gmail, id);
  let response;
  try {
    response = await gmail.users.drafts.get({ userId: "me", id: draftId, format: "raw" });
  } catch (err) {
    if (isGmailNotFoundError(err)) throw new Error(`draft not found: ${id}`);
    throw err;
  }
  const currentMessageId = response.data.message?.id;
  if (!response.data.message?.raw || !currentMessageId) throw new Error(`draft not found: ${id}`);
  if (!isDraftId && currentMessageId !== id) {
    throw new Error(`draft ${id} was replaced by ${currentMessageId} (draft ID: ${draftId}); reread the draft before editing`);
  }
  const parsed = await simpleParser(Buffer.from(response.data.message.raw, "base64url"), { skipImageLinks: true });
  const retained = edit.removeAttachments?.length
    ? await removeMatchingAttachments(gmail, currentMessageId, parsed.attachments, edit.removeAttachments)
    : [...parsed.attachments];
  const added = (edit.addAttachments ?? []).map((att) => ({
    filename: att.name,
    content: Buffer.from(att.contentBytes, "base64"),
    contentType: att.contentType ?? "application/octet-stream",
    contentDisposition: "attachment",
  }) as ParsedMail["attachments"][number]);
  const raw = await buildParsedDraft(parsed, edit, [...retained, ...added]);
  const updated = await gmail.users.drafts.update({
    userId: "me",
    id: draftId,
    requestBody: {
      message: {
        raw: base64urlEncode(raw),
        threadId: response.data.message.threadId,
      },
    },
  });
  return draftReference(account, updated.data.id ?? draftId, updated.data.message?.id);
}

export async function removeAttachmentsFromDraft(clients: GmailClientFactory, account: AccountRecord, id: string, attachmentIds: string[]): Promise<EmailReference> {
  return editDraft(clients, account, id, { removeAttachments: attachmentIds });
}

export async function markRead(
  clients: GmailClientFactory,
  account: AccountRecord,
  id: string,
  isRead: boolean,
): Promise<EmailReference> {
  const { gmail } = clients.get(account);
  const isDraftId = isGmailDraftId(id);
  const messageId = isDraftId ? await resolveDraftMessageId(gmail, id) : id;
  await gmail.users.messages.modify({
    userId: "me",
    id: messageId,
    requestBody: {
      removeLabelIds: isRead ? ["UNREAD"] : undefined,
      addLabelIds: isRead ? undefined : ["UNREAD"],
    },
  });
  return isDraftId
    ? draftReference(account, id, messageId)
    : { id, ...gmailMessageWebLink(account, id) };
}

export async function createFolder(
  clients: GmailClientFactory,
  account: AccountRecord,
  input: CreateFolderInput,
): Promise<FolderInfo> {
  const { gmail } = clients.get(account);
  const created = await gmail.users.labels.create({
    userId: "me",
    requestBody: {
      name: input.displayName,
      messageListVisibility: "show",
      labelListVisibility: "labelShow",
    },
  });
  return mapFolder(created.data);
}

export async function renameFolder(
  clients: GmailClientFactory,
  account: AccountRecord,
  folderId: string,
  newName: string,
): Promise<FolderInfo> {
  const { gmail } = clients.get(account);
  const updated = await gmail.users.labels.patch({
    userId: "me",
    id: folderId,
    requestBody: { name: newName },
  });
  return mapFolder(updated.data);
}

export async function deleteFolder(
  clients: GmailClientFactory,
  account: AccountRecord,
  folderId: string,
): Promise<void> {
  const { gmail } = clients.get(account);
  await gmail.users.labels.delete({
    userId: "me",
    id: folderId,
  });
}
