# Provider quirks live in adapters; callers never branch on provider id

The `edit_draft` tool handler contained `if (provider.id === "outlook")` to re-apply a draft patch when Outlook failed to persist an edited body — provider-specific behavior leaking into the tool layer. We decided that provider quirks belong inside the provider adapter (Outlook's `editDraft` owns a bounded re-apply/re-read), while shared code such as the Draft Editor owns only uniform policy (the readback-verification retry loop). Callers above the provider seam must never branch on provider id.

## Considered Options

- Keep the provider-id branch in the shared draft module: smaller change, but the leak persists behind the new seam and every future caller inherits Outlook knowledge. Rejected.
