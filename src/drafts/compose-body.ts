import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";

import type { AccountRecord } from "../store/account-store.js";
import type { AttachmentInput } from "../providers/types.js";
import { markdownToHtml } from "../markdown-to-html.js";
import { MIME_TYPES } from "./mime-types.js";

export interface SignatureProvider {
  getSignature?(account: AccountRecord): Promise<string | undefined>;
}

export async function resolveAccountSignature(
  provider: SignatureProvider,
  account: AccountRecord,
): Promise<string | undefined> {
  return (await provider.getSignature?.(account)) || account.signature || undefined;
}

/**
 * Resolve the signature required by an `include_signature` request.
 * Returns undefined when the caller does not want a signature; throws when one
 * was requested but none is configured.
 */
export async function resolveRequiredSignature(
  provider: SignatureProvider,
  account: AccountRecord,
  includeSignature: boolean,
): Promise<string | undefined> {
  if (!includeSignature) return undefined;
  const signature = await resolveAccountSignature(provider, account);
  if (signature) return signature;
  throw new Error(
    typeof provider.getSignature === "function"
      ? "include_signature is true but no Gmail signature or local fallback signature is configured. Set a signature in Gmail or use set_account_settings to configure a local fallback."
      : "include_signature is true but no signature is configured for this account. Set up a signature first with set_account_settings.",
  );
}

export interface ComposeBodyInput {
  body: string;
  signature?: string;
  style?: { fontFamily?: string; fontSize?: string; fontColor?: string };
  includeSignature: boolean;
}

export function composeBody(
  input: ComposeBodyInput,
): { body: string; isHtml: boolean } {
  const { body, signature, style, includeSignature } = input;
  const htmlBody = markdownToHtml(body);

  const hasSignature = includeSignature && !!signature;
  const hasStyle = !!(
    style &&
    (style.fontFamily || style.fontSize || style.fontColor)
  );

  if (!hasSignature && !hasStyle) {
    return { body: htmlBody, isHtml: true };
  }

  const styleAttr = hasStyle ? buildStyleAttr(style!) : "";
  let result = hasStyle
    ? `<div style="${styleAttr}">${htmlBody}</div>`
    : htmlBody;
  if (hasSignature) result += `\n<div class="signature">${signature}</div>`;
  return { body: result, isHtml: true };
}

export function buildStyleAttr(style: {
  fontFamily?: string;
  fontSize?: string;
  fontColor?: string;
}): string {
  const parts: string[] = [];
  if (style.fontFamily) parts.push(`font-family: ${style.fontFamily}`);
  if (style.fontSize) parts.push(`font-size: ${style.fontSize}`);
  if (style.fontColor) parts.push(`color: ${style.fontColor}`);
  return parts.join("; ");
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/\n/g, "<br>");
}

export function prepareAttachments(
  attachments: Array<{ filePath: string; name?: string }> | undefined,
): AttachmentInput[] | undefined {
  if (!attachments || attachments.length === 0) return undefined;
  return attachments.map((att) => {
    const fileData = readFileSync(att.filePath);
    const ext = extname(att.filePath).toLowerCase();
    return {
      name: att.name ?? basename(att.filePath),
      contentBytes: fileData.toString("base64"),
      contentType: MIME_TYPES[ext] ?? "application/octet-stream",
    };
  });
}
