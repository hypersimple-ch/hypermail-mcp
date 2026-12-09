import { describe, expect, it } from "vitest";
import { htmlToMarkdown, selectBody } from "./html-to-markdown.js";
import { applyMarkdownDraftEdit } from "./drafts/markdown-draft-edit.js";

describe("htmlToMarkdown", () => {
  it("strips style, script, head, and metadata tags instead of leaking CSS", () => {
    const html = [
      "<head><title>Ignored</title><meta charset=\"utf-8\"><link rel=\"stylesheet\" href=\"x.css\"></head>",
      "<style>@font-face { font-family: 'CustomFont'; src: url(x.woff2); } body { color: #111; }</style>",
      "<script>alert('xss')</script>",
      "<noscript>Enable JS</noscript>",
      "<xml><o:OfficeDocumentSettings/></xml>",
      "<p>Hello <strong>world</strong>.</p>",
    ].join("");

    expect(htmlToMarkdown(html)).toBe("Hello **world**.");
  });

  it("preserves quote depths 1-3 and caps deeper nesting at 3 levels", () => {
    const html = [
      "<blockquote><p>Depth 1</p>",
      "<blockquote><p>Depth 2</p>",
      "<blockquote><p>Depth 3</p>",
      "<blockquote><blockquote><p>Depth 5</p></blockquote></blockquote>",
      "</blockquote></blockquote></blockquote>",
    ].join("");

    const md = htmlToMarkdown(html);
    expect(md).toContain("> Depth 1");
    expect(md).toContain("> > Depth 2");
    expect(md).toContain("> > > Depth 3");
    expect(md).toContain("> > > Depth 5");
    expect(md).not.toContain("> > > >");
  });

  it("collapses consecutive empty quote lines and drops leading/trailing empty quote lines", () => {
    const deepOpen = "<blockquote>".repeat(6);
    const deepClose = "</blockquote>".repeat(6);
    const html = [
      deepOpen,
      "<p><br></p><p>&nbsp;</p>",
      "<p>First line</p>",
      "<p><br></p><p>&nbsp;</p><p><br></p><p>&nbsp;</p>",
      "<p>Second line</p>",
      "<p><br></p><p>&nbsp;</p>",
      deepClose,
    ].join("");

    expect(htmlToMarkdown(html)).toBe(
      "> > > First line\n> > >\n> > > Second line",
    );
  });

  it("drops trailing empty quote lines before unquoted content", () => {
    const html = [
      "<blockquote><blockquote><p>Quoted</p><p><br></p><p><br></p></blockquote></blockquote>",
      "<p>Reply below</p>",
    ].join("");

    expect(htmlToMarkdown(html)).toBe("> > Quoted\n\nReply below");
  });

  it("keeps draft editing compatible when style tags and nested blockquotes are present", () => {
    const html = [
      "<style>@font-face { font-family: Arial; }</style>",
      "<p>Intro paragraph</p>",
      "<blockquote><blockquote><blockquote><blockquote><p>Old quoted note</p></blockquote></blockquote></blockquote></blockquote>",
    ].join("");

    const edited = applyMarkdownDraftEdit(html, "Intro paragraph", "Updated intro", { includeSignature: false });
    expect(selectBody({ bodyHtml: edited }, "markdown")).toBe(
      "Updated intro\n\n> > > Old quoted note",
    );
  });
});
