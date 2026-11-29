import type { Book, Contents, Location as EpubLocation, NavItem, Rendition } from 'epubjs';
import { updateBookMetadata } from './data/books';
import { getCachedEpub, cacheEpub } from './data/epubCache';
import { downloadDriveEpub } from './data/driveProxy';
import { getProgress, saveProgress } from './data/progress';
import type { ProgressRow, ProgressUpdate } from './data/progress';
import type { BookRow } from './data/books';
import {
  getDeviceId,
  getProgressSeenAt,
  loadReaderPreferences,
  markProgressSeen,
  saveReaderPreferences,
  type ReaderPreferences,
  type ReaderTheme,
} from './readerSettings';

type CloseReader = () => void;
type InputEventKind = 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel' | 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel';
type InputSource = 'documento padre' | 'iframe epub.js';

function createInputCounts(): Record<InputEventKind, number> {
  return { touchstart: 0, touchmove: 0, touchend: 0, touchcancel: 0, pointerdown: 0, pointermove: 0, pointerup: 0, pointercancel: 0 };
}

interface ThemeStyle {
  body: Record<string, string>;
  p: Record<string, string>;
  a: Record<string, string>;
}

const READER_THEMES: Record<ReaderTheme, ThemeStyle> = {
  light: {
    body: { color: '#252a2f', background: '#fffefa', 'font-family': 'Georgia, serif', 'line-height': '1.65' },
    p: { 'line-height': '1.65' },
    a: { color: '#315a67' },
  },
  sepia: {
    body: { color: '#493d2f', background: '#f4ecd8', 'font-family': 'Georgia, serif', 'line-height': '1.7' },
    p: { 'line-height': '1.7' },
    a: { color: '#76532e' },
  },
  dark: {
    body: { color: '#e4e2dc', background: '#202629', 'font-family': 'Georgia, serif', 'line-height': '1.7' },
    p: { 'line-height': '1.7' },
    a: { color: '#a9cbd2' },
  },
};

