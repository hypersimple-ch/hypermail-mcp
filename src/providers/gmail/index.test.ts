import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AccountRecord, AccountStore } from "../../store/account-store.js";
import { createGmailAuth } from "./auth.js";
import { GmailClientFactory } from "./client.js";

const beginAuthorizationCode = vi.fn();
const completeAuthorizationCode = vi.fn();

describe("createGmailAuth", () => {
  beforeEach(() => {
    beginAuthorizationCode.mockReset();
    completeAuthorizationCode.mockReset();
    beginAuthorizationCode.mockResolvedValue({
      userCode: "",
      verificationUri: "https://accounts.google.com/o/oauth2/v2/auth",
      message: "Authorize Gmail",
      expiresAt: "2026-07-20T21:16:54.948Z",
      state: "oauth-state",
      codeVerifier: "code-verifier",
      redirectUri: "http://127.0.0.1:33333/callback",
      scopes: ["https://www.googleapis.com/auth/gmail.modify"],
      clientId: "client-id",
      cancel: vi.fn(),
      consumeAuthorizationResponse: vi.fn(),
    });
    completeAuthorizationCode.mockResolvedValue({
      email: "Mateo.Tiedra@OrionFestival.ch",
      tokens: {
        clientId: "client-id",
        accessToken: "new-access-token",
        refreshToken: "new-refresh-token",
        expiryDate: Date.now() + 3600_000,
        scopes: ["https://www.googleapis.com/auth/gmail.modify"],
        email: "Mateo.Tiedra@OrionFestival.ch",
      },
    });
  });

  it("replaces a cached client after reauthorization persists fresh tokens", async () => {
    const store = {
      upsertAccount: vi.fn(async (account: AccountRecord) => ({
        ...account,
        email: account.email.toLowerCase(),
      })),
    } as unknown as AccountStore;
    const clients = new GmailClientFactory(store, "client-id");
    const auth = createGmailAuth({
      store,
      clients,
      clientId: "client-id",
      oauth: { begin: beginAuthorizationCode, complete: completeAuthorizationCode },
    });
    const existing: AccountRecord = {
      email: "mateo.tiedra@orionfestival.ch",
      provider: "gmail",
      displayName: "mateo.tiedra@orionfestival.ch",
      addedAt: "2026-07-20T20:00:00.000Z",
      tokens: {
        clientId: "client-id",
        accessToken: "old-access-token",
        refreshToken: "old-refresh-token",
        expiryDate: Date.now() - 3600_000,
        scopes: ["https://www.googleapis.com/auth/gmail.modify"],
        email: "mateo.tiedra@orionfestival.ch",
      },
    };
    const cached = clients.get(existing);

    const added = await auth.addAccount({ email: existing.email });
    expect(beginAuthorizationCode).toHaveBeenCalledWith(
      expect.objectContaining({ loginHint: existing.email }),
    );
    if (added.status !== "pending") throw new Error("expected pending OAuth flow");

    const result = await auth.completeAddAccount!(added.handle, {
      code: "authorization-code",
      state: "oauth-state",
    });
    if (result.status !== "ready" || !result.account) {
      throw new Error("expected ready account");
    }

    expect(clients.get(result.account)).not.toBe(cached);
  });
});
