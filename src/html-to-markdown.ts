import TurndownService from "turndown";

const MAX_QUOTE_DEPTH = 3;

const turndown = new TurndownService();
turndown.remove(["style", "script", "head", "title", "meta", "link", "noscript", "xml"]);

function parseQuoteLine(line: string | undefined): { depth: number; content: string } | null {
  if (line === undefined) return null;
  const match = /^((?:> ?)+)(.*)$/.exec(line);
  if (!match) return null;
  const depth = ((match[1] ?? "").match(/>/g) ?? []).length;
  return { depth, content: match[2] ?? "" };
}

const BLANK_CONTENT_RE = /^[\s\u00a0]*$/;

/** Collapse redundant empty quote lines and cap blockquote nesting depth. */
function cleanMarkdown(md: string): string {
  const lines = md.split("\n");
  const out: string[] = [];
  let prevWasEmptyQuote = false;

  for (const line of lines) {
    const quoted = parseQuoteLine(line);
    if (!quoted) {
      // Drop trailing empty quote lines right before unquoted content.
      while (out.length > 0 && parseQuoteLine(out[out.length - 1])?.content === "") {
        out.pop();
      }
      out.push(line);
      prevWasEmptyQuote = false;
      continue;
    }

    const depth = Math.min(quoted.depth, MAX_QUOTE_DEPTH);
    const prefix = "> ".repeat(depth);

    if (BLANK_CONTENT_RE.test(quoted.content)) {
      const prevLine = out[out.length - 1];
      const prevQuoted = prevLine !== undefined ? parseQuoteLine(prevLine) : null;
      // Skip leading empty quote lines and consecutive empty quote lines.
      if (!prevQuoted || prevWasEmptyQuote) continue;
      out.push(prefix.trimEnd());
      prevWasEmptyQuote = true;
      continue;
    }

    out.push(prefix + quoted.content);
    prevWasEmptyQuote = false;
  }

  while (out.length > 0) {
    const last = parseQuoteLine(out[out.length - 1]);
    if (!last || !BLANK_CONTENT_RE.test(last.content)) break;
    out.pop();
  }

  return out.join("\n");
}

/** Light wrapper — callers just pass HTML, get markdown back. */
export function htmlToMarkdown(html: string): string {
  return cleanMarkdown(turndown.turndown(html));
}

/** Pick the right body for the requested format. */
export function selectBody(
  msg: { bodyHtml?: string; bodyText?: string },
  format: "markdown" | "html",
): string {
  switch (format) {
    case "markdown": {
      if (msg.bodyHtml) return htmlToMarkdown(msg.bodyHtml);
      if (msg.bodyText) return msg.bodyText;
      return "";
    }
    case "html": {
      if (msg.bodyHtml) return msg.bodyHtml;
      if (msg.bodyText) return msg.bodyText;
      return "";
    }
  }
}