export async function openBookReader(
  app: HTMLDivElement,
  bookRow: BookRow,
  onClose: CloseReader,
): Promise<void> {
  const preferences = loadReaderPreferences();
  app.innerHTML = readerMarkup(bookRow, preferences);

  const stage = app.querySelector<HTMLDivElement>('#epub-stage');
  const title = app.querySelector<HTMLHeadingElement>('#reader-title');
  const author = app.querySelector<HTMLParagraphElement>('#reader-author');
  const status = app.querySelector<HTMLParagraphElement>('#reader-status');
  const progressLabel = app.querySelector<HTMLSpanElement>('#reader-progress');
  const closeButton = app.querySelector<HTMLButtonElement>('#reader-close');
  const readerShell = app.querySelector<HTMLElement>('.reader-shell');
  const fontDownButton = app.querySelector<HTMLButtonElement>('#font-down');
  const fontUpButton = app.querySelector<HTMLButtonElement>('#font-up');
  const fontSizeLabel = app.querySelector<HTMLSpanElement>('#font-size-label');
  const themeSelect = app.querySelector<HTMLSelectElement>('#reader-theme');
  const tableOfContents = app.querySelector<HTMLDivElement>('#reader-toc');
  if (!stage || !title || !author || !status || !progressLabel || !closeButton || !readerShell ||
      !fontDownButton || !fontUpButton || !fontSizeLabel || !themeSelect || !tableOfContents) {
    return;
  }

  let epubBook: Book | null = null;
  let rendition: Rendition | null = null;
  let closed = false;
  let ignoreFirstRelocation = true;
  let timer: number | null = null;
  let pendingProgress: ProgressUpdate | null = null;
  let lastCfi: string | null = null;
  let cancelResumePrompt: (() => void) | null = null;
  let saveQueue = Promise.resolve();
  let savedPreferences = preferences;
  let openingNotice = '';
  const diagnosticStarted = performance.now();
  const diagnosticLines: string[] = [];
  let activePhase = 'Preparazione lettore';
  let diagnosticPanel: HTMLDivElement | null = null;
  const inputCounts: Record<InputSource, Record<InputEventKind, number>> = {
    'documento padre': createInputCounts(),
    'iframe epub.js': createInputCounts(),
  };
  let lastInputEvent = 'nessun evento';
  let keyboardEventsReceived = 0;
  let currentCfi = 'non disponibile';
  let currentSection = 'non disponibile';
  let lastNavigation = 'nessuna navigazione';
  let relocatedEvents = 0;
  const recordInputEvent = (source: InputSource, event: Event): void => {
    if (!(event.type in inputCounts[source])) return;
    const kind = event.type as InputEventKind;
    inputCounts[source][kind] += 1;
    let x = 0;
    let y = 0;
    if (event.type.startsWith('touch')) {
      const touchEvent = event as TouchEvent;
      const touch = touchEvent.changedTouches[0] ?? touchEvent.touches[0];
      if (touch) { x = touch.clientX; y = touch.clientY; }
    } else {
      const pointerEvent = event as PointerEvent;
      x = pointerEvent.clientX;
      y = pointerEvent.clientY;
    }
    lastInputEvent = `${source}: ${kind} x=${Math.round(x)}, y=${Math.round(y)}`;
    if (diagnosticPanel) {
      const counters = diagnosticPanel.querySelector<HTMLElement>('.diagnostic-input-counters');
      const lastEvent = diagnosticPanel.querySelector<HTMLElement>('.diagnostic-last-event');
      if (counters) counters.textContent = `Padre ${JSON.stringify(inputCounts['documento padre'])} · iframe ${JSON.stringify(inputCounts['iframe epub.js'])}`;
      if (lastEvent) lastEvent.textContent = `Ultimo evento: ${lastInputEvent}`;
    }
  };
  const recordPhase = (name: string, detail: string): void => {
    const line = `${((performance.now() - diagnosticStarted) / 1000).toFixed(1)} s · ${name}: ${detail}`;
    diagnosticLines.push(line);
    if (diagnosticPanel) showDiagnostic();
  };
  const timed = async <T>(name: string, action: Promise<T>): Promise<T> => {
    activePhase = name;
    recordPhase(name, 'in corso');
    let timeoutId = 0;
    try {
      const result = await Promise.race([action, new Promise<never>((_, reject) => {
        timeoutId = window.setTimeout(() => reject(new Error(`La fase “${name}” non è terminata entro 15 secondi.`)), 15_000);
      })]);
      window.clearTimeout(timeoutId);
      recordPhase(name, 'completata');
      return result;
    } catch (error) {
      window.clearTimeout(timeoutId);
      throw error;
    }
  };
  const showDiagnostic = (message = 'Diagnostica del lettore'): void => {
    if (!diagnosticPanel) {
      diagnosticPanel = document.createElement('div');
      diagnosticPanel.className = 'reader-diagnostics';
      readerShell.append(diagnosticPanel);
    }
    const sizes = `Contenitore: ${stage.clientWidth} × ${stage.clientHeight}px; iframe: ${stage.querySelector('iframe')?.clientWidth ?? 0} × ${stage.querySelector('iframe')?.clientHeight ?? 0}px`;
    const counters = `Padre ${JSON.stringify(inputCounts['documento padre'])} · iframe ${JSON.stringify(inputCounts['iframe epub.js'])}`;
    const details = [...diagnosticLines, `Build: ${__BUILD_VERSION__}`, sizes, `Posizione: CFI ${currentCfi}; sezione ${currentSection}; ${progressLabel.textContent}; locations ${epubBook?.locations.length() ?? 0}`, `Ultima navigazione: ${lastNavigation}; eventi relocated ${relocatedEvents}`, `Eventi tastiera ricevuti: ${keyboardEventsReceived}`, `Ultimo evento: ${lastInputEvent}`, `Eventi touch/pointer: ${counters}`];
    diagnosticPanel.innerHTML = `<strong>${escapeHtml(message)}</strong><div class="diagnostic-lines"><ul>${details.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul></div><p class="diagnostic-input-counters">${escapeHtml(counters)}</p><p class="diagnostic-last-event">Ultimo evento: ${escapeHtml(lastInputEvent)}</p><div class="diagnostic-actions"><button type="button" data-retry>Riprova</button><button type="button" data-copy>Copia diagnostica</button><button type="button" data-done>Chiudi</button></div>`;
    diagnosticPanel.querySelector<HTMLButtonElement>('[data-retry]')?.addEventListener('click', () => {
      void closeReader().then(() => void openBookReader(app, bookRow, onClose));
    });
    diagnosticPanel.querySelector<HTMLButtonElement>('[data-copy]')?.addEventListener('click', async (event) => {
      const button = event.currentTarget as HTMLButtonElement;
      const text = [`Diagnostica: ${message}`, ...details, `Eventi aggiornati: padre ${JSON.stringify(inputCounts['documento padre'])}; iframe ${JSON.stringify(inputCounts['iframe epub.js'])}`, `Ultimo evento aggiornato: ${lastInputEvent}`, `Fase corrente: ${activePhase}`].join('\n');
      try {
        await navigator.clipboard.writeText(text);
        button.textContent = 'Copiato';
      } catch {
        button.textContent = 'Copia non disponibile';
      }
    });
    diagnosticPanel.querySelector<HTMLButtonElement>('[data-done]')?.addEventListener('click', () => diagnosticPanel?.remove());
  };
  const slowLoadTimer = window.setTimeout(() => showDiagnostic('Il caricamento richiede più di 8 secondi.'), 8_000);
  const deviceId = getDeviceId();

  const setStatus = (message: string): void => {
    status.textContent = message;
    readerShell.classList.toggle('reader-warning', Boolean(message && /(non è stato possibile|non salvati|non disponibile)/iu.test(message)));
  };

  const updateProgressDisplay = (cfi: string): number => {
    if (!epubBook) return 0;
    const fraction = epubBook.locations.percentageFromCfi(cfi);
    const safeFraction = Number.isFinite(fraction) ? Math.max(0, Math.min(1, fraction)) : 0;
    progressLabel.textContent = `${Math.round(safeFraction * 100)}%`;
    return safeFraction;
  };

  const flushProgress = (): Promise<void> => {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
    const update = pendingProgress;
    pendingProgress = null;
    if (!update) return saveQueue;
    if (!navigator.onLine) {
      setStatus('Sei offline: il progresso resta sul cloud e non è stato salvato.');
      return saveQueue;
    }
    saveQueue = saveQueue.then(async () => {
      try {
        const updatedAt = await saveProgress(update);
        markProgressSeen(bookRow.id, updatedAt);
        setStatus(`Progresso salvato nel cloud · ${Math.round(update.percentage * 100)}%.`);
      } catch (error) {
        setStatus(error instanceof Error ? error.message : 'Non è stato possibile salvare il progresso.');
      }
    });
    return saveQueue;
  };

  const scheduleProgress = (cfi: string, immediate = false): void => {
    lastCfi = cfi;
    const percentage = updateProgressDisplay(cfi);
    pendingProgress = {
      bookId: bookRow.id,
      cfi,
      percentage,
      deviceId,
    };
    if (timer !== null) window.clearTimeout(timer);
    timer = immediate ? null : window.setTimeout(() => void flushProgress(), 2000);
    if (immediate) void flushProgress();
  };

  const flushCurrentProgress = async (): Promise<void> => {
    if (rendition) {
      try {
        const location = await rendition.currentLocation();
        if (location?.cfi) scheduleProgress(location.cfi, true);
      } catch {
        // The current location may not be available while epub.js is changing sections.
      }
    }
    await flushProgress();
  };

  const handleVisibility = (): void => {
    if (document.visibilityState === 'hidden') void flushCurrentProgress();
  };
  const handlePageHide = (): void => void flushCurrentProgress();
  const handleOnline = (): void => {
    if (lastCfi) scheduleProgress(lastCfi);
  };

  document.addEventListener('visibilitychange', handleVisibility);
  window.addEventListener('pagehide', handlePageHide);
  window.addEventListener('online', handleOnline);

  const closeReader = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    cancelResumePrompt?.();
    closeButton.disabled = true;
    document.removeEventListener('visibilitychange', handleVisibility);
    document.removeEventListener('keydown', keyHandler);
    window.removeEventListener('pagehide', handlePageHide);
    window.removeEventListener('online', handleOnline);
    if (rendition) await flushCurrentProgress();
    rendition?.destroy();
    epubBook?.destroy();
    app.innerHTML = '';
    onClose();
  };

  closeButton.addEventListener('click', () => void closeReader());
  const turnPage = (direction: 'previous' | 'next'): void => {
    readerShell.classList.remove('turn-next', 'turn-previous');
    void readerShell.offsetWidth;
    readerShell.classList.add(direction === 'next' ? 'turn-next' : 'turn-previous');
    const before = currentCfi;
    const beforeRelocated = relocatedEvents;
    const operation = direction === 'previous' ? rendition?.prev() : rendition?.next();
    lastNavigation = `${direction}: in corso`;
    void operation?.then(async () => {
      const location = await rendition?.currentLocation();
      currentCfi = location?.cfi ?? currentCfi;
      currentSection = String(location?.index ?? currentSection);
      lastNavigation = `${direction}: ${currentCfi !== before ? 'CFI cambiato' : 'CFI invariato'}; relocated ${relocatedEvents - beforeRelocated}`;
    }).catch((error: unknown) => {
      lastNavigation = `${direction}: errore ${error instanceof Error ? error.message : String(error)}`;
      setStatus('Non è stato possibile cambiare pagina.');
    });
  };
  const toggleControls = (): void => {
    readerShell.classList.toggle('controls-visible');
  };
  const keyHandler = (event: KeyboardEvent): void => {
    const key = event.key;
    if (!['ArrowRight', 'ArrowLeft', ' ', 'PageDown', 'PageUp'].includes(key)) return;
    const target = event.target as Element | null;
    if (target?.closest('button, select, input, textarea, summary')) return;
    event.preventDefault();
    keyboardEventsReceived += 1;
    if (key === 'ArrowLeft' || key === 'PageUp') turnPage('previous');
    else turnPage('next');
  };
  document.addEventListener('keydown', keyHandler);
  readerShell.querySelector<HTMLButtonElement>('#reader-menu-toggle')?.addEventListener('click', toggleControls);
  readerShell.querySelector<HTMLButtonElement>('#reader-diagnostic-button')?.addEventListener('click', () => showDiagnostic());

  const applyPreferences = (next: ReaderPreferences, reportLocation = true): void => {
    savedPreferences = next;
    saveReaderPreferences(next);
    readerShell.dataset.theme = next.theme;
    applyStatusBarTheme(next.theme);
    fontSizeLabel.textContent = `${next.fontSize}px`;
    if (rendition) {
      rendition.themes.select(next.theme);
      rendition.themes.fontSize(`${next.fontSize}px`);
      if (reportLocation) {
        void rendition.reportLocation().catch(() => setStatus('Impostazione aggiornata.'));
      }
    }
  };

  fontDownButton.addEventListener('click', () => {
    applyPreferences({ ...savedPreferences, fontSize: Math.max(14, savedPreferences.fontSize - 1) });
  });
  fontUpButton.addEventListener('click', () => {
    applyPreferences({ ...savedPreferences, fontSize: Math.min(30, savedPreferences.fontSize + 1) });
  });
  themeSelect.addEventListener('change', () => {
    const theme = themeSelect.value as ReaderTheme;
    if (theme === 'light' || theme === 'sepia' || theme === 'dark') {
      applyPreferences({ ...savedPreferences, theme });
    }
  });
  applyStatusBarTheme(preferences.theme);
  themeSelect.addEventListener('change', () => applyStatusBarTheme(savedPreferences.theme));
  enableReaderGestures(readerShell, stage, () => turnPage('previous'), () => turnPage('next'), toggleControls, (event) => recordInputEvent('documento padre', event));

  try {
    setStatus('Apro il libro…');
    const cached = await timed('Download completato (byte)', getCachedEpub(bookRow.drive_file_id).catch(() => null));
    let epubBytes = cached;
    if (!epubBytes) {
      setStatus('Scarico l’EPUB da Google Drive…');
      epubBytes = await timed('Download completato (byte)', downloadDriveEpub(bookRow.drive_file_id));
      recordPhase('Download completato (byte)', `${epubBytes.byteLength} byte`);
      try {
        await cacheEpub(bookRow.drive_file_id, epubBytes.slice(0));
      } catch {
        openingNotice = 'Questo dispositivo non ha potuto salvare una copia offline dell’EPUB.';
      }
    } else {
      setStatus('Apro l’EPUB salvato su questo dispositivo…');
    }
    if (closed) return;

    const epubModule = await import('epubjs');
    if (closed) return;
    epubBook = epubModule.default(epubBytes);
    await timed('book.ready', epubBook.ready);
    if (closed) return;
    const metadata = await epubBook.loaded.metadata;
    if (closed) return;
    const bookTitle = metadata.title?.trim() || bookRow.filename.replace(/\.epub$/iu, '');
    const bookAuthor = metadata.creator?.trim() || null;
    title.textContent = bookTitle;
    author.textContent = bookAuthor ?? '';
    if (!bookRow.metadata_read || !bookRow.title?.trim()) void updateBookMetadata(bookRow.id, bookTitle, bookAuthor).catch(() => {
      openingNotice = 'Metadati non salvati nel cloud: controlla la connessione e i permessi Supabase.';
    });
    setStatus('Apro la prima pagina…');
    const dimensions = stage.getBoundingClientRect();
    recordPhase('renderTo', `${Math.round(dimensions.width)} × ${Math.round(dimensions.height)} px`);
    rendition = epubBook.renderTo(stage, {
      flow: 'paginated',
      spread: 'none',
      width: Math.max(1, Math.round(dimensions.width)),
      height: Math.max(1, Math.round(dimensions.height)),
    });
    registerThemes(rendition);
    applyPreferences(savedPreferences, false);
    rendition.hooks.content.register((contents: Contents) => {
      enableIframeGestures(contents, () => turnPage('previous'), () => turnPage('next'), toggleControls, (event) => recordInputEvent('iframe epub.js', event), keyHandler);
      void contents.addStylesheetRules({
        img: { 'max-width': '100%', 'max-height': '100%', 'object-fit': 'contain' },
        html: { 'touch-action': 'pan-y', 'overflow-x': 'hidden' },
        body: { 'touch-action': 'pan-y', 'overflow-x': 'hidden' },
        '.epub-container, .epub-view': { 'overflow-x': 'hidden' },
      }, 'mundaneum-reader-images');
      document.querySelectorAll<HTMLElement>('#epub-stage .epub-container, #epub-stage .epub-view').forEach((element) => { element.style.overflowX = 'hidden'; });
    });
    rendition.on('relocated', (location: EpubLocation) => {
      relocatedEvents += 1;
      currentCfi = location.start.cfi;
      currentSection = String(location.start.index);
      updateProgressDisplay(location.start.cfi);
      if (ignoreFirstRelocation) {
        ignoreFirstRelocation = false;
        return;
      }
      scheduleProgress(location.start.cfi);
    });
    rendition.on('rendered', () => recordPhase('rendered', 'pagina creata'));

    await timed('display', rendition.display());
    recordPhase('display', 'prima pagina mostrata');
    setStatus(openingNotice);
    void epubBook.locations.generate(1000).then(() => {
      if (lastCfi) updateProgressDisplay(lastCfi);
      recordPhase('locations', 'percentuale pronta');
    }).catch((error: unknown) => recordPhase('locations', error instanceof Error ? error.message : 'errore'));
    void epubBook.loaded.navigation.then((toc) => renderToc(tableOfContents, toc.toc, (href) => {
      void rendition?.display(href).catch(() => setStatus('Non è stato possibile aprire questa sezione.'));
    })).catch(() => { tableOfContents.textContent = 'Indice non disponibile.'; });

    let remoteProgress: ProgressRow | null = null;
    try {
      remoteProgress = await timed('Lettura progresso remoto', getProgress(bookRow.id));
    } catch {
      openingNotice = 'Progresso cloud non disponibile; il libro si apre dall’inizio.';
      setStatus(openingNotice);
    }
    if (closed) return;

    let startCfi: string | undefined;
    if (remoteProgress) {
      const lastSeenAt = getProgressSeenAt(bookRow.id);
      const remoteUpdatedAt = Date.parse(remoteProgress.updated_at);
      const lastSeenTimestamp = lastSeenAt ? Date.parse(lastSeenAt) : Number.NaN;
      const remoteIsNewer = !lastSeenAt || !Number.isFinite(remoteUpdatedAt) ||
        !Number.isFinite(lastSeenTimestamp) || remoteUpdatedAt > lastSeenTimestamp;
      if (remoteProgress.device_id !== deviceId) {
        if (remoteIsNewer) {
          const resume = await askToResume(app, (cancel) => {
            cancelResumePrompt = cancel;
          });
          cancelResumePrompt = null;
          if (resume) startCfi = remoteProgress.cfi;
        }
      } else {
        startCfi = remoteProgress.cfi;
      }
      markProgressSeen(bookRow.id, remoteProgress.updated_at);
    }
    if (closed) return;

    if (startCfi) {
      try {
        await timed('Validazione CFI', epubBook.getRange(startCfi));
        await timed('Posizione ripristinata', rendition.display(startCfi));
        recordPhase('Posizione ripristinata', 'CFI valido');
      } catch {
        openingNotice = 'La posizione salvata non è valida; il libro parte dall’inizio.';
        recordPhase('Posizione ripristinata', 'CFI non valido, ignorato');
      }
    } else {
      recordPhase('Posizione ripristinata', 'nessun progresso remoto; inizio del libro');
    }
    if (closed) return;
    setStatus([openingNotice, remoteProgress && startCfi ? 'Progresso ripristinato dal cloud.' : '']
      .filter(Boolean).join(' · '));
    clearTimeout(slowLoadTimer);
    readerShell.querySelector('.reader-diagnostics')?.remove();
    diagnosticPanel = null;
    window.requestAnimationFrame(() => rendition?.resize(stage.clientWidth, stage.clientHeight));
  } catch (error) {
    if (!closed) {
      const message = error instanceof Error ? error.message : `Errore nella fase “${activePhase}”.`;
      setStatus(message);
      showDiagnostic(message);
    }
  } finally {
    clearTimeout(slowLoadTimer);
  }
}

