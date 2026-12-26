import test from 'node:test';
import assert from 'node:assert/strict';
import { buildHighlightMarkdown, highlightMarkdownFilename } from '../src/highlightMarkdown.ts';

function row(id, text, note = null, deleted = null) {
  return {
    id, book_id: 'book', cfi_range: String(id), text_excerpt: text, color: 'yellow', note,
    created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', deleted_at: deleted,
  };
}

test('exports ordered chapters, escaped quotes, multiline notes and active highlights only', () => {
  const markdown = buildHighlightMarkdown({
    title: 'Libro [uno]', author: 'Autore', date: '2026-12-26',
    chapters: [{ label: 'Primo', cfi: '1' }, { label: 'Secondo', cfi: '5' }],
    compareCfi: (a, b) => Number(a) - Number(b),
    highlights: [
      { row: row(6, 'Fine *testo*', 'Prima riga\nSeconda [riga]'), percentage: 0.6 },
      { row: row(2, 'Uno\r\nDue'), percentage: 0.2 },
      { row: row(3, 'Eliminata', null, '2026-01-02'), percentage: 0.3 },
    ],
  });
  assert.ok(markdown.startsWith('# Libro \\[uno\\]'));
  assert.match(markdown, /Evidenziazioni: 2/u);
  assert.ok(markdown.indexOf('## Primo') < markdown.indexOf('## Secondo'));
  assert.ok(markdown.indexOf('> Uno\n> Due') < markdown.indexOf('> Fine'));
  assert.ok(markdown.includes('> Fine \\*testo\\*'));
  assert.ok(markdown.includes('Nota: Prima riga\nSeconda \\[riga\\]'));
  assert.equal((markdown.match(/Nota:/gu) ?? []).length, 1);
  assert.match(markdown, /\*posizione 60 percento, colore giallo\*/u);
  assert.doesNotMatch(markdown, /Eliminata/u);
});

test('exports without chapter or author and sanitizes filenames', () => {
  const markdown = buildHighlightMarkdown({
    title: 'Libro', author: null, date: '2026-12-26', chapters: [], compareCfi: () => 0,
    highlights: [{ row: row(1, 'Testo'), percentage: null }],
  });
  assert.doesNotMatch(markdown, /##|Nota:|Autore:/u);
  assert.match(markdown, /posizione non disponibile/u);
  assert.equal(highlightMarkdownFilename('Città: / A?_.', '2026-12-26'), 'Città  A_. 2026-12-26.md');
});
