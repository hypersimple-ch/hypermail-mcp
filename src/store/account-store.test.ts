import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { createLogger } from "../logger.js";
import {
  AccountStore,
  type AccountRecord,
  type NewEmailCheckpoint,
} from "./account-store.js";

const key = Buffer.alloc(32, 7);

function account(overrides: Partial<AccountRecord> = {}): AccountRecord {
  return {
    email: "a@example.com",
    provider: "outlook",
    tokens: { initial: true },
    addedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

async function withDataDir<T>(fn: (dataDir: string) => Promise<T>): Promise<T> {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "hypermail-account-store-"));
  try {
    return await fn(dataDir);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

async function withStore<T>(fn: (store: AccountStore) => Promise<T>): Promise<T> {
  return withDataDir(async (dataDir) => {
    const store = await AccountStore.open({ dataDir, key });
    return await fn(store);
  });
}

describe("AccountStore", () => {
  it("patches settings against refreshed persisted state without overwriting other fields", async () => {
    await withDataDir(async (dataDir) => {
      const stale = await AccountStore.open({ dataDir, key });
      const original = account({
        signature: "old",
        style: { fontFamily: "serif" },
        displayName: "Original",
        newEmailCheckpoint: { receivedAt: "2026-01-02T00:00:00.000Z" },
      });
      await stale.upsertAccount(original);
      const fresh = await AccountStore.open({ dataDir, key });
      await fresh.updateTokens(original.email, { refreshed: true });
      await fresh.updateSettings(original.email, { style: { fontColor: "red" } });
      await stale.updateSettings(" A@EXAMPLE.COM ", { signature: "new" });

      const reopened = await AccountStore.open({ dataDir, key });
      expect(reopened.getAccount(original.email)).toMatchObject({
        ...original,
        tokens: { refreshed: true },
        signature: "new",
        style: { fontColor: "red" },
      });
    });
  });

  it("persists null settings removals and does not recreate a removed account", async () => {
    await withDataDir(async (dataDir) => {
      const stale = await AccountStore.open({ dataDir, key });
      await stale.upsertAccount(account({ signature: "old", style: { fontSize: "12px" } }));
      await stale.updateSettings("a@example.com", { signature: null, style: null });
      const fresh = await AccountStore.open({ dataDir, key });
      const cleared = fresh.getAccount("a@example.com")!;
      expect(cleared).not.toHaveProperty("signature");
      expect(cleared).not.toHaveProperty("style");
      await fresh.removeAccount("a@example.com");
      expect(await stale.updateSettings("a@example.com", { signature: "new" })).toBeUndefined();
      const reopened = await AccountStore.open({ dataDir, key });
      expect(reopened.getAccount("a@example.com")).toBeUndefined();
    });
  });

  it("applies concurrent token and checkpoint mutations without losing either", async () => {
    await withStore(async (store) => {
      await store.upsertAccount(account({
        newEmailCheckpoint: {
          receivedAt: "2026-01-01T00:00:00.000Z",
          deliveredIdsAtReceivedAt: ["old"],
        },
      }));

      const [updated, mutation] = await Promise.all([
        store.updateTokens("a@example.com", { refreshed: 1 }),
        store.mutateCheckpoint("a@example.com", () => ({
          next: {
            receivedAt: "2026-01-02T00:00:00.000Z",
            deliveredIdsAtReceivedAt: ["m1"],
          },
          result: "claimed",
          changed: true,
        })),
      ]);

      expect(updated?.tokens).toEqual({ refreshed: 1 });
      expect(mutation).toEqual({ found: true, result: "claimed" });
      expect(store.getAccount("a@example.com")).toMatchObject({
        tokens: { refreshed: 1 },
        newEmailCheckpoint: {
          receivedAt: "2026-01-02T00:00:00.000Z",
          deliveredIdsAtReceivedAt: ["m1"],
        },
      });
    });
  });

  it("reads the latest checkpoint under the lock for a stale store instance", async () => {
    await withDataDir(async (dataDir) => {
      const stale = await AccountStore.open({ dataDir, key });
      await stale.upsertAccount(account());
      const fresh = await AccountStore.open({ dataDir, key });

      await fresh.mutateCheckpoint("a@example.com", () => ({
        next: {
          receivedAt: "2026-01-03T00:00:00.000Z",
          deliveredIdsAtReceivedAt: ["new"],
        },
        result: undefined,
        changed: true,
      }));

      let observed: NewEmailCheckpoint | undefined;
      const outcome = await stale.mutateCheckpoint("a@example.com", (current) => {
        observed = current;
        const next = current
          ? {
              receivedAt: current.receivedAt,
              deliveredIdsAtReceivedAt: [
                ...(current.deliveredIdsAtReceivedAt ?? []),
                "stale",
              ],
            }
          : undefined;
        return {
          next,
          result: current?.deliveredIdsAtReceivedAt?.length ?? 0,
          changed: true,
        };
      });

      expect(outcome).toEqual({ found: true, result: 1 });
      expect(observed).toEqual({
        receivedAt: "2026-01-03T00:00:00.000Z",
        deliveredIdsAtReceivedAt: ["new"],
      });
      const reopened = await AccountStore.open({ dataDir, key });
      expect(reopened.getAccount("a@example.com")?.newEmailCheckpoint).toEqual({
        receivedAt: "2026-01-03T00:00:00.000Z",
        deliveredIdsAtReceivedAt: ["new", "stale"],
      });
    });
  });

  it("returns found false for checkpoint mutations on a missing account", async () => {
    await withStore(async (store) => {
      const outcome = await store.mutateCheckpoint("missing@example.com", () => ({
        next: {
          receivedAt: "2026-01-01T00:00:00.000Z",
          deliveredIdsAtReceivedAt: ["m1"],
        },
        result: "claimed",
        changed: true,
      }));

      expect(outcome).toEqual({ found: false, result: undefined });
      expect(store.listAccounts()).toEqual([]);
    });
  });

  it("surfaces the caller's mutation result and leaves state alone when unchanged", async () => {
    await withStore(async (store) => {
      const checkpoint = {
        receivedAt: "2026-01-01T00:00:00.000Z",
        deliveredIdsAtReceivedAt: ["m1"],
      };
      await store.upsertAccount(account({ newEmailCheckpoint: checkpoint }));

      const unchanged = await store.mutateCheckpoint("a@example.com", (current) => ({
        next: current,
        result: current?.deliveredIdsAtReceivedAt ?? [],
        changed: false,
      }));
      expect(unchanged).toEqual({ found: true, result: ["m1"] });
      expect(store.getAccount("a@example.com")?.newEmailCheckpoint).toEqual(checkpoint);

      const removed = await store.mutateCheckpoint("a@example.com", () => ({
        next: undefined,
        result: "removed",
        changed: true,
      }));
      expect(removed).toEqual({ found: true, result: "removed" });
      expect(store.getAccount("a@example.com")).not.toHaveProperty("newEmailCheckpoint");
    });
  });

  it("preserves an existing checkpoint when upsert omits it", async () => {
    await withStore(async (store) => {
      const checkpoint = {
        receivedAt: "2026-01-02T00:00:00.000Z",
        deliveredIdsAtReceivedAt: ["m1"],
      };
      await store.upsertAccount(account({
        displayName: "before",
        signature: "sig",
        newEmailCheckpoint: checkpoint,
      }));

      await store.upsertAccount(account({ displayName: "after" }));

      expect(store.getAccount("a@example.com")).toMatchObject({
        displayName: "after",
        newEmailCheckpoint: checkpoint,
      });
      expect(store.getAccount("a@example.com")).not.toHaveProperty("signature");
    });
  });

  it("never regresses a persisted checkpoint from a stale upsert", async () => {
    await withDataDir(async (dataDir) => {
      const base = await AccountStore.open({ dataDir, key });
      const older = {
        receivedAt: "2026-01-01T00:00:00.000Z",
        deliveredIdsAtReceivedAt: ["m1"],
      };
      await base.upsertAccount(account({ newEmailCheckpoint: older }));

      // Both instances still hold the older checkpoint in memory.
      const stale = await AccountStore.open({ dataDir, key });
      const fresh = await AccountStore.open({ dataDir, key });
      await fresh.mutateCheckpoint("a@example.com", () => ({
        next: {
          receivedAt: "2026-01-03T00:00:00.000Z",
          deliveredIdsAtReceivedAt: ["m3"],
        },
        result: undefined,
        changed: true,
      }));

      await stale.upsertAccount(account({
        displayName: "re-added",
        newEmailCheckpoint: older,
      }));

      const reopened = await AccountStore.open({ dataDir, key });
      expect(reopened.getAccount("a@example.com")).toMatchObject({
        displayName: "re-added",
        newEmailCheckpoint: {
          receivedAt: "2026-01-03T00:00:00.000Z",
          deliveredIdsAtReceivedAt: ["m3"],
        },
      });
    });
  });

  it("does not create accounts from field updates", async () => {
    await withStore(async (store) => {
      await expect(store.updateTokens("missing@example.com", { refreshed: 1 }))
        .resolves.toBeUndefined();
      await expect(store.mutateCheckpoint("missing@example.com", () => ({
        next: { receivedAt: "2026-01-01T00:00:00.000Z" },
        result: undefined,
        changed: true,
      }))).resolves.toEqual({ found: false, result: undefined });

      expect(store.listAccounts()).toEqual([]);
    });
  });

  it("keeps upsertAccount available for account creation", async () => {
    await withStore(async (store) => {
      await store.upsertAccount(account());
      await store.mutateCheckpoint("a@example.com", () => ({
        next: {
          receivedAt: "2026-01-01T00:00:00.000Z",
          deliveredIdsAtReceivedAt: ["m1"],
        },
        result: undefined,
        changed: true,
      }));
      await store.updateTokens("a@example.com", { refreshed: true });

      expect(store.getAccount("a@example.com")).toMatchObject({
        email: "a@example.com",
        provider: "outlook",
        tokens: { refreshed: true },
        newEmailCheckpoint: {
          receivedAt: "2026-01-01T00:00:00.000Z",
          deliveredIdsAtReceivedAt: ["m1"],
        },
      });
    });
  });

  it("emits debug logs for token and checkpoint writes", async () => {
    await withDataDir(async (dataDir) => {
      const lines: string[] = [];
      const logger = createLogger({ enabled: true, write: (line) => lines.push(line) });
      const store = await AccountStore.open({ dataDir, key, logger });

      await store.upsertAccount(account());
      await store.updateTokens("a@example.com", { refreshed: true });
      await store.mutateCheckpoint("a@example.com", () => ({
        next: {
          receivedAt: "2026-01-02T00:00:00.000Z",
          deliveredIdsAtReceivedAt: ["m2"],
        },
        result: ["m2"],
        changed: true,
      }));
      await store.mutateCheckpoint("missing@example.com", () => ({
        next: undefined,
        result: [],
        changed: true,
      }));

      const events = lines.map((line) =>
        (JSON.parse(line.replace(/^\[hypermail-mcp\] debug /, "")) as { event: string }).event,
      );
      expect(events).toContain("updateTokens");
      expect(events).toContain("mutateCheckpoint");
      expect(events).toContain("flush");
      expect(store.getAccount("a@example.com")?.newEmailCheckpoint).toEqual({
        receivedAt: "2026-01-02T00:00:00.000Z",
        deliveredIdsAtReceivedAt: ["m2"],
      });
    });
  });
});