function readerMarkup(book: BookRow, preferences: ReaderPreferences): string {
  const fallbackTitle = book.title?.trim() || book.filename.replace(/\.epub$/iu, '');
  return `
    <main class="reader-shell" data-theme="${preferences.theme}">
      <header class="reader-header reader-controls">
        <div class="reader-book-heading">
          <h1 id="reader-title">${escapeHtml(fallbackTitle)}</h1>
          <p id="reader-author" class="reader-author">${escapeHtml(book.author ?? '')}</p>
        </div>
        <button id="reader-close" class="reader-close" type="button" aria-label="Torna alla libreria">Chiudi</button>
      </header>
      <div class="reader-toolbar reader-controls">
        <details class="reader-toc">
          <summary>Indice</summary>
          <div id="reader-toc" class="reader-toc-list"><p>Caricamento dell’indice…</p></div>
        </details>
        <div class="reader-settings" aria-label="Impostazioni di lettura">
          <div class="font-controls" aria-label="Dimensione del testo">
            <button id="font-down" type="button" aria-label="Riduci carattere">A−</button>
            <span id="font-size-label">${preferences.fontSize}px</span>
            <button id="font-up" type="button" aria-label="Ingrandisci carattere">A+</button>
          </div>
          <label class="theme-control" for="reader-theme">
            <span>Tema</span>
            <select id="reader-theme" aria-label="Tema di lettura">
              <option value="light"${preferences.theme === 'light' ? ' selected' : ''}>Chiaro</option>
              <option value="sepia"${preferences.theme === 'sepia' ? ' selected' : ''}>Seppia</option>
              <option value="dark"${preferences.theme === 'dark' ? ' selected' : ''}>Scuro</option>
            </select>
          </label>
          <button id="reader-diagnostic-button" type="button">Diagnostica</button>
        </div>
      </div>
      <p id="reader-status" class="reader-status" role="status" aria-live="polite">Caricamento dell’EPUB…</p>
      <section class="reader-view" aria-label="Pagina del libro">
        <div id="epub-stage" class="epub-stage"></div>
      </section>
      <footer class="reader-footer">
        <span id="reader-progress" class="reader-progress">0%</span>
      </footer>
      <button id="reader-menu-toggle" class="reader-menu-toggle" type="button" aria-label="Mostra o nascondi i controlli">•••</button>
    </main>`;
}

