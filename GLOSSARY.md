# Hyper Email MCP

An MCP server that gives agents access to email accounts across Gmail, Outlook, and IMAP providers.

## Language

**Draft**:
An unsent message persisted with a provider, editable until sent.
_Avoid_: unsent email, message-in-progress

**Draft Editor**:
The module that owns the draft lifecycle: composing a draft's body and signature, applying edits, and confirming the provider persisted the result.
_Avoid_: draft handler, compose pipeline
