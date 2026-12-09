import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { AccountRecord } from "../store/account-store.js";
import type {
  DraftEditInput,
  EmailAddress,
  EmailFull,
  SendInput,
} from "../providers/types.js";
import {
  createDraftEditor,
  type CreateDraftInput,
  type DraftProvider,
} from "./index.js";

type StoredAttachment = NonNullable<EmailFull["attachments"]>[number];

export interface StoredDraft {
  id: string;
  subject: string;
  to: EmailAddress[];
  cc?: EmailAddress[];
  bcc?: EmailAddress[];
  bodyHtml?: string;
  bodyText?: string;
  attachments: StoredAttachment[];
  webUrl?: string;
  webUrlUnavailableReason?: string;
}

type SeedDraft = Partial<StoredDraft> & { id: string };

/** How the fake exposes provider-native signature support. */
type SignatureCapability =
  | { kind: "absent" }
  | { kind: "undefined" }
  | { kind: "value"; value: string }
  | { kind: "error"; error: Error };

interface FakeOptions {
  signature?: SignatureCapability;
  /** Readbacks after a mutation return the pre-mutation body this many times. */
  staleReadsRemaining?: number;
  /** Transport failure on reads that follow a mutation. */
  readError?: Error;
  /** Draft ID returned by `editDraft`; reads then resolve under the new ID. */
  idRotation?: string;
  /** Link returned by `saveDraft` / `editDraft`, distinct from the readback link. */
  mutationWebUrl?: string;
  /** Link stored on drafts created by `saveDraft`. */
  readbackWebUrl?: string;
  readbackWebUrlUnavailableReason?: string;
}

interface FakeDraftProvider extends DraftProvider {
  drafts: Map<string, StoredDraft>;
  saves: SendInput[];
  edits: Array<{ id: string; edit: DraftEditInput }>;
  seed(draft: SeedDraft): void;
}

function createFake(opts: FakeOptions = {}): FakeDraftProvider {
  const drafts = new Map<string, StoredDraft>();
  const saves: SendInput[] = [];
  const edits: Array<{ id: string; edit: DraftEditInput }> = [];
  const state: {
    mutated: boolean;
    pendingStale: number;
    staleBody?: { bodyHtml?: string; bodyText?: string };
  } = { mutated: false, pendingStale: 0 };
  let counter = 0;
  const nextId = (prefix: string) => `${prefix}-${++counter}`;

  const fake: FakeDraftProvider = {
    drafts,
    saves,
    edits,

    seed(draft) {
      drafts.set(draft.id, {
        id: draft.id,
        subject: draft.subject ?? "",
        to: draft.to ?? [],
        cc: draft.cc,
        bcc: draft.bcc,
        bodyHtml: draft.bodyHtml,
        bodyText: draft.bodyText,
        attachments: draft.attachments ?? [],
        webUrl: draft.webUrl,
        webUrlUnavailableReason: draft.webUrlUnavailableReason,
      });
    },

    async readEmail(_account, id) {
      if (state.mutated && opts.readError) throw opts.readError;
      const draft = drafts.get(id);
      if (!draft) throw new Error(`draft not found: ${id}`);
      const snapshot: EmailFull = {
        ...draft,
        attachments: draft.attachments.map((att) => ({ ...att })),
      };
      if (state.pendingStale > 0 && state.staleBody) {
        state.pendingStale -= 1;
        return { ...snapshot, ...state.staleBody };
      }
      return snapshot;
    },

    async saveDraft(_account, msg) {
      const id = nextId("draft");
      drafts.set(id, {
        id,
        subject: msg.subject,
        to: msg.to,
        cc: msg.cc,
        bcc: msg.bcc,
        bodyHtml: msg.isHtml ? msg.body : undefined,
        bodyText: msg.isHtml ? undefined : msg.body,
        attachments: (msg.attachments ?? []).map((att) => ({
          id: nextId("att"),
          name: att.name,
          contentType: att.contentType,
          size: Buffer.from(att.contentBytes, "base64").length,
        })),
        webUrl: opts.readbackWebUrl,
        webUrlUnavailableReason: opts.readbackWebUrlUnavailableReason,
      });
      saves.push(msg);
      state.mutated = true;
      return {
        id,
        ...(opts.mutationWebUrl !== undefined
          ? { webUrl: opts.mutationWebUrl }
          : {}),
      };
    },

    async editDraft(_account, id, edit) {
      const existing = drafts.get(id);
      if (!existing) throw new Error(`draft not found: ${id}`);
      const previous = {
        bodyHtml: existing.bodyHtml,
        bodyText: existing.bodyText,
      };
      const next: StoredDraft = {
        ...existing,
        attachments: [...existing.attachments],
      };
      if (edit.to !== undefined) next.to = edit.to;
      if (edit.cc !== undefined) next.cc = edit.cc;
      if (edit.bcc !== undefined) next.bcc = edit.bcc;
      if (edit.subject !== undefined) next.subject = edit.subject;
      if (edit.body !== undefined) {
        if (edit.isHtml) {
          next.bodyHtml = edit.body;
          next.bodyText = undefined;
        } else {
          next.bodyText = edit.body;
          next.bodyHtml = undefined;
        }
      }
      const removals = edit.removeAttachments;
      if (removals) {
        next.attachments = next.attachments.filter(
          (att) => !removals.includes(att.id),
        );
      }
      const additions = edit.addAttachments;
      if (additions) {
        next.attachments = [
          ...next.attachments,
          ...additions.map((att) => ({
            id: nextId("att"),
            name: att.name,
            contentType: att.contentType,
            size: Buffer.from(att.contentBytes, "base64").length,
          })),
        ];
      }
      const rotated = opts.idRotation ?? id;
      next.id = rotated;
      if (rotated !== id) drafts.delete(id);
      drafts.set(rotated, next);
      edits.push({ id, edit });
      state.mutated = true;
      state.pendingStale = opts.staleReadsRemaining ?? 0;
      state.staleBody = previous;
      return {
        id: rotated,
        ...(opts.mutationWebUrl !== undefined
          ? { webUrl: opts.mutationWebUrl }
          : {}),
      };
    },
  };

  const capability = opts.signature ?? { kind: "absent" };
  if (capability.kind === "value") {
    fake.getSignature = async () => capability.value;
  } else if (capability.kind === "undefined") {
    fake.getSignature = async () => undefined;
  } else if (capability.kind === "error") {
    fake.getSignature = async () => {
      throw capability.error;
    };
  }

  return fake;
}

