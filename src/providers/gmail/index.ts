import type { AccountRecord, AccountStore } from "../../store/account-store.js";
import type { ProviderCapabilities } from "../types.js";
import { createGmailAuth } from "./auth.js";
import { GmailClientFactory } from "./client.js";
import {
  listEmails,
  searchEmails,
  readEmail,
  readAttachment,
  listFolders,
} from "./read-ops.js";
import {
  sendEmail,
  saveDraft,
  editDraft,
  moveEmail,
  trashEmail,
  sendDraft,
  markRead,
  createFolder,
  renameFolder,
  deleteFolder,
} from "./write-ops.js";

export interface GmailProviderOptions {
  store: AccountStore;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
}

export function createGmailProvider(opts: GmailProviderOptions): ProviderCapabilities {
  const clients = new GmailClientFactory(opts.store, opts.clientId, opts.clientSecret);

  return {
    id: "gmail",
    auth: createGmailAuth({
      store: opts.store,
      clients,
      clientId: opts.clientId,
      clientSecret: opts.clientSecret,
      redirectUri: opts.redirectUri,
    }),
    browse: {
      listEmails: (account, options) => listEmails(clients, account, options),
      searchEmails: (account, options) => searchEmails(clients, account, options),
      readEmail: (account, id) => readEmail(clients, account, id),
      readAttachment: (account, messageId, attachmentId) =>
        readAttachment(clients, account, messageId, attachmentId),
    },
    compose: {
      getSignature: async (account: AccountRecord) => {
        const response = await clients.get(account).gmail.users.settings.sendAs.get({
          userId: "me",
          sendAsEmail: account.email,
        });
        return response.data.signature || undefined;
      },
      sendEmail: (account, msg) => sendEmail(clients, account, msg),
      saveDraft: (account, msg) => saveDraft(clients, account, msg),
      editDraft: (account, id, edit) => editDraft(clients, account, id, edit),
      sendDraft: (account, id) => sendDraft(clients, account, id),
    },
    organize: {
      moveEmail: (account, id, destinationId) =>
        moveEmail(clients, account, id, destinationId),
      trashEmail: (account, id) => trashEmail(clients, account, id),
      markRead: (account, id, isRead) => markRead(clients, account, id, isRead),
    },
    folders: {
      listFolders: (account, options) => listFolders(clients, account, options),
      createFolder: (account, input) => createFolder(clients, account, input),
      renameFolder: (account, folderId, newName) =>
        renameFolder(clients, account, folderId, newName),
      deleteFolder: (account, folderId) => deleteFolder(clients, account, folderId),
    },
  };
}
