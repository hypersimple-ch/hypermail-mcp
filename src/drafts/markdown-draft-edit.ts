import { htmlToMarkdown } from "../html-to-markdown.js";
import { markdownToHtml } from "../markdown-to-html.js";
import { parseDraftHtml, isElement, blockTags, type HtmlNode } from "./draft-html.js";
import { composeBody, buildStyleAttr, escapeHtml, type ComposeBodyInput } from "./compose-body.js";
const REMOVED_TAGS = new Set(["style", "script", "head", "title", "meta", "link", "noscript", "xml"]);
const FOSTER_PARENT_TAGS = new Set(["table", "tbody", "thead", "tfoot", "colgroup", "tr"]);

const mappingError = "old_text cannot be mapped safely to the current draft HTML; select a complete Markdown phrase or block from read_email";
const inlineError = "Inline selections require inline Markdown without a signature; select a complete block instead";
interface Boundary { source: number; markdown: number; parent: HtmlNode }
interface Range { start: number; end: number; block: boolean; listContainer?: boolean; listItemParent?: "ul" | "ol" }

/** Locate edits using the same full-document Turndown context as read_email. */
export function applyMarkdownDraftEdit(html: string, oldText: string, newText: string, options: Omit<ComposeBodyInput, "body">): string {
  const markdown = htmlToMarkdown(html);
  if (!oldText) throw new Error("old_text must not be empty");
  const selected = markdown.indexOf(oldText);
  if (selected < 0) throw new Error("old_text was not found in the current draft body");
  if (markdown.indexOf(oldText, selected + 1) >= 0) throw new Error("old_text matched multiple sections in the current draft body; provide a more specific selection");
  const finish = selected + oldText.length;
  // Markers are plain text: they do not introduce Markdown syntax or alter ancestors.
  let marker = "HYPERMAILSELECTIONBOUNDARY";
  while (html.includes(marker) || markdown.includes(marker)) marker += "X";
  const tree = parseDraftHtml(html);
  const boundaries: Boundary[] = [];
  const ranges: Range[] = [];
  const probeAtCache = new Map<number, number>();

  function probe(offset: number, keepProjected = false): { at: number; projected?: string } {
    if (!keepProjected) {
      const cached = probeAtCache.get(offset);
      if (cached !== undefined) return { at: cached };
    }
    const projected = htmlToMarkdown(html.slice(0, offset) + marker + html.slice(offset));
    const at = projected.indexOf(marker);
    probeAtCache.set(offset, at);
    return { at, projected };
  }

  function narrowRange(
    length: number,
    targetStart: number,
    targetEnd: number,
    getBounds: (index: number) => { start: number; end: number } | undefined,
  ): [number, number] {
    let sawMissing = false;
    const locate = (offset: number): number => {
      const at = probe(offset).at;
      if (at < 0) sawMissing = true;
      return at;
    };
    const from = findFirst(length, (k) => {
      const bounds = getBounds(k);
      if (!bounds) {
        sawMissing = true;
        return false;
      }
      const at = locate(bounds.end);
      return at < 0 || at >= targetStart;
    });
    const to = findLastPlusOne(length, (k) => {
      const bounds = getBounds(k);
      if (!bounds) {
        sawMissing = true;
        return true;
      }
      const at = locate(bounds.start);
      return at < 0 || at <= targetEnd;
    });
    return sawMissing ? [0, length] : [from, to];
  }

  function childSpan(node: HtmlNode): { start: number; end: number } | undefined {
    if (isElement(node)) {
      if (REMOVED_TAGS.has(node.tagName)) return undefined;
      if (FOSTER_PARENT_TAGS.has(node.tagName)) {
        const children = node.childNodes ?? [];
        let start: number | undefined;
        let end: number | undefined;
        for (const child of children) {
          const span = childSpan(child);
          if (span) {
            start ??= span.start;
            end = span.end;
          }
        }
        return start !== undefined && end !== undefined ? { start, end } : undefined;
      }
      if (node.tagName === "td" || node.tagName === "th") {
        const loc = node.sourceCodeLocation;
        if (loc?.startTag && loc?.endTag) {
          return { start: loc.startTag.endOffset, end: loc.endTag.startOffset };
        }
      }
    }
    const loc = "sourceCodeLocation" in node ? node.sourceCodeLocation : undefined;
    return loc ? { start: loc.startOffset, end: loc.endOffset } : undefined;
  }

  function scanTextNode(node: HtmlNode, parent: HtmlNode): void {
    if (!("value" in node) || !node.sourceCodeLocation) return;
    const { startOffset, endOffset } = node.sourceCodeLocation;
    const startAt = probe(startOffset).at;
    const endAt = probe(endOffset).at;
    if ((startAt >= 0 && startAt > finish) || (endAt >= 0 && endAt < selected)) return;

    const source = html.slice(startOffset, endOffset);
    // Entities, Unicode scalars and collapsed whitespace runs are indivisible.
    const atoms = source.match(/&(?:#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z][\w]+);?|[\t\n\r\f ]+|[\s\S]/gu) ?? [];
    const offsets: number[] = [startOffset];
    let offset = startOffset;
    for (const atom of atoms) {
      offset += atom.length;
      offsets.push(offset);
    }

    const targets = selected === finish ? [selected] : [selected, finish];
    for (const target of targets) {
      if ((startAt >= 0 && startAt > target) || (endAt >= 0 && endAt < target)) continue;
      const [from, to] = narrowRange(offsets.length, target, target, (idx) => {
        const pos = offsets[idx]!;
        return { start: pos, end: pos };
      });
      for (let idx = from; idx < to; idx++) {
        const pos = offsets[idx]!;
        const { at, projected } = probe(pos, true);
        if (at === target && projected && projected.slice(0, at) + projected.slice(at + marker.length) === markdown) {
          boundaries.push({ source: pos, markdown: at, parent });
        }
      }
    }
  }

  function visit(node: HtmlNode, parent: HtmlNode): void {
    if ("value" in node) {
      scanTextNode(node, parent);
      return;
    }
    if (isElement(node) && REMOVED_TAGS.has(node.tagName)) return;
    if (!("childNodes" in node)) return;

    const children = (node.childNodes ?? []).filter((c) => !("data" in c));
    if (children.length === 0) return;

    const inFosterParent = isElement(node) && FOSTER_PARENT_TAGS.has(node.tagName);
    if (inFosterParent) {
      if (children.length <= 4) {
        for (const child of children) visit(child, node);
        return;
      }
      const spans = children.map(childSpan);
      const [from, to] = narrowRange(children.length, selected, finish, (k) => spans[k]);
      for (let k = from; k < to; k++) visit(children[k]!, node);
      return;
    }

    const locs = children.map((c) => ("sourceCodeLocation" in c ? c.sourceCodeLocation : undefined));
    if (locs.some((l, idx) => !l || (idx > 0 && l.startOffset < locs[idx - 1]!.startOffset))) {
      for (const child of children) visit(child, node);
      return;
    }

    const [iStart, iEnd] = narrowRange(children.length, selected, selected, (k) => ({
      start: locs[k]!.startOffset,
      end: locs[k]!.endOffset,
    }));
    const [jStart, jEnd] = narrowRange(children.length, finish, finish, (k) => ({
      start: locs[k]!.startOffset,
      end: locs[k]!.endOffset,
    }));
    // Complete sibling elements may include inline nodes or multiple blocks.
    for (let i = iStart; i < iEnd; i++) {
      const first = children[i];
      if (!first || !isElement(first) || !first.sourceCodeLocation?.startTag) continue;
      for (let j = Math.max(i, jStart); j < jEnd; j++) {
        const last = children[j];
        if (!last || !isElement(last) || !last.sourceCodeLocation) continue;
        if (!last.sourceCodeLocation.endTag && last.tagName !== "hr" && last.tagName !== "img" && last.tagName !== "br") continue;
        const start = first.sourceCodeLocation.startOffset;
        const end = last.sourceCodeLocation.endOffset;
        const projected = htmlToMarkdown(html.slice(0, start) + marker + html.slice(end));
        const at = projected.indexOf(marker);
        if (at < 0) continue;
        const block = blockTags.has(first.tagName) && blockTags.has(last.tagName);
        const prefix = projected.slice(0, at);
        const suffix = projected.slice(at + marker.length);
        const matches = block
          ? prefix.trimEnd() === markdown.slice(0, selected).trimEnd() && suffix.trimStart() === markdown.slice(finish).trimStart()
          : prefix === markdown.slice(0, selected) && suffix === markdown.slice(finish);
        if (matches) {
          const listContainer = i === j && isListTag(first.tagName);
          const listItemParent = !listContainer && first.tagName === "li" && last.tagName === "li" && isElement(node) && isListTag(node.tagName)
            ? node.tagName
            : undefined;
          ranges.push({ start, end, block, listContainer, listItemParent });
        }
      }
    }

    for (let k = iStart; k < jEnd; k++) visit(children[k]!, node);
  }

  visit(tree, tree);
  const listContainers = ranges.filter(r => r.listContainer);
  const structuralRanges = ranges
    .filter(r => {
      // A whole list replaced as a block must replace its container, not just its items.
      if (r.listContainer) {
        return !listContainers.some(o => o !== r && encloses(o, r) && (o.start < r.start || o.end > r.end));
      }
      // A partial list slice keeps its container; never nest a new list inside the old one.
      if (r.listItemParent) return !listContainers.some(o => encloses(o, r));
      return true;
    })
    .sort((a, b) => a.end - a.start - (b.end - b.start));
  for (const start of boundaries.filter(b => b.markdown === selected)) {
    for (const end of boundaries.filter(b => b.markdown === finish)) {
      if (start.parent === end.parent && start.source <= end.source) ranges.push({ start: start.source, end: end.source, block: false });
    }
  }
  ranges.sort((a, b) => a.end - a.start - (b.end - b.start));
  const candidate = structuralRanges[0] ?? ranges[0];
  if (!candidate || ranges.some(r => !encloses(r, candidate) && !encloses(candidate, r))) throw new Error(mappingError);
  const range: Range = candidate;
  const replacement = renderReplacement(newText, options, range);
  const result = html.slice(0, range.start) + replacement + html.slice(range.end);
  // Surviving source elements must retain their exact parent chain after parsing.
  const surviving = new Map<number, string>();
  function ancestry(node: HtmlNode, path: string[], output: Map<number, string>, original: boolean) {
    if (isElement(node)) {
      const location = node.sourceCodeLocation;
      if (location && ( !original || location.startOffset < range.start || location.startOffset >= range.end)) {
        const offset = original && location.startOffset >= range.end ? location.startOffset + replacement.length - (range.end - range.start) : location.startOffset;
        output.set(offset, [...path, node.tagName].join("/"));
      }
      path = [...path, node.tagName];
    }
    if ("childNodes" in node) for (const child of node.childNodes ?? []) ancestry(child, path, output, original);
  }
  ancestry(tree, [], surviving, true);
  const actual = new Map<number, string>();
  ancestry(parseDraftHtml(result), [], actual, false);
  if ([...surviving].some(([offset, path]) => actual.get(offset) !== path)) throw new Error(mappingError);
  return result;
}

function renderReplacement(newText: string, options: Omit<ComposeBodyInput, "body">, range: Pick<Range, "block" | "listItemParent">): string {
  if (range.block) {
    // Only a slice of <li> items was selected: splice items, never nest a list.
    if (range.listItemParent) {
      if (options.includeSignature) throw new Error(mappingError);
      if (newText === "") return "";
      const { rendered, children } = renderBodyChildren(newText);
      const listEl = children[0];
      if (children.length === 1
        && listEl && isElement(listEl)
        && listEl.tagName === range.listItemParent
        && listEl.sourceCodeLocation?.startTag && listEl.sourceCodeLocation?.endTag) {
        return rendered.slice(listEl.sourceCodeLocation.startTag.endOffset, listEl.sourceCodeLocation.endTag.startOffset);
      }
      throw new Error(mappingError);
    }
    return composeBody({ ...options, body: newText }).body;
  }
  const { rendered, children } = renderBodyChildren(newText);
  const paragraph = children[0];
  if (options.includeSignature || (newText !== "" && (children.length !== 1 || !paragraph || !isElement(paragraph) || paragraph.tagName !== "p"))) throw new Error(inlineError);
  let replacement = "";
  if (paragraph && isElement(paragraph)) {
    const containsBlock = (n: HtmlNode): boolean => isElement(n) && blockTags.has(n.tagName) || "childNodes" in n && (n.childNodes ?? []).some(containsBlock);
    if (paragraph.childNodes.some(containsBlock)) throw new Error(inlineError);
    replacement = rendered.slice(paragraph.sourceCodeLocation!.startTag!.endOffset, paragraph.sourceCodeLocation!.endTag!.startOffset);
  }
  const style = options.style && buildStyleAttr(options.style);
  return style && replacement ? `<span style="${style}">${replacement}</span>` : replacement;
}

/** Render Markdown and return its body children (whitespace-only text dropped) plus the rendered source for offset slicing. */
function renderBodyChildren(newText: string): { rendered: string; children: HtmlNode[] } {
  const rendered = markdownToHtml(newText);
  const parsed = parseDraftHtml(rendered);
  const body = parsed.childNodes.find(isElement)?.childNodes.find(n => isElement(n) && n.tagName === "body");
  const children = body && "childNodes" in body ? (body.childNodes ?? []).filter(n => !("value" in n && !n.value.trim())) : [];
  return { rendered, children };
}

/** Plain-text messages are literal text, not HTML or Markdown source. */
export function applyPlainTextDraftEdit(text: string, oldText: string, newText: string, options: Omit<ComposeBodyInput, "body">): string {
  if (!oldText) throw new Error("old_text must not be empty");
  const start = text.indexOf(oldText);
  if (start < 0) throw new Error("old_text was not found in the current draft body");
  if (text.indexOf(oldText, start + 1) >= 0) throw new Error("old_text matched multiple sections in the current draft body; provide a more specific selection");
  const end = start + oldText.length;
  const splitsSurrogate = (at: number) => at > 0 && at < text.length && /[\uD800-\uDBFF]/.test(text[at - 1]!) && /[\uDC00-\uDFFF]/.test(text[at]!);
  if (splitsSurrogate(start) || splitsSurrogate(end)) throw new Error(mappingError);
  if (start === 0 && end === text.length) return renderReplacement(newText, options, { block: true });
  const html = `<p>${escapeHtml(text)}</p>`;
  const htmlStart = 3 + escapeHtml(text.slice(0, start)).length;
  const htmlEnd = 3 + escapeHtml(text.slice(0, end)).length;
  return html.slice(0, htmlStart) + renderReplacement(newText, options, { block: false }) + html.slice(htmlEnd);
}
function encloses(outer: Range, inner: Range): boolean {
  return outer.start <= inner.start && outer.end >= inner.end;
}

function isListTag(tag: string): tag is "ul" | "ol" {
  return tag === "ul" || tag === "ol";
}
function findFirst(length: number, predicate: (index: number) => boolean): number {
  let lo = 0;
  let hi = length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (predicate(mid)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

function findLastPlusOne(length: number, predicate: (index: number) => boolean): number {
  let lo = 0;
  let hi = length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (predicate(mid)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