function registerThemes(rendition: Rendition): void {
  for (const [name, style] of Object.entries(READER_THEMES)) {
    rendition.themes.register(name, style);
  }
}

function renderToc(
  container: HTMLDivElement,
  items: NavItem[],
  onSelect: (href: string) => void,
): void {
  if (items.length === 0) {
    container.innerHTML = '<p>Questo libro non contiene un indice.</p>';
    return;
  }
  container.innerHTML = `<ul class="toc-list">${items.map((item) => renderTocItem(item)).join('')}</ul>`;
  container.querySelectorAll<HTMLButtonElement>('[data-toc-href]').forEach((button) => {
    button.addEventListener('click', () => {
      const href = button.dataset.tocHref;
      if (href) onSelect(href);
      container.closest('details')?.removeAttribute('open');
    });
  });
}

function renderTocItem(item: NavItem): string {
  const children = item.subitems?.length
    ? `<ul>${item.subitems.map(renderTocItem).join('')}</ul>`
    : '';
  return `<li><button type="button" data-toc-href="${escapeHtml(item.href)}">${escapeHtml(item.label)}</button>${children}</li>`;
}

async function askToResume(
  app: HTMLDivElement,
  registerCancel: (cancel: () => void) => void,
): Promise<boolean> {
  return await new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'resume-overlay';
    overlay.innerHTML = `
      <section class="resume-dialog" role="dialog" aria-modal="true" aria-labelledby="resume-title">
        <h2 id="resume-title">Continua da dove eri su un altro dispositivo?</h2>
        <p>È stato trovato un progresso salvato su un altro dispositivo.</p>
        <div class="resume-actions">
          <button type="button" data-resume="yes">Sì</button>
          <button type="button" class="secondary" data-resume="no">No</button>
        </div>
      </section>`;
    const finish = (resume: boolean): void => {
      overlay.remove();
      resolve(resume);
    };
    overlay.querySelector<HTMLButtonElement>('[data-resume="yes"]')?.addEventListener('click', () => finish(true));
    overlay.querySelector<HTMLButtonElement>('[data-resume="no"]')?.addEventListener('click', () => {
      finish(false);
    });
    registerCancel(() => finish(false));
    app.append(overlay);
    overlay.querySelector<HTMLButtonElement>('[data-resume="yes"]')?.focus();
  });
}