function accountWith(overrides: Partial<AccountRecord> = {}): AccountRecord {
  return {
    email: "sender@example.com",
    provider: "gmail",
    tokens: {},
    addedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function newDraft(overrides: Partial<CreateDraftInput> = {}): CreateDraftInput {
  return {
    to: [{ address: "recipient@example.com" }],
    subject: "Subject",
    body: "Hello",
    includeSignature: false,
    inReplyTo: "",
    ...overrides,
  };
}

const editorFor = (provider: DraftProvider) =>
  createDraftEditor(provider, { verifyDelaysMs: [0, 0, 0] });

function withTempFile(contents: string, name: string, run: (path: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "draft-editor-"));
  const filePath = join(dir, name);
  writeFileSync(filePath, contents);
  return run(filePath).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("createDraft composition", () => {
  it("converts Markdown, keeps basic HTML, strips unsafe HTML, and applies account style", async () => {
    const provider = createFake();
    const account = accountWith({
      style: { fontFamily: "Arial", fontSize: "12pt" },
    });

    await editorFor(provider).createDraft(
      account,
      newDraft({
        body:
          "Hello **world**\n\n<u>under</u> " +
          '<script>alert(1)</script><div style="color:red">styled</div>',
      }),
    );

    const body = provider.saves[0]!.body;
    expect(body).toContain('<div style="font-family: Arial; font-size: 12pt">');
    expect(body).toContain("<strong>world</strong>");
    expect(body).toContain("<u>under</u>");
    expect(body).toContain("<div>styled</div>");
    expect(body).not.toContain("script");
    expect(body).not.toContain("color:red");
  });
});

describe("signature resolution", () => {
  const signatureOf = async (
    provider: FakeDraftProvider,
    account: AccountRecord,
  ) => {
    await editorFor(provider).createDraft(
      account,
      newDraft({ includeSignature: true }),
    );
    return provider.saves[0]!.body;
  };

  it("prefers a native signature over the local fallback", async () => {
    const provider = createFake({
      signature: { kind: "value", value: "<b>Native</b>" },
    });
    const body = await signatureOf(
      provider,
      accountWith({ signature: "<i>Local</i>" }),
    );
    expect(body).toContain('<div class="signature"><b>Native</b></div>');
    expect(body).not.toContain("<i>Local</i>");
  });

  it("uses a native signature when no local signature exists", async () => {
    const provider = createFake({
      signature: { kind: "value", value: "<b>Native</b>" },
    });
    const body = await signatureOf(provider, accountWith());
    expect(body).toContain('<div class="signature"><b>Native</b></div>');
  });

  it("falls back to the local signature when the native signature is empty", async () => {
    const provider = createFake({ signature: { kind: "value", value: "" } });
    const body = await signatureOf(
      provider,
      accountWith({ signature: "<i>Local</i>" }),
    );
    expect(body).toContain('<div class="signature"><i>Local</i></div>');
  });

  it("falls back to the local signature when the native lookup returns undefined", async () => {
    const provider = createFake({ signature: { kind: "undefined" } });
    const body = await signatureOf(
      provider,
      accountWith({ signature: "<i>Local</i>" }),
    );
    expect(body).toContain('<div class="signature"><i>Local</i></div>');
  });

  it("reports the native-capable signature error when both sources are absent", async () => {
    const provider = createFake({ signature: { kind: "undefined" } });
    await expect(
      editorFor(provider).createDraft(
        accountWith(),
        newDraft({ includeSignature: true }),
      ),
    ).rejects.toThrow(
      "include_signature is true but no Gmail signature or local fallback signature is configured. " +
        "Set a signature in Gmail or use set_account_settings to configure a local fallback.",
    );
    expect(provider.saves).toHaveLength(0);
  });

  it("propagates a failing native signature lookup", async () => {
    const provider = createFake({
      signature: { kind: "error", error: new Error("signature lookup exploded") },
    });
    await expect(
      editorFor(provider).createDraft(
        accountWith({ signature: "<i>Local</i>" }),
        newDraft({ includeSignature: true }),
      ),
    ).rejects.toThrow("signature lookup exploded");
    expect(provider.saves).toHaveLength(0);
  });

  it("skips the lookup entirely when no signature is requested", async () => {
    const provider = createFake({
      signature: { kind: "error", error: new Error("must not be called") },
    });
    await editorFor(provider).createDraft(
      accountWith(),
      newDraft({ includeSignature: false }),
    );
    expect(provider.saves[0]!.body).not.toContain('<div class="signature">');
  });

  it("uses the local signature on a provider without native support", async () => {
    const provider = createFake();
    expect(provider.getSignature).toBeUndefined();
    const body = await signatureOf(
      provider,
      accountWith({ signature: "<i>Local</i>" }),
    );
    expect(body).toContain('<div class="signature"><i>Local</i></div>');
  });

  it("reports the local-only signature error when none is configured", async () => {
    const provider = createFake();
    await expect(
      editorFor(provider).createDraft(
        accountWith(),
        newDraft({ includeSignature: true }),
      ),
    ).rejects.toThrow(
      "include_signature is true but no signature is configured for this account. " +
        "Set up a signature first with set_account_settings.",
    );
    expect(provider.saves).toHaveLength(0);
  });

  it("skips signature resolution for metadata-only and attachment-only edits", async () => {
    const provider = createFake({
      signature: { kind: "error", error: new Error("must not be called") },
    });
    provider.seed({ id: "draft-1", subject: "Old", bodyHtml: "<p>Hello</p>" });

    const metadata = await editorFor(provider).editDraft(accountWith(), {
      id: "draft-1",
      subject: "New",
      includeSignature: true,
    });
    expect(metadata.id).toBe("draft-1");

    await withTempFile("note", "note.txt", async (filePath) => {
      const attachment = await editorFor(provider).editDraft(accountWith(), {
        id: "draft-1",
        newAttachments: [{ filePath }],
        includeSignature: true,
      });
      expect(attachment.id).toBe("draft-1");
    });
  });
});

describe("createDraft lifecycle", () => {
  it("returns the authoritative readback reference and Markdown", async () => {
    const provider = createFake({
      mutationWebUrl: "https://provider.example/mutation",
      readbackWebUrl: "https://provider.example/readback",
    });

    const result = await editorFor(provider).createDraft(
      accountWith(),
      newDraft({ body: "Hello" }),
    );

    expect(result).toEqual({
      id: "draft-1",
      webUrl: "https://provider.example/readback",
      draftMarkdown: "Hello",
    });
  });

  it("returns the readback's unavailable-link reason over the mutation link", async () => {
    const provider = createFake({
      mutationWebUrl: "https://provider.example/mutation",
      readbackWebUrlUnavailableReason: "Provider does not expose a link.",
    });

    const result = await editorFor(provider).createDraft(
      accountWith(),
      newDraft(),
    );

    expect(result).toEqual({
      id: "draft-1",
      webUrlUnavailableReason: "Provider does not expose a link.",
      draftMarkdown: "Hello",
    });
  });

  it("keeps the mutation reference and warns when the readback fails", async () => {
    const provider = createFake({
      mutationWebUrl: "https://provider.example/mutation",
      readError: new Error("readback exploded"),
    });

    const result = await editorFor(provider).createDraft(
      accountWith(),
      newDraft(),
    );

    expect(result.id).toBe("draft-1");
    expect(result.webUrl).toBe("https://provider.example/mutation");
    expect(result.warning).toContain(
      "Draft was created, but reading it back for draftMarkdown failed.",
    );
    expect(result.draftReadbackError).toBe("readback exploded");
    expect(result.draftMarkdown).toBeUndefined();
  });

  it("rejects reply and forward together before saving", async () => {
    const provider = createFake();

    await expect(
      editorFor(provider).createDraft(
        accountWith(),
        newDraft({ inReplyTo: "message-1", forwardMessageId: "message-2" }),
      ),
    ).rejects.toThrow(
      "inReplyTo and forwardMessageId are mutually exclusive — use one or the other",
    );
    expect(provider.saves).toHaveLength(0);
  });

  it("reads and encodes file attachments", async () => {
    const provider = createFake();

    await withTempFile("pdf-bytes", "report.pdf", async (filePath) => {
      const result = await editorFor(provider).createDraft(
        accountWith(),
        newDraft({ attachments: [{ filePath }] }),
      );

      const stored = provider.drafts.get(result.id)!.attachments;
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({
        name: "report.pdf",
        contentType: "application/pdf",
        size: 9,
      });
      expect(
        Buffer.from(
          provider.saves[0]!.attachments![0]!.contentBytes,
          "base64",
        ).toString(),
      ).toBe("pdf-bytes");
    });
  });
});

describe("editDraft argument validation", () => {
  it.each([
    [
      { oldText: "a", newText: "b", bodyAlias: "c" },
      "Provide only one of new_text or deprecated body, not both.",
    ],
    [
      { bodyAlias: "c" },
      "Body-only full replacement is no longer supported. " +
        "Provide old_text copied from the current draft HTML and use body as the replacement, or use new_text.",
    ],
    [
      { newText: "b" },
      "new_text requires old_text so only the selected section is edited.",
    ],
    [
      { oldText: "a" },
      "old_text requires new_text with the replacement content.",
    ],
  ])("rejects invalid body arguments %#", async (args, message) => {
    const provider = createFake();
    provider.seed({ id: "draft-1", bodyHtml: "<p>Hello</p>" });

    await expect(
      editorFor(provider).editDraft(accountWith(), { id: "draft-1", ...args }),
    ).rejects.toThrow(message);
    expect(provider.edits).toHaveLength(0);
  });
});

describe("editDraft body editing", () => {
  it("replaces only the selected Markdown and preserves unselected history", async () => {
    const provider = createFake();
    provider.seed({
      id: "draft-1",
      bodyHtml: "<p>Merci.</p><p>History</p>",
    });

    const result = await editorFor(provider).editDraft(accountWith(), {
      id: "draft-1",
      oldText: "Merci.",
      newText: "Merci **beaucoup**.",
    });

    const body = provider.drafts.get("draft-1")!.bodyHtml!;
    expect(body).toContain("<strong>beaucoup</strong>");
    expect(body).toContain("<p>History</p>");
    expect(result.diff).toContain("-Merci.");
    expect(result.diff).toContain("+Merci **beaucoup**.");
  });

  it("accepts the deprecated body alias together with old_text", async () => {
    const provider = createFake();
    provider.seed({ id: "draft-1", bodyHtml: "<p>Bonjour Alice.</p>" });

    await editorFor(provider).editDraft(accountWith(), {
      id: "draft-1",
      oldText: "Alice",
      bodyAlias: "Bob",
    });

    expect(provider.drafts.get("draft-1")!.bodyHtml).toBe(
      "<p>Bonjour Bob.</p>",
    );
  });

  it("falls back to literal plain-text editing when the draft has no HTML", async () => {
    const provider = createFake();
    provider.seed({ id: "draft-1", bodyText: "Hello Alice" });

    await editorFor(provider).editDraft(accountWith(), {
      id: "draft-1",
      oldText: "Alice",
      newText: "Bob",
    });

    const stored = provider.drafts.get("draft-1")!;
    expect(stored.bodyHtml).toBe("<p>Hello Bob</p>");
    expect(stored.bodyText).toBeUndefined();
  });

  it("rejects an absent selection without mutating the draft", async () => {
    const provider = createFake();
    provider.seed({ id: "draft-1", bodyHtml: "<p>Hello Alice.</p>" });

    await expect(
      editorFor(provider).editDraft(accountWith(), {
        id: "draft-1",
        oldText: "Nope",
        newText: "Bob",
      }),
    ).rejects.toThrow("old_text was not found in the current draft body");
    expect(provider.edits).toHaveLength(0);
  });

  it("rejects an ambiguous selection without mutating the draft", async () => {
    const provider = createFake();
    provider.seed({ id: "draft-1", bodyHtml: "<p>Alice</p><p>Alice</p>" });

    await expect(
      editorFor(provider).editDraft(accountWith(), {
        id: "draft-1",
        oldText: "Alice",
        newText: "Bob",
      }),
    ).rejects.toThrow(
      "old_text matched multiple sections in the current draft body; provide a more specific selection",
    );
    expect(provider.edits).toHaveLength(0);
  });

  it("aborts before any provider write when an attachment file is missing", async () => {
    const provider = createFake();
    provider.seed({ id: "draft-1", subject: "Old", bodyHtml: "<p>Hello</p>" });

    await expect(
      editorFor(provider).editDraft(accountWith(), {
        id: "draft-1",
        subject: "New",
        newAttachments: [{ filePath: join(tmpdir(), "missing-draft-file.pdf") }],
      }),
    ).rejects.toThrow();
    expect(provider.edits).toHaveLength(0);
    expect(provider.drafts.get("draft-1")!.subject).toBe("Old");
  });

  it("applies a compound edit atomically in one provider call", async () => {
    const provider = createFake();
    provider.seed({
      id: "draft-1",
      subject: "Old",
      bodyHtml: "<p>Old answer</p>",
      attachments: [{ id: "att-old", name: "old.pdf" }],
    });

    await withTempFile("note", "note.txt", async (filePath) => {
      const result = await editorFor(provider).editDraft(accountWith(), {
        id: "draft-1",
        subject: "New subject",
        oldText: "Old answer",
        newText: "New **answer**",
        removeAttachments: ["att-old"],
        newAttachments: [{ filePath }],
      });

      expect(provider.edits).toHaveLength(1);
      expect(provider.edits[0]!.edit).toMatchObject({
        subject: "New subject",
        removeAttachments: ["att-old"],
      });
      const stored = provider.drafts.get("draft-1")!;
      expect(stored.subject).toBe("New subject");
      expect(stored.attachments.map((att) => att.name)).toEqual(["note.txt"]);
      expect(result.attachments?.map((att) => att.name)).toEqual(["note.txt"]);
    });
  });

  it("follows a rotated draft ID through the readback", async () => {
    const provider = createFake({ idRotation: "draft-2" });
    provider.seed({ id: "draft-1", bodyHtml: "<p>Hello</p>" });

    const result = await editorFor(provider).editDraft(accountWith(), {
      id: "draft-1",
      oldText: "Hello",
      newText: "Hi",
    });

    expect(result.id).toBe("draft-2");
    expect(provider.drafts.has("draft-1")).toBe(false);
    expect(provider.drafts.get("draft-2")!.bodyHtml).toBe("<p>Hi</p>\n");
  });

  it("skips the provider write and the diff for an empty edit", async () => {
    const provider = createFake();
    provider.seed({
      id: "draft-1",
      subject: "Subject",
      bodyHtml: "<p>Hi</p>",
      webUrl: "https://provider.example/draft",
    });

    const result = await editorFor(provider).editDraft(accountWith(), {
      id: "draft-1",
    });

    expect(provider.edits).toHaveLength(0);
    expect(result).toEqual({
      id: "draft-1",
      webUrl: "https://provider.example/draft",
      attachments: [],
    });
    expect(result.diff).toBeUndefined();
    expect(result.draftMarkdown).toBeUndefined();
  });
});

describe("verified readback", () => {
  it("returns the diff once stale readbacks settle", async () => {
    const provider = createFake({ staleReadsRemaining: 2 });
    provider.seed({ id: "draft-1", bodyHtml: "<p>Old answer</p>" });

    const result = await editorFor(provider).editDraft(accountWith(), {
      id: "draft-1",
      oldText: "Old answer",
      newText: "New **answer**",
    });

    expect(result.diff).toContain("-Old answer");
    expect(result.diff).toContain("+New **answer**");
  });

  it("retries with the default delays", async () => {
    vi.useFakeTimers();
    try {
      const provider = createFake({ staleReadsRemaining: 1 });
      provider.seed({ id: "draft-1", bodyHtml: "<p>Old answer</p>" });

      const pending = createDraftEditor(provider).editDraft(accountWith(), {
        id: "draft-1",
        oldText: "Old answer",
        newText: "New **answer**",
      });
      await vi.advanceTimersByTimeAsync(250);
      const result = await pending;

      expect(result.diff).toContain("+New **answer**");
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails when the body never becomes observable", async () => {
    const provider = createFake({ staleReadsRemaining: 4 });
    provider.seed({ id: "draft-1", bodyHtml: "<p>Old answer</p>" });

    await expect(
      editorFor(provider).editDraft(accountWith(), {
        id: "draft-1",
        oldText: "Old answer",
        newText: "New **answer**",
      }),
    ).rejects.toThrow(
      "Draft body edit was not observable after saving. " +
        "Retry edit_draft, or recreate the draft with draft_email before sending.",
    );
  });

  it("wraps a readback transport failure on body edits", async () => {
    const provider = createFake({ readError: new Error("transport down") });
    provider.seed({ id: "draft-1", bodyHtml: "<p>Old answer</p>" });

    await expect(
      editorFor(provider).editDraft(accountWith(), {
        id: "draft-1",
        oldText: "Old answer",
        newText: "New **answer**",
      }),
    ).rejects.toThrow(
      "Draft draft-1 was saved but reading it back failed: transport down",
    );
  });

  it("wraps a readback transport failure on attachment edits", async () => {
    const provider = createFake({ readError: new Error("transport down") });
    provider.seed({ id: "draft-1", subject: "Subject", bodyHtml: "<p>Hi</p>" });

    await withTempFile("note", "note.txt", async (filePath) => {
      await expect(
        editorFor(provider).editDraft(accountWith(), {
          id: "draft-1",
          newAttachments: [{ filePath }],
        }),
      ).rejects.toThrow(
        "Draft draft-1 was changed but final attachment metadata could not be read: transport down",
      );
    });
  });

  it("falls back to the mutation reference for a recipient-only edit", async () => {
    const provider = createFake({
      readError: new Error("transport down"),
      mutationWebUrl: "https://provider.example/mutation",
    });
    provider.seed({ id: "draft-1", subject: "Old", bodyHtml: "<p>Hi</p>" });

    const result = await editorFor(provider).editDraft(accountWith(), {
      id: "draft-1",
      subject: "New",
    });

    expect(result).toEqual({
      id: "draft-1",
      webUrl: "https://provider.example/mutation",
    });
  });
});

describe("output format", () => {
  it("returns a unified patch with 3 lines of context by default", async () => {
    const provider = createFake();
    provider.seed({
      id: "draft-1",
      bodyHtml:
        "<p>Alpha</p><p>Beta</p><p>Gamma</p><p>Old answer</p>" +
        "<p>Delta</p><p>Epsilon</p><p>Zeta</p>",
    });

    const result = await editorFor(provider).editDraft(accountWith(), {
      id: "draft-1",
      oldText: "Old answer",
      newText: "New **answer**",
    });

    const diff = result.diff!;
    expect(diff).toContain("@@ -4,7 +4,7 @@");
    expect(diff.match(/^ .*$/gm) ?? []).toHaveLength(6);
    expect(diff).toContain("-Old answer");
    expect(diff).toContain("+New **answer**");
  });

  it("returns the saved Markdown when requested", async () => {
    const provider = createFake();
    provider.seed({ id: "draft-1", bodyHtml: "<p>Old answer</p>" });

    const result = await editorFor(provider).editDraft(accountWith(), {
      id: "draft-1",
      oldText: "Old answer",
      newText: "New **answer**",
      outputFormat: "markdown",
    });

    expect(result.draftMarkdown).toBe("New **answer**");
    expect(result.diff).toBeUndefined();
    expect(result.draftHtml).toBeUndefined();
  });

  it("returns the saved HTML when requested", async () => {
    const provider = createFake();
    provider.seed({ id: "draft-1", bodyHtml: "<p>Old answer</p>" });

    const result = await editorFor(provider).editDraft(accountWith(), {
      id: "draft-1",
      oldText: "Old answer",
      newText: "New **answer**",
      outputFormat: "html",
    });

    expect(result.draftHtml).toBe("<p>New <strong>answer</strong></p>\n");
    expect(result.diff).toBeUndefined();
    expect(result.draftMarkdown).toBeUndefined();
  });
});
