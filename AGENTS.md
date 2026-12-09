# hypermail-mcp

Open-source email MCP server — agents manage Gmail, Outlook, Microsoft 365, and IMAP mailboxes through one unified interface, keyed by email address.

## Purpose

Provides 23 tools to pi for email operations via the Model Context Protocol:
- `list_accounts` / `add_account` / `complete_add_account` / `remove_account` — account management
- `search_emails` / `read_email` / `read_attachment` — browse and read
- `send_email` / `draft_email` / `edit_draft` / `send_draft` — compose (attachments via `attachments` param on send/draft, and `new_attachments`/`remove_attachments` on edit_draft)
- `archive_email` / `trash_email` / `move_email` / `mark_read` / `mark_unread` — organize
- `list_folders` / `create_folder` / `delete_folder` / `rename_folder` — folders

## Structure

```
src/
├── cli.ts              # Entry point → dist/cli.js (bin: hypermail-mcp)
├── cli-args.ts         # CLI flag parsing
├── server.ts           # MCP server setup (stdio + HTTP), session management
├── version.ts          # Version constant
├── config.ts           # env-only config types + resolution
├── config/load.ts      # Config file/env loading
├── logger.ts           # Structured debug logger
├── errors.ts           # Error message helper
├── html-to-markdown.ts # HTML → markdown body selection
├── markdown-to-html.ts # Markdown → HTML for outgoing mail
├── pool.ts             # Bounded concurrency helper
├── drafts/             # Draft Editor (create/edit/send, signature + body composition)
│   ├── draft-editor.ts # Public draft lifecycle seam
│   ├── compose-body.ts # Shared signature/body/attachment composition
│   ├── markdown-draft-edit.ts, draft-html.ts, verify.ts, mime-types.ts  # Supporting draft modules
│   └── index.ts        # Public draft module API
├── new-emails/         # Pull-based new-mail cursor
│   ├── checkpoint.ts   # Checkpoint normalization/merge/claim
│   ├── cursor.ts       # Scan, order, hydrate, timeout
│   └── index.ts        # Public cursor API
├── providers/          # Email provider backends (capability factories)
│   ├── outlook/        # Microsoft Graph API (auth, client, read-ops, write-ops, folders, index)
│   ├── imap/           # IMAP (account-ops, client, read-ops, write-ops, folders, index)
│   ├── gmail/          # Gmail API (auth, client, read-ops, write-ops, index)
│   ├── shared/         # Cross-provider MIME/attachment helpers
│   ├── registry.ts     # Capability registry/selection
│   └── types.ts        # Capability interfaces + shared provider types
├── store/              # Persistence
│   ├── account-store.ts  # AES-256-GCM encrypted multi-account store
│   └── crypto.ts         # encrypt/decrypt, key resolution, atomic writes
└── tools/              # Per-tool handler implementations
    ├── index.ts        # Tool registration
    ├── accounts.ts     # Account management tools
    ├── browse.ts       # List/search/read tools
    ├── compose.ts      # Send/draft/attachment tools
    ├── compose-schemas.ts # Compose input schemas
    ├── new-emails.ts   # get_new_emails wrapper over the cursor module
    ├── body-cap.ts     # Shared body truncation cap
    ├── folders.ts      # Folder management tools
    ├── organize.ts     # Archive/trash/move/mark tools
    └── shared.ts       # Shared helpers
```

## Dev Workflow

Configuration is env-only at runtime. Local MCP client wiring is developer-specific and should not be committed.

1. **Edit** source files in `src/`
2. **Build:** `pnpm build` (TypeScript → `dist/` via tsup)
   - Or `pnpm dev` for watch mode (auto-rebuild on save)
3. **Test with an MCP client** using local env vars and `dist/cli.js`
4. **Iterate**

### Commands

```bash
pnpm build        # Compile TypeScript
pnpm dev          # Watch mode (auto-rebuild)
pnpm dev:http     # Build + start HTTP server
pnpm typecheck    # TypeScript type checking
pnpm test         # Run vitest tests
pnpm start        # Run dist/cli.js directly
```

### Environment

Common env vars:
- `HYPERMAIL_DATA_DIR` — directory for token/account storage
- `HYPERMAIL_KEY` — encryption key/passphrase for token storage
- `HYPERMAIL_OUTLOOK_CLIENT_ID` — optional Azure/Entra app registration client ID
- `HYPERMAIL_OUTLOOK_TENANT_ID` — optional Azure/Entra tenant ID
- `HYPERMAIL_GMAIL_CLIENT_ID` — optional Google OAuth client override; blank uses the built-in public Desktop client
- `HYPERMAIL_GMAIL_CLIENT_SECRET` — optional secret override; blank uses the built-in secret only for the built-in client ID, never a custom ID

## Key Dependencies

- `@modelcontextprotocol/sdk` — MCP protocol implementation
- `@microsoft/microsoft-graph-client` — Outlook/Microsoft 365 Graph API
- `@azure/msal-node` — OAuth device-code authentication
- `zod` — input validation for tool parameters

## Agent skills

### Issue tracker

Issues live in GitHub Issues on `hypersimple-ch/hypermail-mcp`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` plus `docs/adr/` at the repo root. See `docs/agents/domain.md`.
