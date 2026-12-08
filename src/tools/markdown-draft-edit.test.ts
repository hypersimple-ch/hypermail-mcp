import { expect, it } from "vitest";
import { applyMarkdownDraftEdit } from "./markdown-draft-edit.js";
import { htmlToMarkdown } from "../html-to-markdown.js";
const options = { includeSignature: false };
it.each([
  ['<p>Bonjour Alice.</p>', 'Alice', '**Bob**', '<p>Bonjour <strong>Bob</strong>.</p>'],
  ['<p>Bonjour <strong>Alice</strong>.</p>', '**Alice**', 'Bob', '<p>Bonjour Bob.</p>'],
  ['<p>Bonjour <strong>Alice</strong>.</p>', 'Alice', 'Bob', '<p>Bonjour <strong>Bob</strong>.</p>'],
  ['<p>A &amp; B 😀.</p>', '&', 'et', '<p>A et B 😀.</p>'],
  ['<p>A 😀 B.</p>', '😀', '😎', '<p>A 😎 B.</p>'],
  ['<p>A   B.</p>', 'A B', 'C', '<p>C.</p>'],
  ['<p><a href="https://example.com">Alice</a></p>', '[Alice](https://example.com)', 'Bob', '<p>Bob</p>'],
  ['<p><a href="https://example.com">Alice</a></p>', 'Alice', 'Bob', '<p><a href="https://example.com">Bob</a></p>'],
  ['<ul><li>Hello Alice</li></ul>', 'Alice', 'Bob', '<ul><li>Hello Bob</li></ul>'],
  ['<blockquote><p>Hello Alice</p></blockquote>', 'Alice', 'Bob', '<blockquote><p>Hello Bob</p></blockquote>'],
  ['<p>A</p><p>B</p>', 'A\n\nB', 'C\n\nD', '<p>C</p>\n<p>D</p>\n'],
  ['<p>Merci.</p><p>History</p>', 'Merci.', 'Merci **beaucoup**.\n\nÀ bientôt.', '<p>Merci <strong>beaucoup</strong>.</p>\n<p>À bientôt.</p>\n<p>History</p>'],
  ['<p>Hello Alice.</p>', 'Alice', '', '<p>Hello .</p>'],
])('preserves unselected HTML %#', (html, oldText, newText, expected) => {
  const tail = '<div class="signature">Signature</div><!--thread--><blockquote>History</blockquote>';
  expect(applyMarkdownDraftEdit(html + tail, oldText, newText, options)).toBe(expected + tail);
});
it.each([
  ['<p>A</p>', '', 'empty'],
  ['<p>A</p>', 'B', 'not found'],
  ['<p>aaaa</p>', 'aa', 'multiple'],
  ['<p><strong>Alice</strong></p>', '*Alice', 'cannot be mapped'],
])('rejects unsafe selections %#', (html, oldText, error) => {
  expect(() => applyMarkdownDraftEdit(html, oldText, 'Bob', options)).toThrow(error);
});
it('rejects block replacement and signature inside a phrase', () => {
  expect(() => applyMarkdownDraftEdit('<p>Hello Alice.</p>', 'Alice', 'B\n\nC', options)).toThrow('Inline selections');
  expect(() => applyMarkdownDraftEdit('<p>Hello Alice.</p>', 'Alice', 'B', { includeSignature: true })).toThrow('Inline selections');
});
it('accepts a complete list and quote in their full context', () => {
  expect(applyMarkdownDraftEdit('<ul><li>A</li><li>B</li></ul>', '*   A\n*   B', 'C', options)).toBe('<p>C</p>\n');
  const quote = '<blockquote><p>A</p><p>B</p></blockquote>';
  expect(htmlToMarkdown(applyMarkdownDraftEdit(quote, htmlToMarkdown(quote), 'C', options))).toBe('C');
});
it('replaces a whole list container without nesting a new list', () => {
  const html = '<ul><li>A</li><li>B</li></ul>';
  const updated = applyMarkdownDraftEdit(html, htmlToMarkdown(html), '- X\n- Y', options);
  expect(updated).toBe('<ul>\n<li>X</li>\n<li>Y</li>\n</ul>\n');
  // A second edit of the produced draft must not add another list level.
  const again = applyMarkdownDraftEdit(updated, htmlToMarkdown(updated), '- Z', options);
  expect(again).toBe('<ul>\n<li>Z</li>\n</ul>\n\n');
  expect(again).not.toContain('<ul>\n<ul>');
});
it('replaces a whole ordered list container', () => {
  const html = '<ol><li>A</li><li>B</li></ol>';
  expect(applyMarkdownDraftEdit(html, htmlToMarkdown(html), '1. X\n2. Y', options)).toBe('<ol>\n<li>X</li>\n<li>Y</li>\n</ol>\n');
});
it('heals an already nested list on edit', () => {
  const html = '<ul>\n<ul>\n<li>A</li>\n<li>B</li>\n</ul>\n\n</ul>';
  expect(applyMarkdownDraftEdit(html, htmlToMarkdown(html), '- X', options)).toBe('<ul>\n<li>X</li>\n</ul>\n');
});
it('replaces the inner list of a styled wrapper only', () => {
  const html = '<div dir="ltr"><ul><li>A</li></ul></div>';
  expect(applyMarkdownDraftEdit(html, htmlToMarkdown(html), '- X', options)).toBe('<div dir="ltr"><ul>\n<li>X</li>\n</ul>\n</div>');
});
it('splices a partial list slice as list items', () => {
  const html = '<ul><li>A</li><li>B</li><li>C</li></ul>';
  expect(applyMarkdownDraftEdit(html, '*   B', '- X', options)).toBe('<ul><li>A</li>\n<li>X</li>\n<li>C</li></ul>');
  expect(applyMarkdownDraftEdit(html, '*   B', '', options)).toBe('<ul><li>A</li><li>C</li></ul>');
  expect(() => applyMarkdownDraftEdit(html, '*   B', 'X', options)).toThrow('cannot be mapped safely');
  expect(() => applyMarkdownDraftEdit(html, '*   B', '', { includeSignature: true })).toThrow('cannot be mapped safely');
});
it('edits a large 50KB+ HTML thread without quadratic slowdown', () => {
  const para = "Il manque les dimensions des crashs droits et d'angle, ainsi que l'empreinte exacte des pieds, pour arrêter l'emprise.";
  const paragraphs = Array.from(
    { length: 300 },
    (_, i) => `<p style="color:#222;font-family:Arial">${para} (#${i}#)</p>`,
  ).join("");
  const quoted = Array.from(
    { length: 40 },
    (_, i) => `<blockquote type="cite" style="margin:0"><p>Citation historique ${i}</p></blockquote>`,
  ).join("");
  const html = `<html><head><style>@font-face{font-family:x;src:url(y)}</style></head><body><div dir="ltr">${paragraphs}${quoted}</div></body></html>`;
  expect(html.length).toBeGreaterThan(50_000);

  const t0 = performance.now();
  const updated = applyMarkdownDraftEdit(
    html,
    `${para} (#3#)`,
    "Il reste à confirmer les dimensions.",
    options,
  );
  expect(performance.now() - t0).toBeLessThan(5_000);
  expect(updated).toContain('<p>Il reste à confirmer les dimensions.</p>');
  expect(updated).not.toContain(`${para} (#3#)`);
  expect(updated).toContain(`${para} (#299#)`);
});

it('edits text inside a large table without foster-parent slowdown', () => {
  const rows = Array.from(
    { length: 60 },
    (_, i) => `<tr><td>Row ${i}</td><td>Cell content for row #${i}#</td></tr>`,
  ).join("");
  const html = `<table><tbody>${rows}</tbody></table>`;
  const updated = applyMarkdownDraftEdit(html, "Cell content for row #42#", "Updated cell", options);
  expect(updated).toContain("<td>Updated cell</td>");
  expect(updated).toContain("<td>Row 0</td>");
  expect(updated).toContain("<td>Row 59</td>");
});
