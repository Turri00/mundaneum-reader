import type { Book, NavItem } from 'epubjs';

interface TocEntry {
  item: NavItem;
  depth: number;
  sectionIndex: number | null;
  cfi: string | null;
  button: HTMLButtonElement;
  percentage: HTMLSpanElement;
}

interface TocOptions {
  overlay: HTMLElement;
  list: HTMLElement;
  openButton: HTMLButtonElement;
  display: (href: string) => Promise<void>;
  compareCfi: (first: string, second: string) => number;
}

function decodePath(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

function normalizePath(href: string): string {
  return decodePath(href.split('#')[0]).replace(/^\.\//u, '').replace(/^\//u, '');
}

export function createReaderToc(options: TocOptions) {
  const { overlay, list, openButton } = options;
  const closeButton = overlay.querySelector<HTMLButtonElement>('[data-toc-close]');
  const backdrop = overlay.querySelector<HTMLButtonElement>('[data-toc-backdrop]');
  const panel = overlay.querySelector<HTMLElement>('.reader-toc-panel');
  let book: Book | null = null;
  let entries: TocEntry[] = [];
  let current = { href: '', cfi: '', index: -1 };
  let active: TocEntry | null = null;
  let locationsReady = false;
  let lastError = 'nessuno';
  let isOpen = false;
  let disposed = false;

  const diagnostic = (): string => `Indice: ${entries.length} voci, capitolo corrente ${active?.item.label ?? 'nessuno'}, ultimo errore ${lastError}`;
  const findSection = (href: string) => {
    if (!book) return null;
    const path = normalizePath(href);
    const direct = book.spine.get(path);
    if (direct) return direct;
    let match: ReturnType<Book['spine']['get']> | null = null;
    for (let index = 0; ; index += 1) {
      const section = book.spine.get(index);
      if (!section) return match;
      const sectionPath = normalizePath(section.href);
      if (sectionPath === path) return section;
      if (path.endsWith(`/${sectionPath}`) || sectionPath.endsWith(`/${path}`)) {
        if (match) return null;
        match = section;
      }
    }
  };
  const refresh = (): void => {
    const matches = entries.filter((entry) => entry.sectionIndex === current.index ||
      (entry.sectionIndex === null && normalizePath(entry.item.href) === normalizePath(current.href)));
    active = null;
    for (const entry of matches) {
      if (entry.cfi && current.cfi) {
        try {
          if (options.compareCfi(entry.cfi, current.cfi) > 0) continue;
          if (active?.cfi) {
            const comparison = options.compareCfi(entry.cfi, active.cfi);
            if (comparison < 0 || (comparison === 0 && entry.depth < active.depth)) continue;
          }
        } catch { continue; }
      } else if (active && entry.depth < active.depth) continue;
      active = entry;
    }
    if (!active && matches.length) active = matches[0];
    for (const entry of entries) {
      if (entry === active) entry.button.setAttribute('aria-current', 'location');
      else entry.button.removeAttribute('aria-current');
      let percentage: number | null = null;
      if (locationsReady && book && entry.cfi) {
        try {
          const value = book.locations.percentageFromCfi(entry.cfi);
          if (Number.isFinite(value) && value >= 0) percentage = value;
        } catch (error) { lastError = error instanceof Error ? error.message : String(error); }
      }
      entry.percentage.textContent = percentage === null ? '' : `${Math.round(percentage * 100)}%`;
    }
  };
  const close = (): void => {
    if (!isOpen) return;
    isOpen = false;
    overlay.classList.remove('open');
    overlay.inert = true;
    overlay.setAttribute('aria-hidden', 'true');
    openButton.setAttribute('aria-expanded', 'false');
  };
  const open = (): void => {
    if (isOpen || disposed) return;
    isOpen = true;
    overlay.inert = false;
    overlay.setAttribute('aria-hidden', 'false');
    overlay.classList.add('open');
    openButton.setAttribute('aria-expanded', 'true');
    closeButton?.focus({ preventScroll: true });
    if (active) {
      const listRect = list.getBoundingClientRect();
      const itemRect = active.button.getBoundingClientRect();
      list.scrollTop += itemRect.top - listRect.top - (list.clientHeight - itemRect.height) / 2;
    }
  };
  const buildList = (items: NavItem[]): void => {
    list.replaceChildren();
    entries = [];
    if (!items.length) {
      const message = document.createElement('p');
      message.textContent = 'Indice non disponibile per questo libro';
      list.append(message);
      return;
    }
    const build = (nodes: NavItem[], depth: number): HTMLUListElement => {
      const ul = document.createElement('ul');
      for (const item of nodes) {
        const li = document.createElement('li');
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'reader-toc-entry';
        button.style.setProperty('--toc-depth', String(depth));
        const label = document.createElement('span');
        label.textContent = item.label;
        const percentage = document.createElement('span');
        percentage.className = 'reader-toc-percentage';
        button.append(label, percentage);
        button.addEventListener('click', () => {
          close();
          const section = findSection(item.href);
          const fragment = item.href.includes('#') ? item.href.slice(item.href.indexOf('#')) : '';
          const href = section ? section.href + fragment : item.href;
          void options.display(href).catch((error: unknown) => {
            lastError = error instanceof Error ? error.message : String(error);
          });
        });
        entries.push({ item, depth, sectionIndex: null, cfi: null, button, percentage });
        li.append(button);
        if (item.subitems?.length) li.append(build(item.subitems, depth + 1));
        ul.append(li);
      }
      return ul;
    };
    list.append(build(items, 0));
  };
  const load = async (source: Book): Promise<void> => {
    book = source;
    try {
      const navigation = await source.loaded.navigation;
      if (disposed) return;
      buildList(navigation.toc ?? []);
      const sections = new Map<number, typeof entries>();
      for (const entry of entries) {
        const section = findSection(entry.item.href);
        if (!section) { lastError = `Sezione non trovata: ${entry.item.href}`; continue; }
        entry.sectionIndex = section.index;
        const group = sections.get(section.index) ?? [];
        group.push(entry);
        sections.set(section.index, group);
      }
      refresh();
      for (const group of sections.values()) {
        if (disposed) return;
        const section = findSection(group[0].item.href);
        if (!section) continue;
        try {
          const document = await source.load(section.href) as Document;
          if (document.nodeType !== 9) throw new Error('Documento della sezione non disponibile.');
          for (const entry of group) {
            try {
              const anchor = entry.item.href.split('#')[1];
              const element = anchor ? document.getElementById(decodePath(anchor)) :
                document.getElementsByTagName('body')[0] ?? document.documentElement;
              if (!element) throw new Error(`Ancora non trovata: ${entry.item.href}`);
              entry.cfi = section.cfiFromElement(element);
            } catch (error) { lastError = error instanceof Error ? error.message : String(error); }
          }
        } catch (error) { lastError = error instanceof Error ? error.message : String(error); }
        refresh();
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      if (!disposed) buildList([]);
    }
  };
  let touchStart: { x: number; y: number } | null = null;
  const finishSwipe = (x: number, y: number): boolean => {
    if (!touchStart) return false;
    const dx = x - touchStart.x;
    const dy = y - touchStart.y;
    touchStart = null;
    if (dx < -60 && Math.abs(dx) > Math.abs(dy)) { close(); return true; }
    return false;
  };
  panel?.addEventListener('touchstart', (event) => {
    const touch = event.touches[0];
    touchStart = event.touches.length === 1 && touch ? { x: touch.clientX, y: touch.clientY } : null;
  }, { passive: true });
  panel?.addEventListener('touchend', (event) => {
    const touch = event.changedTouches[0];
    if (touch && finishSwipe(touch.clientX, touch.clientY) && event.cancelable) event.preventDefault();
  }, { passive: false });
  panel?.addEventListener('touchcancel', () => { touchStart = null; });
  panel?.addEventListener('pointerdown', (event) => {
    if (event.pointerType !== 'touch' && event.isPrimary && event.button === 0) touchStart = { x: event.clientX, y: event.clientY };
  });
  panel?.addEventListener('pointerup', (event) => {
    if (event.pointerType !== 'touch') finishSwipe(event.clientX, event.clientY);
  });
  closeButton?.addEventListener('click', close);
  backdrop?.addEventListener('click', close);
  openButton.addEventListener('click', open);
  overlay.inert = true;
  return {
    open, close, load, diagnostic,
    setLocation(href: string, cfi: string, index: number): void { current = { href, cfi, index }; refresh(); },
    setLocationsReady(): void { locationsReady = true; refresh(); },
    dispose(): void { disposed = true; close(); },
  };
}
