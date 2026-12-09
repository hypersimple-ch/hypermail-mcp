import type { AccountStore } from "../../store/account-store.js";
import type { ProviderCapabilities } from "../types.js";
import { OutlookClientFactory } from "./client.js";
import { createOutlookAuth } from "./auth.js";
import {
  editDraft,
  markRead,
  moveEmail,
  sendDraft,
  sendOrSave,
} from "./write-ops.js";
import {
  listEmails,
  readAttachment,
  readEmail,
  searchEmails,
} from "./read-ops.js";
import {
  createFolder,
  deleteFolder,
  listFolders,
  renameFolder,
} from "./folders.js";

export interface OutlookProviderOptions {
  store: AccountStore;
  clientId?: string;
  tenantId?: string;
}

export function createOutlookProvider(opts: OutlookProviderOptions): ProviderCapabilities {
  const clients = new OutlookClientFactory(opts.store, opts.clientId, opts.tenantId);

  return {
    id: "outlook",
    auth: createOutlookAuth({
      store: opts.store,
      clientId: opts.clientId,
      tenantId: opts.tenantId,
    }),
    browse: {
      listEmails: (account, options) => listEmails(clients.get(account), account, options),
      searchEmails: (account, options) => searchEmails(clients.get(account), account, options),
      readEmail: (account, id) => readEmail(clients.get(account), account, id),
      readAttachment: (account, messageId, attachmentId) =>
        readAttachment(clients.get(account), account, messageId, attachmentId),
    },
    compose: {
      sendEmail: (account, msg) => sendOrSave(clients.get(account), account, msg, "send"),
      saveDraft: (account, msg) => sendOrSave(clients.get(account), account, msg, "draft"),
      editDraft: (account, id, edit) => editDraft(clients.get(account), account, id, edit),
      sendDraft: (account, id) => sendDraft(clients.get(account), account, id),
    },
    organize: {
      moveEmail: (account, id, destinationId) =>
        moveEmail(clients.get(account), account, id, destinationId),
      trashEmail: (account, id) =>
        moveEmail(clients.get(account), account, id, "deleteditems"),
      markRead: (account, id, isRead) => markRead(clients.get(account), account, id, isRead),
    },
    folders: {
      listFolders: (account, options) => listFolders(clients.get(account), account, options),
      createFolder: (account, input) => createFolder(clients.get(account), account, input),
      renameFolder: (account, folderId, newName) =>
        renameFolder(clients.get(account), account, folderId, newName),
      deleteFolder: (account, folderId) =>
        deleteFolder(clients.get(account), account, folderId),
    },
  };
}