function enableIframeGestures(
  contents: Contents,
  previous: () => void,
  next: () => void,
  toggleControls: () => void,
  onInput: (event: Event) => void,
  keyHandler: (event: KeyboardEvent) => void,
): void {
  const document = contents.document;
  const root = document.documentElement;
  root.style.touchAction = 'pan-y';
  root.style.overflowX = 'hidden';
  document.body.style.touchAction = 'pan-y';
  document.body.style.overflowX = 'hidden';
  document.body.style.overscrollBehaviorX = 'none';
  blockZoom(document);
  wirePageGestures(document, previous, next, toggleControls, onInput);
  document.addEventListener('keydown', keyHandler);
}

function enableReaderGestures(
  shell: HTMLElement,
  stage: HTMLElement,
  previous: () => void,
  next: () => void,
  toggleControls: () => void,
  onInput: (event: Event) => void,
): void {
  shell.style.touchAction = 'pan-y';
  stage.style.touchAction = 'pan-y';
  blockZoom(document);
  stage.style.background = 'transparent';
  stage.style.pointerEvents = 'auto';
  wirePageGestures(document, previous, next, toggleControls, onInput);
}

function blockZoom(target: Document): void {
  for (const eventName of ['gesturestart', 'gesturechange', 'gestureend']) {
    target.addEventListener(eventName, (event) => event.preventDefault(), { passive: false });
    target.defaultView?.addEventListener(eventName, (event) => event.preventDefault(), { passive: false });
  }
  target.addEventListener('touchstart', (event) => {
    if (event.touches.length > 1) event.preventDefault();
  }, { passive: false });
  target.addEventListener('touchmove', (event) => {
    if (event.touches.length > 1) event.preventDefault();
  }, { passive: false });
}

