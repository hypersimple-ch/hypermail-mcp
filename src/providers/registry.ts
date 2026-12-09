import type { AccountStore, AccountRecord } from "../store/account-store.js";
import type {
  AuthCapability,
  BrowseCapability,
  ComposeCapability,
  ComposeWithReadCapability,
  FoldersCapability,
  OrganizeCapability,
  ProviderCapabilities,
  ProviderId,
} from "./types.js";
import type { ProvidersConfig } from "../config.js";
import type { Logger } from "../logger.js";
import { createOutlookProvider } from "./outlook/index.js";
import { createImapProvider } from "./imap/index.js";
import { createGmailProvider } from "./gmail/index.js";

export interface Registry {
  auth(id: ProviderId): AuthCapability;
  compose(id: ProviderId): ComposeCapability;
  resolveBrowse(email: string): { provider: BrowseCapability; account: AccountRecord };
  resolveCompose(email: string): { provider: ComposeWithReadCapability; account: AccountRecord };
  resolveOrganize(email: string): { provider: OrganizeCapability; account: AccountRecord };
  resolveFolders(email: string): { provider: FoldersCapability; account: AccountRecord };
}

export interface BuildRegistryOptions {
  store: AccountStore;
  providers?: ProvidersConfig;
  logger?: Logger;
}

export function buildRegistry(opts: BuildRegistryOptions): Registry {
  const outlookCfg = opts.providers?.outlook;
  const providers = new Map<ProviderId, ProviderCapabilities>();
  providers.set("outlook", createOutlookProvider({
    store: opts.store,
    clientId: outlookCfg?.clientId,
    tenantId: outlookCfg?.tenantId,
  }));
  providers.set("imap", createImapProvider(opts.store, opts.logger));
  const gmailCfg = opts.providers?.gmail;
  providers.set("gmail", createGmailProvider({
    store: opts.store,
    clientId: gmailCfg?.clientId,
    clientSecret: gmailCfg?.clientSecret,
    redirectUri: gmailCfg?.redirectUri,
  }));

  const composeWithRead = new Map<ProviderId, ComposeWithReadCapability>();
  for (const [id, p] of providers) {
    composeWithRead.set(id, { ...p.compose, readEmail: p.browse.readEmail });
  }

  function capabilities(id: ProviderId): ProviderCapabilities {
    const p = providers.get(id);
    if (!p) throw new Error(`unknown provider: ${id}`);
    return p;
  }

  function accountFor(email: string): AccountRecord {
    const account = opts.store.getAccount(email);
    if (!account) {
      throw new Error(
        `no account registered for "${email}". Call add_account first.`,
      );
    }
    return account;
  }

  function composedWithRead(id: ProviderId): ComposeWithReadCapability {
    const p = composeWithRead.get(id);
    if (!p) throw new Error(`unknown provider: ${id}`);
    return p;
  }

  return {
    auth: (id) => capabilities(id).auth,
    compose: (id) => capabilities(id).compose,
    resolveBrowse: (email) => {
      const account = accountFor(email);
      return { provider: capabilities(account.provider).browse, account };
    },
    resolveCompose: (email) => {
      const account = accountFor(email);
      return { provider: composedWithRead(account.provider), account };
    },
    resolveOrganize: (email) => {
      const account = accountFor(email);
      return { provider: capabilities(account.provider).organize, account };
    },
    resolveFolders: (email) => {
      const account = accountFor(email);
      return { provider: capabilities(account.provider).folders, account };
    },
  };
}
