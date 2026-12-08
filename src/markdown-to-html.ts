import { marked } from "marked";
import sanitizeHtml from "sanitize-html";

/**
 * Allowlist for authored HTML. Text/structure tags survive; scripts, styles,
 * images, frames and embedded objects are dropped, as are all `style`/`class`/
 * `id` and `on*` attributes so authored HTML cannot inject CSS or exfiltrate
 * through it and cannot override account style preferences.
 */
const SANITIZE_OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [
    "u", "b", "strong", "i", "em", "s", "del", "ins", "sup", "sub", "small", "mark",
    "br", "hr", "p", "div", "span",
    "h1", "h2", "h3", "h4", "h5", "h6",
    "ul", "ol", "li", "blockquote", "pre", "code",
    "table", "thead", "tbody", "tfoot", "tr", "th", "td",
    "a",
  ],
  allowedAttributes: {
    a: ["href", "title"],
    ol: ["start"],
    th: ["align", "colspan", "rowspan"],
    td: ["align", "colspan", "rowspan"],
  },
  allowedSchemes: ["http", "https", "mailto"],
  allowProtocolRelative: false,
  nonTextTags: ["style", "script", "textarea", "option", "noscript", "svg", "iframe", "object", "embed"],
};

/**
 * Convert Markdown to HTML. Markdown stays the composition format; basic
 * text/structure HTML (for example `<u>`) is kept and everything unsafe is
 * stripped silently rather than rejected.
 */
export function markdownToHtml(md: string): string {
  return sanitizeHtml(marked.parse(md, { async: false }), SANITIZE_OPTIONS);
}