function wirePageGestures(
  target: Document,
  previous: () => void,
  next: () => void,
  toggleControls: () => void,
  onInput: (event: Event) => void,
): void {
  let pointerStart: { x: number; y: number; time: number; target: EventTarget | null; id: number } | null = null;
  let touchStart: { x: number; y: number; time: number; target: EventTarget | null; id: number } | null = null;
  let lastGestureAt = 0;
  const performGesture = (action: () => void): void => {
    if (Date.now() - lastGestureAt < 120) return;
    lastGestureAt = Date.now();
    action();
  };
  const applyZoneOrSwipe = (start: { x: number; y: number; time: number; target: EventTarget | null }, x: number, y: number, endTime: number): void => {
    const dx = x - start.x;
    const dy = y - start.y;
    if (Math.abs(dx) > 56 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      performGesture(() => { if (dx > 0) previous(); else next(); });
      return;
    }
    if (endTime - start.time > 450 || Math.hypot(dx, dy) > 14 || isControlTarget(start.target)) return;
    const width = target.documentElement.clientWidth;
    if (x < width / 3) performGesture(previous);
    else if (x > width * 2 / 3) performGesture(next);
    else performGesture(toggleControls);
  };
  target.addEventListener('pointerdown', (event) => {
    onInput(event);
    if (!event.isPrimary || event.button !== 0) return;
    pointerStart = { x: event.clientX, y: event.clientY, time: Date.now(), target: event.target, id: event.pointerId };
  });
  target.addEventListener('pointermove', (event) => {
    onInput(event);
    if (pointerStart?.id !== event.pointerId) return;
  });
  target.addEventListener('pointerup', (event) => {
    onInput(event);
    if (!pointerStart || pointerStart.id !== event.pointerId) return;
    const start = pointerStart;
    pointerStart = null;
    applyZoneOrSwipe(start, event.clientX, event.clientY, Date.now());
  });
  target.addEventListener('pointercancel', (event) => {
    onInput(event);
    if (pointerStart?.id === event.pointerId) pointerStart = null;
  });
  target.addEventListener('touchstart', (event) => {
    onInput(event);
    if (event.touches.length !== 1) { touchStart = null; return; }
    const touch = event.touches[0];
    touchStart = { x: touch.clientX, y: touch.clientY, time: Date.now(), target: event.target, id: touch.identifier };
  }, { passive: true });
  target.addEventListener('touchmove', (event) => {
    onInput(event);
    if (!touchStart) return;
    const touch = [...event.changedTouches].find((item) => item.identifier === touchStart?.id);
    if (!touch) return;
    const dx = touch.clientX - touchStart.x;
    const dy = touch.clientY - touchStart.y;
    if (Math.abs(dx) > 18 && Math.abs(dx) > Math.abs(dy) * 1.4) event.preventDefault();
  }, { passive: false });
  target.addEventListener('touchend', (event) => {
    onInput(event);
    if (!touchStart) return;
    const touch = [...event.changedTouches].find((item) => item.identifier === touchStart?.id);
    if (!touch) return;
    const start = touchStart;
    touchStart = null;
    applyZoneOrSwipe(start, touch.clientX, touch.clientY, Date.now());
  }, { passive: true });
  target.addEventListener('touchcancel', (event) => {
    onInput(event);
    touchStart = null;
  }, { passive: true });
}

function isControlTarget(target: EventTarget | null): boolean {
  const element = target as Element | null;
  return Boolean(element && typeof element.closest === 'function' && element.closest('button, select, summary, a, input, textarea, .reader-controls'));
}

function applyStatusBarTheme(theme: ReaderTheme): void {
  const themeColors: Record<ReaderTheme, string> = {
    light: '#fffefa',
    sepia: '#f4ecd8',
    dark: '#202629',
  };
  const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (themeColor) themeColor.content = themeColors[theme];
  const statusBar = document.querySelector<HTMLMetaElement>('meta[name="apple-mobile-web-app-status-bar-style"]');
  if (statusBar) statusBar.content = theme === 'dark' ? 'black-translucent' : 'default';
}

function escapeHtml(value: string): string {
  const element = document.createElement('span');
  element.textContent = value;
  return element.innerHTML;
}

