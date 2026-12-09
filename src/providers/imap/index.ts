import type { AccountStore } from "../../store/account-store.js";
import type { Logger } from "../../logger.js";
import { noopLogger } from "../../logger.js";
import type {
  AddAccountInput,
  AddAccountResult,
  CompleteAddAccountResult,
  ProviderCapabilities,
} from "../types.js";
import { ImapClientFactory } from "./client.js";
import {
  listEmails,
  searchEmails,
  readEmail,
  readAttachment,
  listFolders,
} from "./read-ops.js";
import {
  addAccount,
  completeAddAccount,
} from "./account-ops.js";
import {
  sendEmail,
  saveDraft,
  editDraft,
  moveEmail,
  trashEmail,
  sendDraft,
  markRead,
} from "./write-ops.js";
import {
  createFolder,
  renameFolder,
  deleteFolder,
} from "./folders.js";

export function createImapProvider(
  store?: AccountStore,
  logger: Logger = noopLogger,
): ProviderCapabilities {
  const clients = new ImapClientFactory(logger);

  return {
    id: "imap",
    auth: {
      addAccount(input: AddAccountInput): Promise<AddAccountResult> {
        if (!store) throw new Error("IMAP provider requires an AccountStore");
        return addAccount(clients, store, input);
      },
      completeAddAccount(_handle: string): Promise<CompleteAddAccountResult> {
        return Promise.resolve(completeAddAccount());
      },
    },
    browse: {
      listEmails: (account, opts) => listEmails(clients, account, opts),
      searchEmails: (account, opts) => searchEmails(clients, account, opts),
      readEmail: (account, id) => readEmail(clients, account, id),
      readAttachment: (account, messageId, attachmentId) =>
        readAttachment(clients, account, messageId, attachmentId),
    },
    compose: {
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
      listFolders: (account, opts) => listFolders(clients, account, opts),
      createFolder: (account, input) => createFolder(clients, account, input),
      renameFolder: (account, folderId, newName) =>
        renameFolder(clients, account, folderId, newName),
      deleteFolder: (account, folderId) => deleteFolder(clients, account, folderId),
    },
  };
}
