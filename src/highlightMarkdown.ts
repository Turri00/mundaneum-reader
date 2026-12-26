import type { HighlightColor, HighlightRow } from './data/highlights';

export interface MarkdownChapter {
  label: string;
  cfi: string;
}

export interface MarkdownHighlight {
  row: HighlightRow;
  percentage: number | null;
}

const colors: Record<HighlightColor, string> = {
  yellow: 'giallo', green: 'verde', blue: 'azzurro', pink: 'rosa',
};

function escapeMarkdown(value: string): string {
  return value.replace(/([\\`*_{}\u005b\u005d<>#!|~&])/gu, '\\$1')
    .replace(/^(\s*)([-+])/gmu, '$1\\$2')
    .replace(/^(\s*\d+)([.)])(?=\s)/gmu, '$1\\$2')
    .replace(/^(\s*)(=)/gmu, '$1\\$2');
}

function lines(value: string): string[] {
  return value.replace(/\r\n?/gu, '\n').split('\n');
}

export function buildHighlightMarkdown(options: {
  title: string;
  author: string | null;
  date: string;
  highlights: readonly MarkdownHighlight[];
  chapters: readonly MarkdownChapter[];
  compareCfi: (left: string, right: string) => number;
}): string {
  const { title, author, date, chapters, compareCfi } = options;
  const highlights = options.highlights.filter(({ row }) => !row.deleted_at)
    .sort((a, b) => {
      try {
        const order = compareCfi(a.row.cfi_range, b.row.cfi_range);
        if (order) return order;
      } catch { /* Use the available percentage when a CFI cannot be compared. */ }
      return (a.percentage ?? 2) - (b.percentage ?? 2) ||
        Date.parse(a.row.created_at) - Date.parse(b.row.created_at);
    });
  const output = [`# ${escapeMarkdown(title.replace(/[\r\n]+/gu, ' '))}`, ''];
  if (author?.trim()) output.push(`Autore: ${escapeMarkdown(author.replace(/[\r\n]+/gu, ' '))}  `);
  output.push(`Data di esportazione: ${date} · Evidenziazioni: ${highlights.length}`, '');
  let previousChapter: MarkdownChapter | null = null;
  for (const { row, percentage } of highlights) {
    let chapter: MarkdownChapter | null = null;
    for (const candidate of chapters) {
      try {
        if (compareCfi(candidate.cfi, row.cfi_range) <= 0 &&
            (!chapter || compareCfi(candidate.cfi, chapter.cfi) > 0)) chapter = candidate;
      } catch { /* An unresolved CFI cannot identify a chapter. */ }
    }
    if (chapter && chapter !== previousChapter) {
      output.push(`## ${escapeMarkdown(chapter.label.replace(/[\r\n]+/gu, ' '))}`, '');
    }
    previousChapter = chapter;
    output.push(...lines(row.text_excerpt).map((line) => `> ${escapeMarkdown(line)}`), '');
    if (row.note?.trim()) {
      const note = lines(row.note);
      output.push(`Nota: ${escapeMarkdown(note[0])}`, ...note.slice(1).map(escapeMarkdown), '');
    }
    const position = percentage === null ? 'posizione non disponibile' : `posizione ${Math.round(percentage * 100)} percento`;
    output.push(`*${position}, colore ${colors[row.color]}*`, '');
  }
  return output.join('\n');
}

export function highlightMarkdownFilename(title: string, date: string): string {
  const safeTitle = title.replace(/[^\p{L}\p{N} ._-]/gu, '').trim() || 'Libro';
  return `${safeTitle} ${date}.md`;
}
