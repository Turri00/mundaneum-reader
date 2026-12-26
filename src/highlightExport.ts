import type { Book, NavItem } from 'epubjs';
import { buildHighlightMarkdown, highlightMarkdownFilename, type MarkdownChapter, type MarkdownHighlight } from './highlightMarkdown';

function normalizedPath(href: string): string {
  const path = href.split('#')[0];
  try { return decodeURIComponent(path).replace(/^\.?\//u, ''); }
  catch { return path.replace(/^\.?\//u, ''); }
}

export async function loadMarkdownChapters(book: Book): Promise<MarkdownChapter[]> {
  const navigation = await book.loaded.navigation;
  const chapters: MarkdownChapter[] = [];
  const sections: NonNullable<ReturnType<Book['spine']['get']>>[] = [];
  for (let index = 0; ; index++) {
    const section = book.spine.get(index);
    if (!section) break;
    sections.push(section);
  }
  const visit = async (items: NavItem[]): Promise<void> => {
    for (const item of items) {
      const path = normalizedPath(item.href);
      const matches = sections.filter((section) => {
        const sectionPath = normalizedPath(section.href);
        return sectionPath === path || sectionPath.endsWith(`/${path}`) || path.endsWith(`/${sectionPath}`);
      });
      if (matches.length === 1 && item.label.trim()) {
        try {
          const section = matches[0];
          const anchor = item.href.split('#')[1];
          let cfi: string;
          if (anchor) {
            const document = await book.load(section.href) as Document;
            const element = document.getElementById(decodeURIComponent(anchor));
            if (!element) throw new Error('Ancora non disponibile');
            cfi = section.cfiFromElement(element);
          } else {
            cfi = `epubcfi(${section.cfiBase}!/4)`;
          }
          chapters.push({ label: item.label, cfi });
        } catch { /* Skip unresolved entries. */ }
      }
      if (item.subitems?.length) await visit(item.subitems);
    }
  };
  await visit(navigation.toc ?? []);
  return chapters;
}

async function copyMarkdown(text: string): Promise<void> {
  try {
    if (!navigator.clipboard) throw new Error('Appunti non disponibili');
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    const field = document.createElement('textarea');
    field.value = text;
    field.setAttribute('readonly', '');
    field.style.cssText = 'position:fixed;left:0;top:0;opacity:0;font-size:16px';
    document.body.append(field);
    field.focus();
    field.select();
    field.setSelectionRange(0, field.value.length);
    try {
      if (!document.execCommand('copy')) throw new Error('Copia non disponibile');
    } finally { field.remove(); }
  }
}

function localDate(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export function createHighlightExport(options: {
  panel: HTMLElement;
  getBook: () => { title: string; author: string | null };
  getHighlights: () => MarkdownHighlight[];
  compareCfi: (left: string, right: string) => number;
  notify: (message: string) => void;
  diagnosticChanged: () => void;
}) {
  const button = options.panel.querySelector<HTMLButtonElement>('[data-export-open]')!;
  const menu = options.panel.querySelector<HTMLElement>('[data-export-menu]')!;
  const share = menu.querySelector<HTMLButtonElement>('[data-export-share]')!;
  let chapters: MarkdownChapter[] = [];
  let chaptersReady = false;
  let lastFormat = 'nessuno';
  let lastCount = 0;
  let lastError = 'nessuno';
  const diagnostic = (): string => `Export: ultimo formato ${lastFormat}, evidenziazioni ${lastCount}, ultimo errore ${lastError}`;
  const close = (): void => { menu.hidden = true; button.setAttribute('aria-expanded', 'false'); };
  const update = (): void => {
    const empty = options.getHighlights().length === 0;
    button.disabled = empty;
    button.title = empty ? 'Nessuna evidenziazione da esportare' : '';
    const emptyLabel = options.panel.querySelector<HTMLElement>('[data-export-empty]');
    if (emptyLabel) emptyLabel.hidden = !empty;
    share.hidden = typeof navigator.share !== 'function';
    menu.querySelectorAll<HTMLButtonElement>('button').forEach((action) => { action.disabled = !chaptersReady; });
    const loading = menu.querySelector<HTMLElement>('[data-export-loading]');
    if (loading) loading.hidden = chaptersReady;
    if (empty) close();
  };
  button.addEventListener('click', () => {
    if (!menu.hidden) close();
    else { menu.hidden = false; button.setAttribute('aria-expanded', 'true'); }
  });
  const payload = () => {
    const book = options.getBook();
    const highlights = options.getHighlights();
    const date = localDate();
    return {
      text: buildHighlightMarkdown({ ...book, date, highlights, chapters, compareCfi: options.compareCfi }),
      filename: highlightMarkdownFilename(book.title, date),
      count: highlights.length,
    };
  };
  const perform = async (format: 'copia' | 'condivisione' | 'file'): Promise<void> => {
    const data = payload();
    try {
      if (format === 'copia') {
        await copyMarkdown(data.text);
        options.notify('Markdown copiato');
      } else if (format === 'condivisione') {
        const file = new File([data.text], data.filename, { type: 'text/markdown;charset=utf-8' });
        if (navigator.canShare?.({ files: [file] })) await navigator.share({ files: [file] });
        else await navigator.share({ text: data.text });
      } else {
        const ios = /iPad|iPhone|iPod/u.test(navigator.userAgent) ||
          (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
        const standalone = window.matchMedia('(display-mode: standalone)').matches ||
          (navigator as Navigator & { standalone?: boolean }).standalone === true;
        if (ios && standalone && typeof navigator.share === 'function') {
          options.notify('Su iOS usa Condividi per salvare il file in File o Drive.');
          await perform('condivisione');
          return;
        }
        const url = URL.createObjectURL(new Blob([data.text], { type: 'text/markdown;charset=utf-8' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = data.filename;
        document.body.append(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
      lastFormat = format;
      lastCount = data.count;
      lastError = 'nessuno';
      close();
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return;
      lastError = error instanceof Error ? error.message : String(error);
      options.notify(format === 'file' && typeof navigator.share === 'function'
        ? 'Download non riuscito. Prova Condividi.'
        : 'Esportazione non riuscita. Riprova.');
    } finally { options.diagnosticChanged(); }
  };
  menu.querySelector('[data-export-copy]')?.addEventListener('click', () => void perform('copia'));
  share.addEventListener('click', () => void perform('condivisione'));
  menu.querySelector('[data-export-download]')?.addEventListener('click', () => void perform('file'));
  return { update, close, diagnostic, setChapters(value: MarkdownChapter[]): void {
    chapters = value;
    chaptersReady = true;
    update();
  } };
}
