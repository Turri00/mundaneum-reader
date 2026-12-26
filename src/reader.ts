import type { Book, Contents, Location as EpubLocation, Rendition } from 'epubjs';
import { updateBookMetadata } from './data/books';
import { nextHighlightSyncCursor } from './data/highlightSyncCursor';
import { getCachedEpub, cacheEpub } from './data/epubCache';
import { downloadDriveEpub } from './data/driveProxy';
import { getProgress } from './data/progress';
import type { ProgressRow, ProgressUpdate } from './data/progress';
import {
  getHighlightsSince,
  type HighlightColor,
  type HighlightRow,
} from './data/highlights';
import {
  cacheRemoteHighlights, cacheRemoteProgress, drainOfflineQueue, enqueueOffline, getCachedProgress,
  getHighlightCache, getHighlightQueueStates, getQueueStats, OFFLINE_QUEUE_EVENT,
  type HighlightOperation, type QueueStats,
} from './data/offlineQueue';
import type { BookRow } from './data/books';
import { createReaderToc } from './readerToc';
import { createHighlightExport, loadMarkdownChapters } from './highlightExport';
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
type InputSource = string;
type PageDirection = 'previous' | 'next';

interface Point {
  x: number;
  y: number;
}

interface TocEdgeGesture {
  isStart: (point: Point) => boolean;
  open: () => void;
}

interface NavigationAction {
  source: string;
  start: Point | null;
  end: Point | null;
  zone: string;
  decision: string;
  hitElement: string;
}

interface NavigationLogEntry extends NavigationAction {
  at: string;
  width: number;
  height: number;
  call: 'prev()' | 'next()' | 'nessuna';
  outcome: string;
  beforeCfi: string;
  afterCfi: string;
  beforeSection: string;
  afterSection: string;
}

interface RenditionLayoutSnapshot {
  width?: number;
  columnWidth?: number;
  gap?: number;
  delta?: number;
  divisor?: number;
}

interface RenditionManagerSnapshot {
  layout?: RenditionLayoutSnapshot;
  container?: HTMLElement;
}

type CaretPointDocument = Omit<Document, 'caretRangeFromPoint'> & {
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
};

interface SelectionChangeDiagnostic {
  count: number;
  textLength: number;
  collapsed: boolean;
  at: string;
}

interface RenditionWithManager extends Rendition {
  manager?: RenditionManagerSnapshot;
}

interface HighlightSelectionSnapshot { cfiRange: string; textExcerpt: string; sectionIndex: number; timestamp: string; }
interface RenditionSectionContents { sectionIndex: number; document: Document; cfiFromRange(range: Range): string; }
type EpubCfiConstructor = new (cfi: string) => { spinePos: number };
interface CssHighlightRegistry {
  set(name: string, highlight: object): void;
  delete(name: string): boolean;
}
interface HighlightCapableWindow extends Window {
  Highlight?: new (...ranges: Range[]) => object;
  CSS?: { highlights?: CssHighlightRegistry };
}
interface SectionHighlightDiagnostic {
  rangesCreated: number;
  rangesFailed: number;
  registered: Record<HighlightColor, number>;
  available: boolean;
  lastError: string;
}

function createInputCounts(): Record<InputEventKind, number> {
  return { touchstart: 0, touchmove: 0, touchend: 0, touchcancel: 0, pointerdown: 0, pointermove: 0, pointerup: 0, pointercancel: 0 };
}

interface RgbColor { red: number; green: number; blue: number; alpha: number; }

function parseRgbColor(value: string): RgbColor | null {
  const match = value.match(/rgba?\(([^)]+)\)/iu);
  if (!match) return null;
  const values = match[1].split(/[\s,/]+/u).filter(Boolean).map(Number);
  if (values.length < 3 || values.slice(0, 3).some((component) => !Number.isFinite(component))) return null;
  return { red: values[0], green: values[1], blue: values[2], alpha: values[3] ?? 1 };
}

function colorContrastRatio(foreground: string, background: string): number | null {
  const text = parseRgbColor(foreground);
  const paper = parseRgbColor(background);
  if (!text || !paper) return null;
  const luminance = (color: RgbColor): number => {
    const linear = [color.red, color.green, color.blue].map((component) => {
      const srgb = component / 255;
      return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
  };
  const textLuminance = luminance(text);
  const backgroundLuminance = luminance(paper);
  return (Math.max(textLuminance, backgroundLuminance) + 0.05) / (Math.min(textLuminance, backgroundLuminance) + 0.05);
}

function readerThemeColors(theme: ReaderTheme): { ink: string; paper: string } {
  if (theme === 'dark') return { ink: '#e4e2dc', paper: '#202629' };
  if (theme === 'sepia') return { ink: '#493d2f', paper: '#f4ecd8' };
  return { ink: '#252a2f', paper: '#fffefa' };
}

function forcedReaderThemeCss(): string {
  return `html, body { color: var(--reader-ink) !important; background-color: var(--reader-paper) !important; }\nbody *:not(img):not(svg):not(video):not(canvas) { color: var(--reader-ink) !important; background-color: transparent !important; }\nbody { padding-left: max(12px, env(safe-area-inset-left)) !important; padding-right: max(12px, env(safe-area-inset-right)) !important; }`;
}

function inputCounterSummary(counts: Record<string, Record<InputEventKind, number>>): string {
  const parent = `Padre ${JSON.stringify(counts['documento padre'] ?? createInputCounts())}`;
  const frames = Object.keys(counts).filter((source) => source.startsWith('iframe sezione ')).sort()
    .map((source) => `${source} ${JSON.stringify(counts[source])}`);
  return [parent, ...frames].join(' · ');
}

function formatNavigationEntry(entry: NavigationLogEntry): string {
  const point = (value: Point | null): string => value ? `(${Math.round(value.x)},${Math.round(value.y)})` : '(n/d)';
  return `${entry.at} · ${entry.source} ${point(entry.start)}→${point(entry.end)} · container ${entry.width}×${entry.height} · ${entry.zone} · ${entry.decision} · ${entry.call} ${entry.outcome} · CFI ${entry.beforeCfi}→${entry.afterCfi} · sezione ${entry.beforeSection}→${entry.afterSection} · hit ${entry.hitElement}`;
}

function renderNavigationHistory(panel: HTMLDivElement, entries: NavigationLogEntry[]): void {
  const list = panel.querySelector<HTMLOListElement>('.diagnostic-history');
  if (!list) return;
  list.innerHTML = entries.map((entry) => `<li>${escapeHtml(formatNavigationEntry(entry))}</li>`).join('');
}

interface ThemeStyle {
  body: Record<string, string>;
  p: Record<string, string>;
  a: Record<string, string>;
}

const READER_THEMES: Record<ReaderTheme, ThemeStyle> = {
  light: {
    body: { color: '#252a2f', background: '#fffefa', 'font-family': 'Georgia, serif', 'line-height': '1.65', 'padding-left': 'max(12px, env(safe-area-inset-left))', 'padding-right': 'max(12px, env(safe-area-inset-right))' },
    p: { 'line-height': '1.65' },
    a: { color: '#315a67' },
  },
  sepia: {
    body: { color: '#493d2f', background: '#f4ecd8', 'font-family': 'Georgia, serif', 'line-height': '1.7', 'padding-left': 'max(12px, env(safe-area-inset-left))', 'padding-right': 'max(12px, env(safe-area-inset-right))' },
    p: { 'line-height': '1.7' },
    a: { color: '#76532e' },
  },
  dark: {
    body: { color: '#e4e2dc', background: '#202629', 'font-family': 'Georgia, serif', 'line-height': '1.7', 'padding-left': 'max(12px, env(safe-area-inset-left))', 'padding-right': 'max(12px, env(safe-area-inset-right))' },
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
  const emptyNotice = app.querySelector<HTMLDivElement>('#reader-empty-notice');
  const progressLabel = app.querySelector<HTMLSpanElement>('#reader-progress');
  const closeButton = app.querySelector<HTMLButtonElement>('#reader-close');
  const readerShell = app.querySelector<HTMLElement>('.reader-shell');
  const fontDownButton = app.querySelector<HTMLButtonElement>('#font-down');
  const fontUpButton = app.querySelector<HTMLButtonElement>('#font-up');
  const fontSizeLabel = app.querySelector<HTMLSpanElement>('#font-size-label');
  const themeSelect = app.querySelector<HTMLSelectElement>('#reader-theme');
  const flowSelect = app.querySelector<HTMLSelectElement>('#reader-flow');
  const tableOfContents = app.querySelector<HTMLDivElement>('#reader-toc');
  const tocOverlay = app.querySelector<HTMLElement>('#reader-toc-overlay');
  const tocButton = app.querySelector<HTMLButtonElement>('#reader-toc-button');
  if (!stage || !title || !author || !status || !emptyNotice || !progressLabel || !closeButton || !readerShell ||
      !fontDownButton || !fontUpButton || !fontSizeLabel || !themeSelect || !flowSelect || !tableOfContents || !tocOverlay || !tocButton) {
    return;
  }

  let epubBook: Book | null = null;
  let EpubCfi: EpubCfiConstructor | null = null;
  let rendition: Rendition | null = null;
  const toc = createReaderToc({
    overlay: tocOverlay, list: tableOfContents, openButton: tocButton,
    display: (href) => displayPage(href),
    compareCfi: (first, second) => rendition?.epubcfi.compare(first, second) ?? 0,
  });
  const tocEdge: TocEdgeGesture = {
    isStart: ({ x, y }) => {
      const rect = stage.getBoundingClientRect();
      return x >= rect.left && x <= rect.left + 28 && y >= rect.top && y <= rect.bottom;
    },
    open: toc.open,
  };
  let closed = false;
  let ignoreFirstRelocation = true;
  let pendingProgress: ProgressUpdate | null = null;
  let locationsReady = false;
  let displayedFraction: number | null = null;
  let displayedFractionOrigin: 'remota' | 'calcolata' | 'in attesa' = 'in attesa';
  let remoteProgress: ProgressRow | null = null;
  let remoteProgressLoaded = false;
  let openingPositionResolved = false;
  let cancelResumePrompt: (() => void) | null = null;
  let saveQueue = Promise.resolve();
  let savedPreferences = preferences;
  let openingNotice = '';
  const diagnosticStarted = performance.now();
  const diagnosticLines: string[] = [];
  let activePhase = 'Preparazione lettore';
  let diagnosticPanel: HTMLDivElement | null = null;
  const inputCounts: Record<InputSource, Record<InputEventKind, number>> = { 'documento padre': createInputCounts() };
  const sectionHookRuns = new Map<number, number>();
  const sectionListenerCounts = new Map<number, number>();
  const sectionProbeCounts = new Map<number, { documentElement: number; window: number }>();
  const sectionRenditionTouchCounts = new Map<number, { touchstart: number; touchend: number }>();
  const selectionChangeListeners = new WeakSet<Document>();
  const sectionSelectionChanges = new Map<number, SelectionChangeDiagnostic>();
  let lastIframeTouchStyles = 'nessun touchstart nell’iframe';
  let lastSelectionTest = 'non eseguito';
  let lastSelectedIframeText = 'nessun testo selezionato';
  let lastLongPressWord = 'nessuna';
  let lastLongPressCoordinates = 'coordinate non disponibili';
  let lastLongPressOutcome = 'in attesa';
  let parentSelectionChangeEvents = 0;
  let selectionTextTimer = 0;
  let contentHookRuns = 0;
  let totalIframeListenerAttachments = 0;
  const countedEvents = new WeakSet<Event>();
  let lastInputEvent = 'nessun evento';
  let lastTouchedElement = 'nessuno';
  let keyboardEventsReceived = 0;
  let currentCfi = 'non disponibile';
  progressLabel.textContent = '—';
  progressLabel.textContent = '—';
  let currentSection = 'non disponibile';
  let currentColumnIndex = 'non disponibile';
  let relocatedEvents = 0;
  let selectionMode = false;
  const savedHighlights: HighlightRow[] = [];
  let exportBook = { title: bookRow.title || bookRow.filename.replace(/\.epub$/iu, ''), author: bookRow.author };
  let editingHighlightId: string | null = null;
  const localHighlightEdits = new Set<string>();
  const removingHighlights = new Set<string>();
  const deferredHighlightUpdates = new Map<string, HighlightRow>();
  let syncCursor: string | null = null;
  let syncAgainAfterFlight = false;
  let queueStats: QueueStats = { pending: 0, failed: 0, lastFlush: null, lastError: null };
  let queuedHighlightStates = new Map<string, 'pending' | 'failed'>();
  let lastSyncCompletedAt = 'mai';
  let lastSyncError = 'nessuno';
  let lastSyncCounts = { received: 0, added: 0, modified: 0, deleted: 0 };
  let lastSyncStartedAt = 0;
  let highlightSyncInFlight: Promise<void> | null = null;
  let highlightSyncTimer = 0;
  let synchronizeHighlights: (force?: boolean) => Promise<void> = async () => undefined;
  let openHighlightEditor: (item: HighlightRow) => void = () => undefined;
  let deleteHighlight: (id: string) => Promise<void> = async () => undefined;
  let highlightToastTimer = 0;
  const sectionHighlightRanges = new Map<number, Map<string, Range>>();
  const sectionHighlightDiagnostics = new Map<number, SectionHighlightDiagnostic>();
  const fallbackHighlightIds = new Set<string>();
  let fallbackToastShown = false;
  let cssHighlightsAvailable = false;
  let selectionSnapshot: HighlightSelectionSnapshot | null = null;
  let pendingHighlight: HighlightSelectionSnapshot | null = null;
  let existingSelectionHighlightId: string | null = null;
  let highlightAttempt = 'nessun tentativo';
  let highlightResult = 'in attesa';
  let lastHighlightError = 'nessuno';
  let readerFlow: 'paginated' | 'scrolled' = 'paginated';
  const relocationWaiters = new Set<() => void>();
  const navigationHistory: NavigationLogEntry[] = [];
  const renderingHistory: string[] = [];
  const recoveryAttempted = new Set<string>();
  const recoveryInProgress = new Set<string>();
  let navigationBusy = false;
  let queuedNavigation: { run: () => Promise<void>; resolve: () => void; reject: (error: unknown) => void } | null = null;
  const startNavigation = async (job: { run: () => Promise<void>; resolve: () => void; reject: (error: unknown) => void }): Promise<void> => {
    navigationBusy = true;
    try {
      await job.run();
      job.resolve();
    } catch (error) {
      job.reject(error);
    } finally {
      navigationBusy = false;
      const next = queuedNavigation;
      queuedNavigation = null;
      if (next) void startNavigation(next);
    }
  };
  const runNavigation = (run: () => Promise<void>): Promise<void> => new Promise((resolve, reject) => {
    const job = { run, resolve, reject };
    if (!navigationBusy) {
      void startNavigation(job);
    } else if (!queuedNavigation) {
      queuedNavigation = job;
    } else {
      resolve();
    }
  });
  const gestureIndicator = document.createElement('div');
  gestureIndicator.className = 'reader-gesture-debug';
  gestureIndicator.setAttribute('aria-hidden', 'true');
  gestureIndicator.hidden = true;
  gestureIndicator.innerHTML = '<i></i><span></span>';
  readerShell.append(gestureIndicator);
  let gestureIndicatorTimer = 0;
  const showGestureIndicator = (source: InputSource, x: number, y: number, label: string): void => {
    let viewX = x;
    let viewY = y;
    if (source.startsWith('iframe sezione ')) {
      const frameRect = stage.querySelector('iframe')?.getBoundingClientRect();
      if (frameRect) { viewX += frameRect.left; viewY += frameRect.top; }
    }
    gestureIndicator.querySelector('span')!.textContent = label;
    gestureIndicator.style.left = `${Math.round(viewX)}px`;
    gestureIndicator.style.top = `${Math.round(viewY)}px`;
    gestureIndicator.hidden = false;
    gestureIndicator.classList.add('visible');
    window.clearTimeout(gestureIndicatorTimer);
    gestureIndicatorTimer = window.setTimeout(() => {
      gestureIndicator.classList.remove('visible');
      gestureIndicator.hidden = true;
    }, 2_000);
  };
  const recordInputEvent = (source: InputSource, event: Event, hitElement?: string): void => {
    if (event.type === 'touchmove' || event.type === 'pointermove') return;
    if (countedEvents.has(event)) return;
    countedEvents.add(event);
    if (!inputCounts[source]) inputCounts[source] = createInputCounts();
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
    if (hitElement) lastTouchedElement = `${source}: ${hitElement}`;
    if (kind === 'touchstart') showGestureIndicator(source, x, y, 'tocco in corso');
    if (diagnosticPanel) {
      const counters = diagnosticPanel.querySelector<HTMLElement>('.diagnostic-input-counters');
      const lastEvent = diagnosticPanel.querySelector<HTMLElement>('.diagnostic-last-event');
      if (counters) counters.textContent = inputCounterSummary(inputCounts);
      if (lastEvent) lastEvent.textContent = `Ultimo evento: ${lastInputEvent}`;
      const hit = diagnosticPanel.querySelector<HTMLElement>('.diagnostic-hit-element');
      if (hit) hit.textContent = `Elemento al touchstart: ${lastTouchedElement}`;
      const hooks = diagnosticPanel.querySelector<HTMLElement>('.diagnostic-hook-counts');
      if (hooks) hooks.textContent = hookCountSummary();
    }
  };
  const hookCountSummary = (): string => `Hook content eseguiti: ${contentHookRuns}; listener iframe agganciati: ${totalIframeListenerAttachments}`;
  const selectionSummary = (): string => {
    const sectionCounts = [...sectionSelectionChanges.entries()].sort(([a], [b]) => a - b)
      .map(([section, value]) => `sezione ${section}: ${value.count}`).join(' · ') || 'nessuna sezione';
    const latest = [...sectionSelectionChanges.values()].filter((entry) => entry.count > 0)
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
    const lastChange = latest
      ? `${latest.textLength} caratteri; collassata ${latest.collapsed ? 'sì' : 'no'}; ${new Date(latest.at).toLocaleTimeString('it-IT')}`
      : 'nessun selectionchange';
    return `Selezione: modalità ${selectionMode ? 'sì' : 'no'}; selectionchange iframe per sezione ${sectionCounts}; selectionchange documento padre ${parentSelectionChangeEvents}; ultimo testo ${lastChange}; ultimo touchstart iframe ${lastIframeTouchStyles}; Test selezione: ${lastSelectionTest}`;
  };
  const updateSelectionDiagnostic = (): void => {
    const output = diagnosticPanel?.querySelector<HTMLElement>('.diagnostic-selection-summary');
    if (output) output.textContent = selectionSummary();
    const textOutput = diagnosticPanel?.querySelector<HTMLElement>('.diagnostic-selected-iframe-text');
    if (textOutput) textOutput.textContent = `Ultimo testo selezionato nell’iframe: ${lastSelectedIframeText}`;
  };
  const progressDiagnosticSummary = (): string => {
    const fraction = displayedFraction === null ? progressLabel.textContent ?? '—' : `${progressLabel.textContent} (${displayedFraction.toFixed(4)})`;
    return `Locations pronte ${locationsReady ? 'sì' : 'no'}; percentuale mostrata ${fraction}; origine ${displayedFractionOrigin}`;
  };
  const updateProgressDiagnostic = (): void => {
    const output = diagnosticPanel?.querySelector<HTMLElement>('.diagnostic-progress-summary');
    if (output) output.textContent = progressDiagnosticSummary();
  };
  const actionBar = readerShell.querySelector<HTMLElement>('#highlight-action-bar');
  const notePanel = readerShell.querySelector<HTMLElement>('#highlight-note-panel');
  const noteInput = readerShell.querySelector<HTMLTextAreaElement>('#highlight-note-input');
  const noteColor = readerShell.querySelector<HTMLSelectElement>('#highlight-note-color');
  const editorColors = readerShell.querySelector<HTMLDivElement>('#highlight-edit-colors');
  const selectionRemove = actionBar?.querySelector<HTMLButtonElement>('[data-highlight-remove]');
  const highlightPanel = readerShell.querySelector<HTMLElement>('#reader-highlights-panel');
  const highlightList = readerShell.querySelector<HTMLDivElement>('#reader-highlights-list');
  const highlightsButton = readerShell.querySelector<HTMLButtonElement>('#reader-highlights-button');
  const updateHighlightCount = (): void => {
    if (highlightsButton) highlightsButton.textContent = `Evidenziazioni (${savedHighlights.filter((item) => !item.deleted_at).length})`;
  };
  const showHighlightToast = (message: string, action?: { label: string; run: () => void }, duration = 3_000): void => {
    let toast = readerShell.querySelector<HTMLDivElement>('.highlight-toast');
    if (!toast) { toast = document.createElement('div'); toast.className = 'highlight-toast'; toast.setAttribute('role', 'status'); readerShell.append(toast); }
    const safeMessage = /(?:\{\s*\w+\s*:|function\s*\(|=>|\.js:\d+:\d+)/u.test(message)
      ? 'Errore durante l’elaborazione dell’evidenziazione.'
      : message.replace(/\s+/gu, ' ').slice(0, 120);
    toast.replaceChildren();
    const text = document.createElement('span');
    text.textContent = safeMessage;
    toast.append(text);
    if (action) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'highlight-toast-action';
      button.textContent = action.label;
      button.addEventListener('click', action.run, { once: true });
      toast.append(button);
    }
    toast.classList.toggle('has-action', Boolean(action));
    toast.classList.add('visible');
    window.clearTimeout(highlightToastTimer);
    highlightToastTimer = window.setTimeout(() => toast?.classList.remove('visible'), duration);
    if (diagnosticPanel) showDiagnostic();
  };
  const activeSectionContents = (sectionIndex: number, frameDocument?: Document): RenditionSectionContents | null => {
    if (!rendition) return null;
    const contents = (rendition as unknown as { getContents(): RenditionSectionContents[] }).getContents();
    return contents.find((item) => item.sectionIndex === sectionIndex && (!frameDocument || item.document === frameDocument)) ?? null;
  };
  const updateSelectionSnapshot = (frameDocument: Document): void => {
    const selection = frameDocument.getSelection();
    if (!selection || selection.isCollapsed || !selection.toString().trim() || selection.rangeCount === 0) return;
    const sectionIndex = Number(frameDocument.documentElement.getAttribute('data-reader-section'));
    if (!Number.isInteger(sectionIndex)) return;
    const contents = activeSectionContents(sectionIndex, frameDocument);
    if (!contents) return;
    try {
      const selectedRange = selection.getRangeAt(0);
      selectionSnapshot = { cfiRange: contents.cfiFromRange(selectedRange), textExcerpt: selection.toString().trim(), sectionIndex, timestamp: new Date().toISOString() };
      existingSelectionHighlightId = null;
      for (const [id, range] of sectionHighlightRanges.get(sectionIndex) ?? []) {
        try {
          if (range.isPointInRange(selectedRange.startContainer, selectedRange.startOffset) &&
              range.isPointInRange(selectedRange.endContainer, selectedRange.endOffset)) {
            existingSelectionHighlightId = id;
            break;
          }
        } catch { /* The range may belong to a previous document. */ }
      }
      if (selectionRemove) selectionRemove.hidden = !existingSelectionHighlightId;
      updateHighlightDiagnostic();
    } catch (error) {
      highlightResult = `errore CFI: ${error instanceof Error ? error.message : String(error)}`;
    }
  };
  const sectionHighlightSummary = (): string => [...sectionHighlightDiagnostics.entries()].sort(([a], [b]) => a - b)
    .map(([index, value]) => `sezione ${index}: Range ${value.rangesCreated}, falliti ${value.rangesFailed}, registrati ${JSON.stringify(value.registered)}, errore ${value.lastError}`).join(' · ') || 'nessuna sezione processata';
  const highlightDiagnostic = (): string => `Evidenziazioni: ultimo tentativo ${highlightAttempt}, colore ${highlightColorAttempt}, esito ${highlightResult}; CSS.highlights nell’iframe ${cssHighlightsAvailable ? 'sì' : 'no'}; caricate ${savedHighlights.filter((item) => !item.deleted_at).length}; ${sectionHighlightSummary()}; sync ${lastSyncCompletedAt}, syncCursor ${syncCursor ?? 'vuoto'}, righe ricevute ${lastSyncCounts.received}, nuove ${lastSyncCounts.added}, modificate ${lastSyncCounts.modified}, cancellate ${lastSyncCounts.deleted}, errore sync ${lastSyncError}; ultimo errore ${lastHighlightError}`;
  const queueDiagnostic = (): string => `Coda offline: in attesa ${queueStats.pending}, fallite ${queueStats.failed}, ultimo svuotamento ${queueStats.lastFlush ? new Date(queueStats.lastFlush).toLocaleString('it-IT') : 'mai'}, ultimo errore ${queueStats.lastError ?? 'nessuno'}, online ${navigator.onLine ? 'sì' : 'no'}`;
  let highlightColorAttempt = '—';
  const updateHighlightDiagnostic = (): void => {
    const output = diagnosticPanel?.querySelector<HTMLElement>('.diagnostic-highlight-summary');
    if (output) output.textContent = highlightDiagnostic();
  };
  const updateHighlightPosition = (): void => {
    if (!actionBar || !selectionMode) return;
    const frame = stage.querySelector<HTMLIFrameElement>('iframe');
    const selection = frame?.contentDocument?.getSelection();
    if (!selection || selection.isCollapsed || !selection.toString().trim() || selection.rangeCount === 0) {
      actionBar.hidden = true;
      return;
    }
    const frameRect = frame?.getBoundingClientRect();
    const rangeRect = selection.getRangeAt(0).getBoundingClientRect();
    if (!frameRect || !rangeRect.width || !rangeRect.height) { actionBar.hidden = true; return; }
    actionBar.hidden = false;
    const safe = 12;
    const rect = actionBar.getBoundingClientRect();
    const left = Math.max(safe, Math.min(window.innerWidth - rect.width - safe, frameRect.left + rangeRect.left + rangeRect.width / 2 - rect.width / 2));
    const top = frameRect.top + rangeRect.top;
    const bottom = frameRect.top + rangeRect.bottom;
    const above = top - rect.height - 10 >= safe + (Number.parseFloat(getComputedStyle(readerShell).getPropertyValue('--safe-top')) || 0);
    const y = above ? top - rect.height - 10 : bottom + 10;
    actionBar.style.left = `${left}px`;
    actionBar.style.top = `${Math.max(safe, Math.min(window.innerHeight - rect.height - safe, y))}px`;
  };
  const refreshSelectedIframeText = (): void => {
    const frameDocument = stage.querySelector<HTMLIFrameElement>('iframe')?.contentDocument;
    const selectedText = frameDocument?.getSelection()?.toString() ?? '';
    if (frameDocument) updateSelectionSnapshot(frameDocument);
    lastSelectedIframeText = selectedText
      ? JSON.stringify(selectedText.slice(0, 60))
      : 'nessun testo selezionato';
    updateSelectionDiagnostic();
    updateHighlightPosition();
  };
  const handleParentSelectionChange = (): void => {
    parentSelectionChangeEvents += 1;
    updateSelectionDiagnostic();
  };
  document.addEventListener('selectionchange', handleParentSelectionChange);
  const renditionTouchSummary = (): string => [...sectionRenditionTouchCounts.keys()].sort((a, b) => a - b)
    .map((section) => `sezione ${section}: ${JSON.stringify(sectionRenditionTouchCounts.get(section))}`).join(' · ') || 'nessun evento rendition';
  const updateRenditionTouchCount = (section: number, kind: 'touchstart' | 'touchend'): void => {
    const counts = sectionRenditionTouchCounts.get(section) ?? { touchstart: 0, touchend: 0 };
    counts[kind] += 1;
    sectionRenditionTouchCounts.set(section, counts);
    const output = diagnosticPanel?.querySelector<HTMLElement>('.diagnostic-rendition-events');
    if (output) output.textContent = `Eventi touch rendition: ${renditionTouchSummary()}`;
  };
  const hideDiagnostic = (): void => {
    diagnosticPanel?.remove();
    diagnosticPanel = null;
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
  const recordRenderingEvent = (detail: string): void => {
    renderingHistory.push(`${((performance.now() - diagnosticStarted) / 1000).toFixed(1)} s · ${detail}`);
    if (renderingHistory.length > 30) renderingHistory.shift();
    const list = diagnosticPanel?.querySelector<HTMLOListElement>('.diagnostic-rendering-history');
    if (list) list.innerHTML = renderingHistory.map((line) => `<li>${escapeHtml(line)}</li>`).join('');
  };
  const layoutSnapshot = (): string => {
    const stageRect = stage.getBoundingClientRect();
    const stageStyle = getComputedStyle(stage);
    const manager = (rendition as RenditionWithManager | null)?.manager;
    const layout = manager?.layout;
    const managerContainer = manager?.container;
    const managerStyle = managerContainer ? getComputedStyle(managerContainer) : null;
    const epubContainer = stage.querySelector<HTMLElement>('.epub-container');
    const epubView = stage.querySelector<HTMLElement>('.epub-view');
    const iframe = stage.querySelector<HTMLIFrameElement>('iframe');
    const iframeRect = iframe?.getBoundingClientRect();
    let textRect = 'nessun rettangolo di testo nel viewport';
    let visibleText = false;
    let visibleTextRectCount = 0;
    let lowContrastRectCount = 0;
    let invisibleTextRectCount = 0;
    let visibleImageCount = 0;
    let backgroundImageCount = 0;
    let largestImage = 'nessuna';
    const textStyles = new Map<string, number>();
    const backgroundImages: string[] = [];
    const visibleImageDetails: string[] = [];
    if (iframe?.contentDocument?.body && iframeRect) {
      const frameDocument = iframe.contentDocument;
      const body = frameDocument.body;
      const walker = frameDocument.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node) {
        if (node.textContent?.trim()) {
          const range = frameDocument.createRange();
          range.selectNodeContents(node);
          const element = node.parentElement;
          const style = element ? frameDocument.defaultView?.getComputedStyle(element) : null;
          let ancestor = element;
          let effectiveBackground = 'rgb(255, 255, 255)';
          let foundBackground = false;
          let cumulativeOpacity = 1;
          let effectiveVisibility = 'visible';
          const ancestorStates: string[] = [];
          while (ancestor) {
            const ancestorStyle = frameDocument.defaultView?.getComputedStyle(ancestor);
            if (!ancestorStyle) break;
            cumulativeOpacity *= Number.parseFloat(ancestorStyle.opacity) || 0;
            if (ancestorStyle.visibility !== 'visible' || ancestorStyle.display === 'none') effectiveVisibility = `${ancestorStyle.visibility}/${ancestorStyle.display}`;
            ancestorStates.push(`${ancestor.tagName.toLowerCase()} opacity=${ancestorStyle.opacity} visibility=${ancestorStyle.visibility}`);
            const background = parseRgbColor(ancestorStyle.backgroundColor);
            if (!foundBackground && background && background.alpha > 0) {
              effectiveBackground = ancestorStyle.backgroundColor;
              foundBackground = true;
            }
            ancestor = ancestor.parentElement;
          }
          const foreground = style?.color ?? 'sconosciuto';
          const contrast = colorContrastRatio(foreground, effectiveBackground);
          const contrastText = contrast === null ? 'n/d' : contrast.toFixed(2);
          const ancestryText = `opacity effettiva=${cumulativeOpacity.toFixed(2)} visibility=${effectiveVisibility}; antenati=${ancestorStates.join('/')}`;
          const groupKey = `testo=${foreground}; sfondo=${effectiveBackground}; contrasto=${contrastText}; ${ancestryText}`;
          const styleCount = textStyles.get(groupKey) ?? 0;
          textStyles.set(groupKey, styleCount + 1);
          for (const rect of [...range.getClientRects()]) {
            const localVisible = rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 && rect.left < iframe.clientWidth && rect.top < iframe.clientHeight;
            if (!localVisible) continue;
            const viewportRect = { left: iframeRect.left + rect.left, top: iframeRect.top + rect.top, right: iframeRect.left + rect.right, bottom: iframeRect.top + rect.bottom };
            const inViewport = viewportRect.right > 0 && viewportRect.bottom > 0 && viewportRect.left < window.innerWidth && viewportRect.top < window.innerHeight;
            if (!inViewport) continue;
            visibleTextRectCount += 1;
            const readable = cumulativeOpacity > 0.01 && effectiveVisibility === 'visible' && (contrast === null || contrast > 1.15);
            if (readable) visibleText = true;
            else if (contrast !== null && contrast <= 1.15) lowContrastRectCount += 1;
            else invisibleTextRectCount += 1;
            if (textRect === 'nessun rettangolo di testo nel viewport') {
              textRect = `iframe (${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)},${Math.round(rect.height)}) → viewport (${Math.round(viewportRect.left)},${Math.round(viewportRect.top)},${Math.round(rect.width)},${Math.round(rect.height)})`;
            }
          }
        }
        node = walker.nextNode();
      }
      for (const image of [...body.querySelectorAll('img')]) {
        const rect = image.getBoundingClientRect();
        const inFrame = rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 && rect.left < iframe.clientWidth && rect.top < iframe.clientHeight;
        const inViewport = iframeRect.left + rect.right > 0 && iframeRect.top + rect.bottom > 0 && iframeRect.left + rect.left < window.innerWidth && iframeRect.top + rect.top < window.innerHeight;
        if (inFrame && inViewport) {
          visibleImageCount += 1;
          if (visibleImageDetails.length < 10) visibleImageDetails.push(`${image.naturalWidth}×${image.naturalHeight} complete=${image.complete}`);
        }
      }
      const images = [...body.querySelectorAll('img')].map((image) => `${image.naturalWidth}×${image.naturalHeight}`);
      largestImage = images.sort((left, right) => {
        const area = (value: string): number => value.split('×').map(Number).reduce((product, dimension) => product * dimension, 1);
        return area(right) - area(left);
      })[0] ?? 'nessuna';
      for (const element of [frameDocument.documentElement, body, ...body.querySelectorAll<HTMLElement>('*')]) {
        const backgroundImage = frameDocument.defaultView?.getComputedStyle(element).backgroundImage;
        if (backgroundImage && backgroundImage !== 'none') {
          backgroundImageCount += 1;
          if (backgroundImages.length < 12) backgroundImages.push(`${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ''}: background-image presente`);
        }
      }
    }
    const scrollLeft = `manager=${managerContainer?.scrollLeft ?? 'n/d'}, stage=${stage.scrollLeft}, iframe=${iframe?.contentDocument?.documentElement.scrollLeft ?? 'n/d'}`;
    const translateX = `manager=${managerStyle?.transform ?? 'n/d'}, epub-container=${epubContainer ? getComputedStyle(epubContainer).transform : 'n/d'}, epub-view=${epubView ? getComputedStyle(epubView).transform : 'n/d'}, stage=${getComputedStyle(stage).transform}`;
    const textStyleSummary = [...textStyles.entries()].slice(0, 12).map(([style, count]) => `${count} nodo/i ${style}`).join(' || ') || 'nessun nodo di testo visibile';
    return `layout epub.js width=${layout?.width ?? 'n/d'}, columnWidth=${layout?.columnWidth ?? 'n/d'}, gap=${layout?.gap ?? 'n/d'}, delta=${layout?.delta ?? 'n/d'}, divisor=${layout?.divisor ?? 'n/d'}; stage rect=${stageRect.width.toFixed(1)}px computed=${stageStyle.width} client=${stage.clientWidth}px padding=${stageStyle.paddingLeft}/${stageStyle.paddingRight} box-sizing=${stageStyle.boxSizing}; iframe=${iframeRect?.width.toFixed(1) ?? 'n/d'}px scrollLeft ${scrollLeft}; translateX ${translateX}; colonna mostrata=${currentColumnIndex}; rettangoli testo visibili=${visibleTextRectCount}, leggibili=${visibleText ? 'sì' : 'no'}, contrasto quasi nullo=${lowContrastRectCount}, invisibili=${invisibleTextRectCount}, primo rect=${textRect}; stili/contrasto/antenati=${textStyleSummary}; immagini visibili=${visibleImageCount} [${visibleImageDetails.join(', ')}]; background-image=${backgroundImageCount} elementi [${backgroundImages.join(', ')}]; immagine più grande=${largestImage}`;
  };
  const inspectVisiblePage = async (trigger: string): Promise<void> => {
    const iframe = stage.querySelector<HTMLIFrameElement>('iframe');
    let iframeVisible = false;
    let hasVisibleText = false;
    let snapshot = 'layout non disponibile';
    let result = 'vuota';
    try {
      if (iframe) {
        const frameRect = iframe.getBoundingClientRect();
        iframeVisible = frameRect.width > 0 && frameRect.height > 0 && frameRect.bottom > 0 && frameRect.right > 0 && frameRect.top < window.innerHeight && frameRect.left < window.innerWidth;
        snapshot = layoutSnapshot();
        const visibleImageCount = Number(snapshot.match(/immagini visibili=(\d+)/u)?.[1] ?? 0);
        hasVisibleText = snapshot.includes('leggibili=sì') || visibleImageCount > 0;
      }
      result = iframeVisible && hasVisibleText ? 'visibile' : 'vuota: nessun testo leggibile né immagine visibile';
    } catch {
      result = 'vuota (documento iframe non accessibile)';
    }
    const viewCount = stage.querySelectorAll('.epub-view').length;
    const renditionViews = rendition?.views().length ?? 0;
    const detail = `${trigger}: sezione ${currentSection}, viste DOM ${viewCount}, viste rendition ${renditionViews}, controllo ${result}; ${snapshot}`;
    recordRenderingEvent(detail);
    if (result === 'visibile') return;
    const cfi = currentCfi;
    if (cfi && cfi !== 'non disponibile' && !recoveryAttempted.has(cfi)) {
      recoveryAttempted.add(cfi);
      recoveryInProgress.add(cfi);
      recordRenderingEvent(`Recupero automatico: display(CFI ${cfi}) avviato.`);
      try {
        await displayPage(cfi);
        recoveryInProgress.delete(cfi);
        window.setTimeout(() => void inspectVisiblePage('dopo recupero automatico'), 300);
      } catch (error) {
        recoveryInProgress.delete(cfi);
        recordRenderingEvent(`Recupero automatico fallito: ${error instanceof Error ? error.message : String(error)}.`);
        showReloadNotice('La pagina non è visibile. Puoi ricaricarla senza chiudere il libro.');
      }
    } else if (cfi && recoveryInProgress.has(cfi)) {
      recordRenderingEvent(`Recupero ancora in corso per CFI ${cfi}.`);
    } else {
      recordRenderingEvent(`Recupero automatico già tentato per CFI ${cfi}.`);
      showReloadNotice('La pagina non è visibile. Puoi ricaricarla senza chiudere il libro.');
    }
  };
  const markBlankPage = (): void => {
    recordRenderingEvent(`PAGINA BIANCA SEGNATA · ${new Date().toLocaleString('it-IT')} · build ${__BUILD_VERSION__} · sezione ${currentSection} · CFI ${currentCfi} · percentuale ${progressLabel.textContent}; ${layoutSnapshot()}`);
  };
  const scheduleVisibilityCheck = (trigger: string): void => {
    window.setTimeout(() => void inspectVisiblePage(trigger), 300);
  };
  const selectionStyleCss = 'html, body, body * { -webkit-user-select: text !important; user-select: text !important; -webkit-touch-callout: default !important; }';
  const applySelectionStyles = (frameDocument: Document, enabled: boolean): void => {
    frameDocument.getElementById('mundaneum-reader-selection')?.remove();
    if (!enabled) return;
    const style = frameDocument.createElement('style');
    style.id = 'mundaneum-reader-selection';
    style.textContent = selectionStyleCss;
    (frameDocument.head ?? frameDocument.documentElement).append(style);
  };
  const attachSelectionDiagnostics = (frameDocument: Document, sectionIndex: number): void => {
    if (!sectionSelectionChanges.has(sectionIndex)) {
      sectionSelectionChanges.set(sectionIndex, { count: 0, textLength: 0, collapsed: true, at: '' });
    }
    if (!selectionChangeListeners.has(frameDocument)) {
      selectionChangeListeners.add(frameDocument);
      frameDocument.addEventListener('selectionchange', () => {
        const selection = frameDocument.getSelection();
        const previous = sectionSelectionChanges.get(sectionIndex) ?? { count: 0, textLength: 0, collapsed: true, at: '' };
        sectionSelectionChanges.set(sectionIndex, {
          count: previous.count + 1,
          textLength: selection?.toString().length ?? 0,
          collapsed: selection?.isCollapsed ?? true,
          at: new Date().toISOString(),
        });
        updateSelectionDiagnostic();
        updateSelectionSnapshot(frameDocument);
        refreshSelectedIframeText();
        updateHighlightPosition();
      });
    }
    frameDocument.addEventListener('touchstart', (event) => {
      const touchEvent = event as TouchEvent;
      const touch = touchEvent.touches[0];
      if (!touch) return;
      const element = frameDocument.elementFromPoint(touch.clientX, touch.clientY);
      if (!element) {
        lastIframeTouchStyles = `sezione ${sectionIndex}: elemento non trovato`;
      } else {
        const style = frameDocument.defaultView?.getComputedStyle(element);
        lastIframeTouchStyles = `sezione ${sectionIndex} ${element.tagName.toLowerCase()}: user-select=${style?.userSelect ?? 'n/d'}, -webkit-user-select=${style?.getPropertyValue('-webkit-user-select') || 'n/d'}, pointer-events=${style?.pointerEvents ?? 'n/d'}, touch-action=${style?.touchAction ?? 'n/d'}`;
      }
      updateSelectionDiagnostic();
    }, { capture: true, passive: true });
    applySelectionStyles(frameDocument, selectionMode);
  };
  const findFirstVisibleWord = (frameDocument: Document): Range | null => {
    const frameWindow = frameDocument.defaultView;
    if (!frameWindow?.innerWidth || !frameWindow.innerHeight || !frameDocument.body) return null;
    const walker = frameDocument.createTreeWalker(frameDocument.body, NodeFilter.SHOW_TEXT);
    const wordPattern = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;
    let node = walker.nextNode();
    while (node) {
      const text = node.textContent ?? '';
      const parent = node.parentElement;
      const computed = parent ? frameWindow.getComputedStyle(parent) : null;
      if (text.trim() && computed && computed.display !== 'none' && computed.visibility === 'visible' && Number(computed.opacity) > 0) {
        wordPattern.lastIndex = 0;
        let match = wordPattern.exec(text);
        while (match) {
          const range = frameDocument.createRange();
          range.setStart(node, match.index);
          range.setEnd(node, match.index + match[0].length);
          const visible = [...range.getClientRects()].some((rect) => rect.width > 0 && rect.height > 0 &&
            rect.right > 0 && rect.bottom > 0 && rect.left < frameWindow.innerWidth && rect.top < frameWindow.innerHeight);
          if (visible) return range;
          match = wordPattern.exec(text);
        }
      }
      node = walker.nextNode();
    }
    return null;
  };
  const runSelectionDiagnosticTest = async (): Promise<void> => {
    setSelectionMode(true);
    const frame = stage.querySelector<HTMLIFrameElement>('iframe');
    const frameDocument = frame?.contentDocument;
    const sectionIndexValue = frameDocument?.documentElement.getAttribute('data-reader-section');
    const sectionIndex = sectionIndexValue ? Number(sectionIndexValue) : Number.NaN;
    if (!frameDocument || !Number.isInteger(sectionIndex)) {
      lastSelectionTest = 'impossibile: iframe/sezione non disponibile';
      updateSelectionDiagnostic();
      return;
    }
    const selection = frameDocument.getSelection();
    const range = findFirstVisibleWord(frameDocument);
    if (!selection || !range) {
      lastSelectionTest = 'impossibile: nessuna parola visibile trovata';
      updateSelectionDiagnostic();
      return;
    }
    const before = sectionSelectionChanges.get(sectionIndex)?.count ?? 0;
    selection.removeAllRanges();
    selection.addRange(range);
    lastSelectionTest = 'in attesa di selectionchange…';
    showDiagnostic('Test selezione in corso');
    await new Promise<void>((resolve) => window.setTimeout(resolve, 700));
    const iframeSelection = frameDocument.getSelection();
    const iframeText = iframeSelection?.toString() ?? '';
    const collapsed = iframeSelection?.isCollapsed ?? true;
    const rangeCount = iframeSelection?.rangeCount ?? 0;
    const parentText = window.getSelection()?.toString() ?? '';
    const after = sectionSelectionChanges.get(sectionIndex)?.count ?? before;
    lastSelectedIframeText = iframeText ? JSON.stringify(iframeText.slice(0, 60)) : 'nessun testo selezionato';
    lastSelectionTest = `esito ${iframeText.length > 0 ? 'riuscito' : 'non riuscito'}; iframe.getSelection().toString()=${JSON.stringify(iframeText)}; isCollapsed=${collapsed}; rangeCount=${rangeCount}; window.getSelection().toString() padre=${JSON.stringify(parentText)}; selectionchange iframe in 700 ms=${after - before}`;
    showDiagnostic(lastSelectionTest);
  };
  const showDiagnostic = (message = 'Diagnostica del lettore'): void => {
    if (!diagnosticPanel) {
      diagnosticPanel = document.createElement('div');
      diagnosticPanel.className = 'reader-diagnostics';
      readerShell.append(diagnosticPanel);
    }
    const sizes = `Contenitore: ${stage.clientWidth} × ${stage.clientHeight}px; iframe: ${stage.querySelector('iframe')?.clientWidth ?? 0} × ${stage.querySelector('iframe')?.clientHeight ?? 0}px`;
    const counters = inputCounterSummary(inputCounts);
    const sectionDiagnostics = [...sectionHookRuns.keys()].sort((a, b) => a - b).map((section) => `iframe sezione ${section}: hook ${sectionHookRuns.get(section) ?? 0}, listener agganciati ${sectionListenerCounts.get(section) ?? 0}, eventi DOM ${JSON.stringify(inputCounts[`iframe sezione ${section}`] ?? createInputCounts())}, test touchstart documentElement/window ${JSON.stringify(sectionProbeCounts.get(section) ?? { documentElement: 0, window: 0 })}, eventi rendition ${JSON.stringify(sectionRenditionTouchCounts.get(section) ?? { touchstart: 0, touchend: 0 })}`);
    const hookSummary = hookCountSummary();
    const iframe = stage.querySelector('iframe');
    const frameInfo = `Iframe: sandbox="${iframe?.getAttribute('sandbox') ?? 'attributo assente'}"; srcdoc=${iframe?.hasAttribute('srcdoc') ? 'presente' : 'assente'}; allowScriptedContent=${String(rendition?.settings.allowScriptedContent ?? false)}; listener documentElement/window agganciati per le sezioni elencate`;
    const themeColors = readerThemeColors(savedPreferences.theme);
    const selectionDetails = selectionSummary();
    const selectedTextDetails = `Ultimo testo selezionato nell’iframe: ${lastSelectedIframeText}`;
    const longPressDetails = `Pressione lunga: ultima parola selezionata ${JSON.stringify(lastLongPressWord)}; maniglie visibili (da verificare a mano, solo promemoria nel testo); ${lastLongPressCoordinates}; esito ${lastLongPressOutcome}`;
    const highlightDetails = highlightDiagnostic() + '\n' + highlightExport.diagnostic();
    const details = [...diagnosticLines, `Build: ${__BUILD_VERSION__}`, sizes, frameInfo, `Manager: ${rendition?.settings.manager ?? 'non inizializzato'}; flow: ${rendition?.settings.flow ?? 'non inizializzato'}; viste attive: ${rendition?.views().length ?? 0}`, `Tema forzato: ${savedPreferences.theme}; testo ${themeColors.ink}; sfondo ${themeColors.paper}`, `Modalità: ${selectionMode ? 'Selezione testo' : 'Navigazione a zone'}; modo pagina ${readerFlow === 'scrolled' ? 'scorrimento' : 'pagine'}`, selectionDetails, selectedTextDetails, longPressDetails, highlightDetails, toc.diagnostic(), `Posizione: CFI ${currentCfi}; sezione ${currentSection}; ${progressLabel.textContent}; locations ${epubBook?.locations.length() ?? 0}`, `Eventi relocated: ${relocatedEvents}`, `Eventi tastiera ricevuti: ${keyboardEventsReceived}`, hookSummary, ...sectionDiagnostics, `Ultimo evento: ${lastInputEvent}`, `Elemento al touchstart: ${lastTouchedElement}`, `Eventi touch/pointer: ${counters}`, ...renderingHistory];
    diagnosticPanel.innerHTML = `<strong>${escapeHtml(message)}</strong><p class="diagnostic-progress-summary">${escapeHtml(progressDiagnosticSummary())}</p><div class="diagnostic-lines"><ul>${details.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul></div><p class="diagnostic-highlight-summary">${escapeHtml(highlightDetails)}</p><p class="diagnostic-selection-summary">${escapeHtml(selectionDetails)}</p><p class="diagnostic-selected-iframe-text">${escapeHtml(selectedTextDetails)}</p><p class="diagnostic-input-counters">${escapeHtml(counters)}</p><p class="diagnostic-last-event">Ultimo evento: ${escapeHtml(lastInputEvent)}</p><p class="diagnostic-hit-element">Elemento al touchstart: ${escapeHtml(lastTouchedElement)}</p><p class="diagnostic-hook-counts">${escapeHtml(hookSummary)}</p><p class="diagnostic-rendition-events">Eventi touch rendition: ${escapeHtml(renditionTouchSummary())}</p><div class="diagnostic-tests"><button type="button" data-test-next>Test pagina avanti</button><button type="button" data-test-previous>Test pagina indietro</button><button type="button" data-test-selection>Test selezione</button><button type="button" data-mark-blank>Segna pagina bianca</button><button type="button" data-reload-page>Ricarica pagina</button></div><div class="diagnostic-history-wrap"><strong>Ultime 15 azioni</strong><ol class="diagnostic-history"></ol><strong>Ultimi 30 eventi rendering e recupero</strong><ol class="diagnostic-rendering-history">${renderingHistory.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ol></div><div class="diagnostic-actions"><button type="button" data-retry>Riprova</button><button type="button" data-copy>Copia diagnostica</button><button type="button" data-done>Chiudi</button></div>`;
    const queueLine = document.createElement('p');
    queueLine.className = 'diagnostic-queue-summary';
    queueLine.textContent = queueDiagnostic();
    diagnosticPanel.querySelector('.diagnostic-progress-summary')?.after(queueLine);
    const drainButton = document.createElement('button');
    drainButton.type = 'button';
    drainButton.textContent = 'Svuota ora';
    drainButton.addEventListener('click', () => { void drainOfflineQueue().then(() => refreshOfflineState()); });
    diagnosticPanel.querySelector('.diagnostic-actions')?.prepend(drainButton);
    renderNavigationHistory(diagnosticPanel, navigationHistory);
    diagnosticPanel.querySelector<HTMLButtonElement>('[data-retry]')?.addEventListener('click', () => {
      void closeReader().then(() => void openBookReader(app, bookRow, onClose));
    });
    diagnosticPanel.querySelector<HTMLButtonElement>('[data-copy]')?.addEventListener('click', async (event) => {
      const button = event.currentTarget as HTMLButtonElement;
      const text = [`Diagnostica: ${message}`, progressDiagnosticSummary(), highlightDiagnostic(), highlightExport.diagnostic(), queueDiagnostic(), ...details, `Eventi rendition aggiornati: ${renditionTouchSummary()}`, `Ultimo elemento al touchstart: ${lastTouchedElement}`, ...navigationHistory.map(formatNavigationEntry), `Ultimi 30 eventi rendering e recupero:`, ...renderingHistory, `Eventi aggiornati: ${inputCounterSummary(inputCounts)}`, `Ultimo evento aggiornato: ${lastInputEvent}`, `Fase corrente: ${activePhase}`].join('\n');
      try {
        await navigator.clipboard.writeText(text);
        button.textContent = 'Copiato';
      } catch {
        button.textContent = 'Copia non disponibile';
      }
    });
    diagnosticPanel.querySelector<HTMLButtonElement>('[data-done]')?.addEventListener('click', hideDiagnostic);
    diagnosticPanel.querySelector<HTMLButtonElement>('[data-test-next]')?.addEventListener('click', () => {
      void turnPage('next', { source: 'pulsante test pagina avanti', start: null, end: null, zone: 'pannello diagnostica', decision: 'chiamata diretta richiesta', hitElement: 'pulsante test' });
    });
    diagnosticPanel.querySelector<HTMLButtonElement>('[data-test-previous]')?.addEventListener('click', () => {
      void turnPage('previous', { source: 'pulsante test pagina indietro', start: null, end: null, zone: 'pannello diagnostica', decision: 'chiamata diretta richiesta', hitElement: 'pulsante test' });
    });
    diagnosticPanel.querySelector<HTMLButtonElement>('[data-reload-page]')?.addEventListener('click', () => void reloadCurrentPage());
    diagnosticPanel.querySelector<HTMLButtonElement>('[data-mark-blank]')?.addEventListener('click', markBlankPage);
    diagnosticPanel.querySelector<HTMLButtonElement>('[data-test-selection]')?.addEventListener('click', () => {
      void runSelectionDiagnosticTest();
    });
  };
  const slowLoadTimer = window.setTimeout(() => showDiagnostic('Il caricamento richiede più di 8 secondi.'), 8_000);
  const deviceId = getDeviceId();

  const setStatus = (message: string): void => {
    status.textContent = message;
    readerShell.classList.toggle('reader-warning', Boolean(message && /(non è stato possibile|non salvati|non disponibile)/iu.test(message)));
  };
  const showReloadNotice = (message: string): void => {
    const label = emptyNotice.querySelector<HTMLElement>('[data-empty-message]');
    if (label) label.textContent = message;
    emptyNotice.hidden = false;
  };

  const setDisplayedProgress = (fraction: number | null, origin: 'remota' | 'calcolata' | 'in attesa'): void => {
    displayedFraction = fraction;
    displayedFractionOrigin = origin;
    progressLabel.textContent = fraction === null ? '—' : `${Math.round(fraction * 100)}%`;
    updateProgressDiagnostic();
  };

  const updateProgressDisplay = (cfi: string): number | null => {
    if (!locationsReady || !remoteProgressLoaded || !openingPositionResolved || !epubBook) return null;
    const fraction = epubBook.locations.percentageFromCfi(cfi);
    if (!Number.isFinite(fraction)) return null;
    const safeFraction = Math.max(0, Math.min(1, fraction));
    setDisplayedProgress(safeFraction, 'calcolata');
    return safeFraction;
  };

  const finalizeProgressAfterLocations = (): void => {
    if (!locationsReady || !remoteProgressLoaded || !openingPositionResolved || currentCfi === 'non disponibile') return;
    const percentage = updateProgressDisplay(currentCfi);
    if (percentage === null) return;
    const remotePositionIsCurrent = remoteProgress?.cfi === currentCfi && remoteProgress.percentage > 0;
    if (remotePositionIsCurrent) {
      pendingProgress = null;
      return;
    }
    scheduleProgress(currentCfi);
  };

  const flushProgress = (): Promise<void> => {
    const update = pendingProgress;
    if (!openingPositionResolved || !update || update.percentage === null) return saveQueue;
    pendingProgress = null;
    const updatedAt = new Date().toISOString();
    saveQueue = saveQueue.then(async () => {
      try {
        await enqueueOffline({ type: 'progress_set', bookId: bookRow.id, userId: bookRow.user_id,
          payload: { ...update, updatedAt } });
        markProgressSeen(bookRow.id, updatedAt);
      } catch (error) {
        showHighlightToast(`Errore: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
    return saveQueue;
  };

  const scheduleProgress = (cfi: string): void => {
    const percentage = updateProgressDisplay(cfi);
    pendingProgress = {
      bookId: bookRow.id,
      cfi,
      percentage,
      deviceId,
    };
    if (percentage !== null && openingPositionResolved) void flushProgress();
  };

  const flushCurrentProgress = async (): Promise<void> => {
    if (rendition) {
      try {
        const location = await rendition.currentLocation();
        if (location?.cfi) scheduleProgress(location.cfi);
      } catch {
        // The current location may not be available while epub.js is changing sections.
      }
    }
    await flushProgress();
  };

  const handleVisibility = (): void => {
    if (document.visibilityState === 'hidden') void flushCurrentProgress();
    else void synchronizeHighlights();
  };
  const handlePageHide = (): void => void flushCurrentProgress();
  const handleOnline = (): void => {
    void drainOfflineQueue();
    void refreshOfflineState();
    void synchronizeHighlights();
  };
  const handleReaderFocus = (): void => { void synchronizeHighlights(); };

  document.addEventListener('visibilitychange', handleVisibility);
  window.addEventListener('pagehide', handlePageHide);
  window.addEventListener('online', handleOnline);
  window.addEventListener('focus', handleReaderFocus);

  const closeReader = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    toc.dispose();
    cancelResumePrompt?.();
    closeButton.disabled = true;
    document.removeEventListener('visibilitychange', handleVisibility);
    document.removeEventListener('keydown', keyHandler);
    document.removeEventListener('selectionchange', handleParentSelectionChange);
    if (selectionTextTimer) window.clearInterval(selectionTextTimer);
    window.removeEventListener('pagehide', handlePageHide);
    window.removeEventListener('online', handleOnline);
    window.removeEventListener('focus', handleReaderFocus);
    window.clearTimeout(highlightSyncTimer);
    window.removeEventListener(OFFLINE_QUEUE_EVENT, handleQueueEvent);
    window.removeEventListener('offline', handleQueueEvent);
    if (rendition) await flushCurrentProgress();
    rendition?.destroy();
    epubBook?.destroy();
    app.innerHTML = '';
    onClose();
  };

  closeButton.addEventListener('click', () => void closeReader());
  const reloadButton = readerShell.querySelector<HTMLButtonElement>('#reader-reload-page');
  reloadButton?.addEventListener('click', () => void reloadCurrentPage());
  emptyNotice.querySelector<HTMLButtonElement>('[data-reload-page]')?.addEventListener('click', () => void reloadCurrentPage());
  const turnPage = (direction: PageDirection, action: NavigationAction): Promise<void> => runNavigation(async () => {
    const animationStarted = performance.now();
    readerShell.classList.remove('turn-next', 'turn-previous');
    void readerShell.offsetWidth;
    readerShell.classList.add(direction === 'next' ? 'turn-next' : 'turn-previous');
    const beforeCfi = currentCfi;
    const beforeSection = currentSection;
    const beforeRelocated = relocatedEvents;
    let relocationTimer = 0;
    const bounds = stage.getBoundingClientRect();
    const entry: NavigationLogEntry = {
      ...action,
      at: new Date().toLocaleTimeString('it-IT'),
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
      call: direction === 'next' ? 'next()' : 'prev()',
      outcome: 'in corso',
      beforeCfi,
      afterCfi: beforeCfi,
      beforeSection,
      afterSection: beforeSection,
    };
    navigationHistory.push(entry);
    if (navigationHistory.length > 15) navigationHistory.shift();
    if (diagnosticPanel) renderNavigationHistory(diagnosticPanel, navigationHistory);
    const operation = direction === 'previous' ? rendition?.prev() : rendition?.next();
    if (!operation) {
      entry.outcome = 'errore: rendition non pronta';
      if (diagnosticPanel) renderNavigationHistory(diagnosticPanel, navigationHistory);
      return;
    }
    let timeoutId = 0;
    try {
      await Promise.race([operation, new Promise<never>((_, reject) => {
        timeoutId = window.setTimeout(() => reject(new Error('timeout 15 s')), 15_000);
      })]);
      if (relocatedEvents === beforeRelocated) {
        await Promise.race([
          new Promise<void>((resolve) => relocationWaiters.add(resolve)),
          new Promise<void>((resolve) => { relocationTimer = window.setTimeout(resolve, 1_000); }),
        ]);
      }
      const location = await rendition?.currentLocation();
      currentCfi = location?.cfi ?? currentCfi;
      currentSection = String(location?.index ?? currentSection);
      entry.afterCfi = currentCfi;
      entry.afterSection = currentSection;
      entry.outcome = `promise risolta; relocated ${relocatedEvents - beforeRelocated}; ${currentCfi === beforeCfi ? 'CFI invariato' : 'CFI aggiornato'}`;
    } catch (error) {
      entry.outcome = `errore: ${error instanceof Error ? error.message : String(error)}`;
      setStatus(`Navigazione ${entry.call} non riuscita: ${entry.outcome}`);
    } finally {
      window.clearTimeout(timeoutId);
      window.clearTimeout(relocationTimer);
      if (relocatedEvents === beforeRelocated) relocationWaiters.clear();
    }
    if (diagnosticPanel) renderNavigationHistory(diagnosticPanel, navigationHistory);
    await new Promise<void>((resolve) => window.setTimeout(resolve, Math.max(0, 260 - (performance.now() - animationStarted))));
  });
  const displayPage = (target?: string): Promise<void> => runNavigation(async () => {
    if (!rendition) throw new Error('La rendition non è pronta.');
    await rendition.display(target);
  });
  const reloadCurrentPage = async (): Promise<void> => {
    const cfi = currentCfi;
    if (!cfi || cfi === 'non disponibile') {
      setStatus('La posizione corrente non è disponibile per ricaricare la pagina.');
      return;
    }
    try {
      await displayPage(cfi);
      emptyNotice.hidden = true;
      recordRenderingEvent(`Ricarica manuale completata per CFI ${cfi}.`);
      setStatus('Pagina ricaricata.');
      window.setTimeout(() => void inspectVisiblePage('ricarica manuale'), 300);
    } catch (error) {
      setStatus(`Ricarica pagina non riuscita: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const recordNoNavigation = (action: NavigationAction): void => {
    const bounds = stage.getBoundingClientRect();
    const entry: NavigationLogEntry = {
      ...action,
      at: new Date().toLocaleTimeString('it-IT'),
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
      call: 'nessuna',
      outcome: action.decision,
      beforeCfi: currentCfi,
      afterCfi: currentCfi,
      beforeSection: currentSection,
      afterSection: currentSection,
    };
    navigationHistory.push(entry);
    if (navigationHistory.length > 15) navigationHistory.shift();
    if (diagnosticPanel) renderNavigationHistory(diagnosticPanel, navigationHistory);
  };
  const toggleControls = (): void => {
    readerShell.classList.toggle('controls-visible');
  };
  const selectionButton = readerShell.querySelector<HTMLButtonElement>('#reader-selection-toggle');
  const selectionBanner = readerShell.querySelector<HTMLElement>('#reader-selection-banner');
  const selectionActiveLabel = readerShell.querySelector<HTMLElement>('#reader-selection-active-label');
  const setSelectionMode = (enabled: boolean, source: 'manual' | 'long-press' = 'manual'): void => {
    selectionMode = enabled;
    readerShell.classList.toggle('selection-mode', enabled);
    stage.querySelectorAll<HTMLIFrameElement>('iframe').forEach((frame) => {
      if (frame.contentDocument) applySelectionStyles(frame.contentDocument, enabled);
    });
    if (selectionTextTimer) window.clearInterval(selectionTextTimer);
    selectionTextTimer = 0;
    if (enabled) {
      refreshSelectedIframeText();
      selectionTextTimer = window.setInterval(() => { refreshSelectedIframeText(); updateHighlightPosition(); }, 400);
    } else if (actionBar) {
      actionBar.hidden = true;
      selectionSnapshot = null;
      pendingHighlight = null;
      existingSelectionHighlightId = null;
      if (selectionRemove) selectionRemove.hidden = true;
    }
    selectionButton?.setAttribute('aria-pressed', String(enabled));
    if (selectionButton) selectionButton.textContent = enabled ? 'Esci da selezione' : 'Selezione testo';
    if (selectionBanner) selectionBanner.hidden = !enabled || source === 'long-press';
    if (selectionActiveLabel) selectionActiveLabel.hidden = !enabled || source !== 'long-press';
    updateSelectionDiagnostic();
  };
  const handleLongPressSelection = (x: number, y: number, action: NavigationAction): void => {
    const frame = stage.querySelector<HTMLIFrameElement>('iframe');
    const frameDocument = frame?.contentDocument;
    const frameRect = frame?.getBoundingClientRect();
    setSelectionMode(true, 'long-press');
    if (!frameDocument || !frameRect) {
      setSelectionMode(false);
      lastLongPressWord = 'nessuna';
      lastLongPressCoordinates = `schermo (${Math.round(x)}, ${Math.round(y)}); iframe non disponibile`;
      lastLongPressOutcome = 'iframe non disponibile';
      recordNoNavigation({ ...action, decision: lastLongPressOutcome });
      recordPhase('Pressione lunga', `${lastLongPressCoordinates}; parola nessuna; esito ${lastLongPressOutcome}`);
      return;
    }
    const frameX = x - frameRect.left;
    const frameY = y - frameRect.top;
    lastLongPressCoordinates = `schermo (${Math.round(x)}, ${Math.round(y)}); iframe (${Math.round(frameX)}, ${Math.round(frameY)})`;
    const caret = caretRangeAtPoint(frameDocument, frameX, frameY);
    const word = caret ? wordRangeFromCaret(caret) : null;
    if (!word) {
      setSelectionMode(false);
      lastLongPressWord = 'nessuna';
      lastLongPressOutcome = 'nessun testo sotto il dito';
      recordNoNavigation({ ...action, decision: lastLongPressOutcome });
      recordPhase('Pressione lunga', `${lastLongPressCoordinates}; parola nessuna; esito ${lastLongPressOutcome}`);
      return;
    }
    try {
      const selection = frameDocument.getSelection();
      if (!selection) throw new Error('Selezione iframe non disponibile');
      selection.removeAllRanges();
      selection.addRange(word.range);
      updateSelectionSnapshot(frameDocument);
      lastLongPressWord = word.text;
      lastLongPressOutcome = 'parola selezionata';
      refreshSelectedIframeText();
      recordNoNavigation({ ...action, decision: `${lastLongPressOutcome}: ${JSON.stringify(word.text)}` });
      recordPhase('Pressione lunga', `${lastLongPressCoordinates}; parola ${JSON.stringify(word.text)}; esito ${lastLongPressOutcome}`);
    } catch (error) {
      setSelectionMode(false);
      lastLongPressWord = 'nessuna';
      lastLongPressOutcome = error instanceof Error ? error.message : 'selezione non riuscita';
      recordNoNavigation({ ...action, decision: lastLongPressOutcome });
      recordPhase('Pressione lunga', `${lastLongPressCoordinates}; parola nessuna; esito ${lastLongPressOutcome}`);
    }
  };
  const handleSelectionModeParentTap = (source: string, action: NavigationAction): void => {
    const activeFrameSelection = source === 'documento padre'
      ? window.getSelection()
      : stage.querySelector<HTMLIFrameElement>('iframe')?.contentDocument?.getSelection();
    if (selectionMode && (activeFrameSelection?.isCollapsed ?? true)) {
      stage.querySelectorAll<HTMLIFrameElement>('iframe').forEach((frame) => frame.contentDocument?.getSelection()?.removeAllRanges());
      setSelectionMode(false);
      recordNoNavigation({ ...action, decision: 'selezione collassata: selezione cancellata e modalità disattivata' });
      recordPhase('Selezione testo', 'tap esterno con selezione collassata; selezione cancellata e modalità disattivata');
    } else {
      recordNoNavigation(action);
    }
  };
  selectionButton?.addEventListener('click', () => setSelectionMode(!selectionMode));
  const fallbackColorStyles = (color: HighlightColor): Record<string, string> => ({
    fill: ({ yellow: '#f5d547', green: '#72c879', blue: '#66bde3', pink: '#ee8caf' })[color],
    'fill-opacity': '0.35',
    'mix-blend-mode': savedPreferences.theme === 'dark' ? 'normal' : 'multiply',
  });
  const highlightCallback = (event: Event): void => {
    event.stopPropagation();
    const target = event.target as Element | null;
    const highlightId = target?.closest('[data-highlight-id]')?.getAttribute('data-highlight-id');
    const item = savedHighlights.find((highlight) => highlight.id === highlightId);
    if (item) showHighlightLabel(item);
  };
  const cssHighlightNames: Record<HighlightColor, string> = { yellow: 'hl-yellow', green: 'hl-green', blue: 'hl-blue', pink: 'hl-pink' };
  const colorCss = (): string => {
    const alpha = savedPreferences.theme === 'dark' ? '0.55' : savedPreferences.theme === 'sepia' ? '0.5' : '0.45';
    return `::highlight(hl-yellow) { background-color: rgba(245, 213, 71, ${alpha}); }\n::highlight(hl-green) { background-color: rgba(114, 200, 121, ${alpha}); }\n::highlight(hl-blue) { background-color: rgba(102, 189, 227, ${alpha}); }\n::highlight(hl-pink) { background-color: rgba(238, 140, 175, ${alpha}); }`;
  };
  const getCurrentContents = (): Contents[] => {
    if (!rendition) return [];
    return (rendition as unknown as { getContents(): Contents[] }).getContents();
  };
  const getSectionHighlightDiagnostic = (sectionIndex: number): SectionHighlightDiagnostic => {
    let value = sectionHighlightDiagnostics.get(sectionIndex);
    if (!value) {
      value = { rangesCreated: 0, rangesFailed: 0, registered: { yellow: 0, green: 0, blue: 0, pink: 0 }, available: false, lastError: 'nessuno' };
      sectionHighlightDiagnostics.set(sectionIndex, value);
    }
    return value;
  };
  const addFrameCss = (contents: Contents, css: string, key: string): boolean => {
    try {
      // epub.js declares Promise<boolean> here, but addStylesheetCss returns a synchronous boolean at runtime.
      const result: unknown = contents.addStylesheetCss(css, key);
      if (result === true) return true;
      const message = result === false ? `epub.js non ha applicato il foglio ${key}.` : `Risposta inattesa da epub.js per il foglio ${key}.`;
      getSectionHighlightDiagnostic(contents.sectionIndex).lastError = message;
      lastHighlightError = message;
      recordRenderingEvent(message);
      updateHighlightDiagnostic();
      return false;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      getSectionHighlightDiagnostic(contents.sectionIndex).lastError = message;
      lastHighlightError = message;
      recordRenderingEvent(`Errore nel foglio ${key}: ${message}`);
      updateHighlightDiagnostic();
      return false;
    }
  };
  const registerCssHighlightGroups = (contents: Contents, ranges: Map<string, Range>): void => {
    const frameWindow = contents.window as HighlightCapableWindow;
    const registry = frameWindow.CSS?.highlights;
    const HighlightConstructor = frameWindow.Highlight;
    const diagnostic = getSectionHighlightDiagnostic(contents.sectionIndex);
    if (!registry || !HighlightConstructor) return;
    const groups: Record<HighlightColor, Range[]> = { yellow: [], green: [], blue: [], pink: [] };
    for (const [id, range] of ranges) {
      const item = savedHighlights.find((highlight) => highlight.id === id);
      if (item) groups[item.color].push(range);
    }
    for (const color of Object.keys(cssHighlightNames) as HighlightColor[]) {
      const name = cssHighlightNames[color];
      registry.delete(name);
      diagnostic.registered[color] = 0;
      if (groups[color].length > 0) {
        registry.set(name, new HighlightConstructor(...groups[color]));
        diagnostic.registered[color] = 1;
      }
    }
  };
  const paintSectionHighlights = (contents: Contents): void => {
    const sectionIndex = contents.sectionIndex;
    const diagnostic = getSectionHighlightDiagnostic(sectionIndex);
    const frameWindow = contents.window as HighlightCapableWindow;
    const registry = frameWindow.CSS?.highlights;
    const HighlightConstructor = frameWindow.Highlight;
    diagnostic.available = Boolean(registry && HighlightConstructor);
    cssHighlightsAvailable = [...sectionHighlightDiagnostics.values()].some((value) => value.available);
    const ranges = new Map<string, Range>();
    diagnostic.rangesCreated = 0;
    diagnostic.rangesFailed = 0;
    diagnostic.registered = { yellow: 0, green: 0, blue: 0, pink: 0 };
    for (const item of savedHighlights) {
      if (item.deleted_at) continue;
      try {
        if (!EpubCfi) throw new Error('EpubCFI non è ancora disponibile.');
        if (new EpubCfi(item.cfi_range).spinePos !== sectionIndex) continue;
        const range = contents.range(item.cfi_range);
        ranges.set(item.id, range);
        diagnostic.rangesCreated += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        diagnostic.rangesFailed += 1;
        diagnostic.lastError = message;
        lastHighlightError = message;
        recordRenderingEvent(`CFI evidenziazione ${item.id} non valido nella sezione ${sectionIndex}: ${message}`);
      }
    }
    sectionHighlightRanges.set(sectionIndex, ranges);
    addFrameCss(contents, colorCss(), 'mundaneum-highlight-colors');
    if (registry && HighlightConstructor) {
      try {
        registerCssHighlightGroups(contents, ranges);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        diagnostic.lastError = message;
        lastHighlightError = message;
      }
    } else {
      if (!fallbackToastShown) {
        fallbackToastShown = true;
        showHighlightToast('Questa versione di iOS non supporta le evidenziazioni colorate');
      }
      for (const item of savedHighlights) {
        try {
          if (!EpubCfi || new EpubCfi(item.cfi_range).spinePos !== sectionIndex || !fallbackHighlightIds.has(item.id)) continue;
          rendition?.annotations.remove(item.cfi_range, 'highlight');
          fallbackHighlightIds.delete(item.id);
        } catch { /* Invalid stored CFIs are reported in the range loop below. */ }
      }
      for (const item of savedHighlights) {
        try {
          if (item.deleted_at) continue;
          if (!EpubCfi) throw new Error('EpubCFI non è ancora disponibile.');
          if (new EpubCfi(item.cfi_range).spinePos !== sectionIndex || fallbackHighlightIds.has(item.id) || !rendition) continue;
          rendition.annotations.highlight(item.cfi_range, { highlightId: item.id }, highlightCallback, `reader-highlight-${item.color}`, fallbackColorStyles(item.color));
          fallbackHighlightIds.add(item.id);
          diagnostic.registered[item.color] += 1;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          diagnostic.rangesFailed += 1;
          diagnostic.lastError = message;
          lastHighlightError = message;
        }
      }
    }
    updateHighlightDiagnostic();
  };
  const refreshHighlightStyles = (): void => {
    for (const contents of getCurrentContents()) {
      addFrameCss(contents, colorCss(), 'mundaneum-highlight-colors');
      const ranges = sectionHighlightRanges.get(contents.sectionIndex);
      const frameWindow = contents.window as HighlightCapableWindow;
      if (ranges && frameWindow.CSS?.highlights && frameWindow.Highlight) {
        try { registerCssHighlightGroups(contents, ranges); }
        catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          getSectionHighlightDiagnostic(contents.sectionIndex).lastError = message;
          lastHighlightError = message;
        }
      }
    }
    updateHighlightDiagnostic();
  };
  const removeHighlightPaint = (id: string): void => {
    const item = savedHighlights.find((highlight) => highlight.id === id);
    if (!item) return;
    let sectionIndex: number;
    try { if (!EpubCfi) throw new Error('EpubCFI non è ancora disponibile.'); sectionIndex = new EpubCfi(item.cfi_range).spinePos; }
    catch (error) { lastHighlightError = error instanceof Error ? error.message : String(error); return; }
    const ranges = sectionHighlightRanges.get(sectionIndex);
    ranges?.delete(id);
    const contents = getCurrentContents().find((entry) => entry.sectionIndex === sectionIndex);
    if (contents) {
      const frameWindow = contents.window as HighlightCapableWindow;
      if (frameWindow.CSS?.highlights && frameWindow.Highlight && ranges) registerCssHighlightGroups(contents, ranges);
      else if (rendition) rendition.annotations.remove(item.cfi_range, 'highlight');
    }
    fallbackHighlightIds.delete(id);
  };
  const drawHighlight = (item: HighlightRow): void => {
    let sectionIndex: number;
    try { if (!EpubCfi) throw new Error('EpubCFI non è ancora disponibile.'); sectionIndex = new EpubCfi(item.cfi_range).spinePos; }
    catch (error) { lastHighlightError = error instanceof Error ? error.message : String(error); return; }
    const contents = getCurrentContents().find((entry) => entry.sectionIndex === sectionIndex);
    if (contents) paintSectionHighlights(contents);
  };
  const handleHighlightTap = (x: number, y: number): boolean => {
    for (const frame of stage.querySelectorAll<HTMLIFrameElement>('iframe')) {
      const frameRect = frame.getBoundingClientRect();
      if (x < frameRect.left || x > frameRect.right || y < frameRect.top || y > frameRect.bottom) continue;
      const contents = getCurrentContents().find((entry) => entry.document === frame.contentDocument);
      if (!contents) continue;
      const localX = x - frameRect.left;
      const localY = y - frameRect.top;
      const ranges = sectionHighlightRanges.get(contents.sectionIndex);
      if (!ranges) continue;
      for (const [id, range] of ranges) {
        try {
          const hit = [...range.getClientRects()].some((rect) => rect.width > 0 && rect.height > 0 &&
            localX >= rect.left && localX <= rect.right && localY >= rect.top && localY <= rect.bottom);
          if (!hit) continue;
          const item = savedHighlights.find((highlight) => highlight.id === id);
          if (!item || item.deleted_at) continue;
          showHighlightLabel(item, { x, y });
          return true;
        } catch { /* The range may belong to a section that has since unloaded. */ }
      }
    }
    return false;
  };
  const highlightColors: HighlightColor[] = ['yellow', 'green', 'blue', 'pink'];
  const colorNames: Record<HighlightColor, string> = { yellow: 'Giallo', green: 'Verde', blue: 'Azzurro', pink: 'Rosa' };
  const createHighlightSwatch = (color: HighlightColor | 'none', action: () => void): HTMLButtonElement => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'highlight-swatch-control';
    button.setAttribute('aria-label', color === 'none' ? 'Rimuovi evidenziazione' : colorNames[color]);
    const dot = document.createElement('span');
    dot.className = color === 'none' ? 'highlight-swatch-dot swatch-none' : `highlight-swatch-dot swatch-${color}`;
    dot.setAttribute('aria-hidden', 'true');
    button.append(dot);
    button.addEventListener('click', action);
    return button;
  };
  const createHighlightSwatches = (item: HighlightRow): HTMLDivElement => {
    const group = document.createElement('div');
    group.className = 'highlight-swatch-group';
    for (const color of highlightColors) {
      const button = createHighlightSwatch(color, () => { void changeHighlightColor(item.id, color); });
      button.setAttribute('aria-pressed', String(item.color === color));
      group.append(button);
    }
    group.append(createHighlightSwatch('none', () => void deleteHighlight(item.id)));
    return group;
  };
  let highlightLabelTimer = 0;
  const showHighlightLabel = (item: HighlightRow, point?: Point): void => {
    readerShell.querySelector('.reader-highlight-label')?.remove();
    const label = document.createElement('div');
    label.className = 'reader-highlight-label';
    readerShell.append(label);
    label.replaceChildren();
    const text = document.createElement('span');
    text.textContent = item.note ? `${item.text_excerpt} · ${item.note}` : item.text_excerpt;
    label.append(text);
    const editButton = document.createElement('button');
    editButton.type = 'button';
    editButton.textContent = 'Modifica';
    editButton.addEventListener('click', () => openHighlightEditor(item));
    label.append(createHighlightSwatches(item), editButton);
    label.setAttribute('role', 'group');
    label.setAttribute('aria-label', 'Azioni sull’evidenziazione');
    if (point) {
      const rect = label.getBoundingClientRect();
      label.style.left = `${Math.max(12, Math.min(window.innerWidth - rect.width - 12, point.x - rect.width / 2))}px`;
      label.style.top = `${Math.max(12, Math.min(window.innerHeight - rect.height - 12, point.y - rect.height - 12 >= 12 ? point.y - rect.height - 12 : point.y + 12))}px`;
      label.classList.add('anchored');
    }
    window.clearTimeout(highlightLabelTimer);
    highlightLabelTimer = window.setTimeout(() => label.remove(), 8_000);
  };
  const isNewerHighlight = (candidate: HighlightRow, current: HighlightRow): boolean => Date.parse(candidate.updated_at) > Date.parse(current.updated_at);
  const mergeHighlightRow = (row: HighlightRow, acceptEqualTimestamp = false): boolean => {
    const index = savedHighlights.findIndex((item) => item.id === row.id);
    const current = index >= 0 ? savedHighlights[index] : null;
    if (current && (Date.parse(row.updated_at) < Date.parse(current.updated_at) ||
        (!acceptEqualTimestamp && row.updated_at === current.updated_at))) return false;
    if (row.deleted_at && current && !current.deleted_at) removeHighlightPaint(row.id);
    if (index >= 0) savedHighlights[index] = row;
    else savedHighlights.push(row);
    return true;
  };
  const repaintLoadedHighlightSections = (): void => {
    getCurrentContents().forEach((contents) => {
      try { paintSectionHighlights(contents); }
      catch (error) { lastHighlightError = error instanceof Error ? error.message : String(error); }
    });
    updateHighlightCount();
    renderHighlightsList();
  };
  const resolveLocalHighlightEdit = (id: string, localResult?: HighlightRow): void => {
    let changed = false;
    if (localResult) changed = mergeHighlightRow(localResult, true) || changed;
    const deferred = deferredHighlightUpdates.get(id);
    const current = savedHighlights.find((item) => item.id === id);
    if (deferred && (!current || isNewerHighlight(deferred, current))) changed = mergeHighlightRow(deferred, true) || changed;
    deferredHighlightUpdates.delete(id);
    localHighlightEdits.delete(id);
    if (changed) repaintLoadedHighlightSections();
  };
  const positionForHighlight = (item: HighlightRow): number | null => {
    if (!locationsReady || !epubBook) return null;
    try {
      const position = epubBook.locations.percentageFromCfi(item.cfi_range);
      return Number.isFinite(position) ? Math.max(0, Math.min(1, position)) : null;
    } catch { return null; }
  };
  const orderedHighlights = (): HighlightRow[] => {
    const active = savedHighlights.filter((item) => !item.deleted_at);
    active.sort((a, b) => {
      try {
        const order = rendition?.epubcfi.compare(a.cfi_range, b.cfi_range);
        if (order) return order;
      } catch { /* Fall back to the available position. */ }
      return (positionForHighlight(a) ?? 2) - (positionForHighlight(b) ?? 2) || Date.parse(a.created_at) - Date.parse(b.created_at);
    });
    return active;
  };
  const highlightExport = createHighlightExport({
    panel: highlightPanel!,
    getBook: () => exportBook,
    getHighlights: () => orderedHighlights().map((row) => ({ row, percentage: positionForHighlight(row) })),
    compareCfi: (left, right) => {
      if (!rendition) throw new Error('CFI non disponibile');
      return rendition.epubcfi.compare(left, right);
    },
    notify: showHighlightToast,
    diagnosticChanged: () => { if (diagnosticPanel) showDiagnostic(); },
  });
  const renderHighlightsList = (): void => {
    if (!highlightList) return;
    highlightList.replaceChildren();
    highlightExport.update();
    const active = orderedHighlights();
    if (active.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'reader-highlights-empty';
      empty.textContent = 'Nessuna evidenziazione salvata.';
      highlightList.append(empty);
    }
    for (const item of active) {
      const row = document.createElement('article');
      row.className = 'reader-highlight-row';
      const jump = document.createElement('button');
      jump.type = 'button';
      jump.className = 'reader-highlight-jump';
      jump.addEventListener('click', () => void jumpToHighlight(item));
      const heading = document.createElement('span');
      heading.className = 'reader-highlight-row-heading';
      const dot = document.createElement('i');
      dot.className = `reader-highlight-dot highlight-color-${item.color}`;
      dot.setAttribute('aria-hidden', 'true');
      const excerpt = document.createElement('span');
      excerpt.className = 'reader-highlight-excerpt';
      excerpt.textContent = item.text_excerpt;
      heading.append(dot, excerpt);
      jump.append(heading);
      if (item.note) {
        const note = document.createElement('span');
        note.className = 'reader-highlight-note';
        note.textContent = item.note;
        jump.append(note);
      }
      const position = positionForHighlight(item);
      const location = document.createElement('span');
      location.className = 'reader-highlight-position';
      location.textContent = position === null ? 'Posizione —' : `${Math.round(position * 100)}%`;
      jump.append(location);
      const queued = queuedHighlightStates.get(item.id);
      if (queued) {
        const indicator = document.createElement('span');
        indicator.className = 'reader-highlight-pending';
        indicator.textContent = queued === 'failed' ? 'Sincronizzazione non riuscita' : 'In attesa di sincronizzazione';
        jump.append(indicator);
      }
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'reader-highlight-edit';
      edit.textContent = 'Modifica';
      edit.addEventListener('click', () => openHighlightEditor(item));
      row.append(jump, edit, createHighlightSwatches(item));
      highlightList.append(row);
    }
    updateHighlightCount();
  };
  const openHighlightsPanel = (): void => {
    renderHighlightsList();
    if (highlightPanel) { highlightPanel.hidden = false; highlightPanel.classList.add('open'); }
  };
  const closeHighlightsPanel = (): void => {
    highlightExport.close();
    highlightPanel?.classList.remove('open');
    if (highlightPanel) highlightPanel.hidden = true;
  };
  const jumpToHighlight = async (item: HighlightRow): Promise<void> => {
    closeHighlightsPanel();
    if (!rendition) return;
    try {
      await rendition.display(item.cfi_range);
      getCurrentContents().forEach((contents) => paintSectionHighlights(contents));
      showHighlightLabel(item);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      showHighlightToast(`Errore: ${message}`);
    }
  };
  const nextHighlightTime = (previous?: string): string =>
    new Date(Math.max(Date.now(), (previous ? Date.parse(previous) : 0) + 1)).toISOString();
  const queueHighlightChange = async (type: HighlightOperation, row: HighlightRow): Promise<boolean> => {
    const original = savedHighlights.find((item) => item.id === row.id);
    mergeHighlightRow(row, true);
    if (type === 'highlight_create') { drawHighlight(row); renderHighlightsList(); }
    else repaintLoadedHighlightSections();
    try {
      await enqueueOffline({ type, bookId: bookRow.id, userId: bookRow.user_id, payload: row });
      return true;
    } catch (error) {
      const index = savedHighlights.findIndex((item) => item.id === row.id);
      if (index >= 0 && savedHighlights[index].updated_at === row.updated_at) {
        if (original) savedHighlights[index] = original;
        else { removeHighlightPaint(row.id); savedHighlights.splice(index, 1); }
      }
      repaintLoadedHighlightSections();
      showHighlightToast(`Errore memoria locale: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };
  const changeHighlightColor = async (id: string, color: HighlightColor): Promise<void> => {
    const item = savedHighlights.find((entry) => entry.id === id && !entry.deleted_at);
    if (!item || item.color === color) return;
    if (await queueHighlightChange('highlight_update', { ...item, color, updated_at: nextHighlightTime(item.updated_at) })) {
      readerShell.querySelector('.reader-highlight-label')?.remove();
      showHighlightToast(navigator.onLine ? 'Evidenziazione aggiornata' : 'Modifica in attesa di rete');
    }
  };
  const renderEditorColors = (item: HighlightRow): void => {
    if (!editorColors) return;
    editorColors.replaceChildren();
    const title = document.createElement('span');
    title.textContent = 'Colore';
    editorColors.append(title);
    const group = document.createElement('div');
    group.className = 'highlight-swatch-group';
    for (const color of highlightColors) {
      const button = createHighlightSwatch(color, () => {
        if (noteColor) noteColor.value = color;
        group.querySelectorAll('button').forEach((entry) => entry.setAttribute('aria-pressed', String(entry === button)));
      });
      button.setAttribute('aria-pressed', String(item.color === color));
      group.append(button);
    }
    group.append(createHighlightSwatch('none', () => void deleteHighlight(item.id)));
    editorColors.append(group);
  };
  const openEditor = (item: HighlightRow): void => {
    closeHighlightsPanel();
    readerShell.querySelector('.reader-highlight-label')?.remove();
    editingHighlightId = item.id;
    localHighlightEdits.add(item.id);
    if (noteInput) noteInput.value = item.note ?? '';
    if (noteColor) noteColor.value = item.color;
    renderEditorColors(item);
    const picker = notePanel?.querySelector<HTMLElement>('[data-note-color-picker]');
    if (picker) picker.hidden = true;
    if (editorColors) editorColors.hidden = false;
    const heading = notePanel?.querySelector<HTMLElement>('[data-note-heading]');
    if (heading) heading.textContent = 'Modifica evidenziazione';
    if (notePanel) notePanel.hidden = false;
    noteInput?.focus();
  };
  openHighlightEditor = openEditor;
  const cancelHighlightEditor = (): void => {
    const id = editingHighlightId;
    editingHighlightId = null;
    if (notePanel) notePanel.hidden = true;
    if (id) resolveLocalHighlightEdit(id);
  };
  const saveEditedHighlight = async (): Promise<void> => {
    const id = editingHighlightId;
    if (!id) { await saveHighlight((noteColor?.value ?? 'yellow') as HighlightColor, noteInput?.value.trim() || null); return; }
    const item = savedHighlights.find((entry) => entry.id === id && !entry.deleted_at);
    if (!item) return;
    const updated = { ...item, note: noteInput?.value.trim() || null, color: (noteColor?.value ?? 'yellow') as HighlightColor,
      updated_at: nextHighlightTime(item.updated_at) };
    if (await queueHighlightChange('highlight_update', updated)) {
      resolveLocalHighlightEdit(id);
      editingHighlightId = null;
      if (notePanel) notePanel.hidden = true;
      renderHighlightsList();
      showHighlightToast(navigator.onLine ? 'Evidenziazione aggiornata' : 'Modifica in attesa di rete');
    }
  };
  deleteHighlight = async (id: string): Promise<void> => {
    const original = savedHighlights.find((item) => item.id === id && !item.deleted_at);
    if (!original || removingHighlights.has(id)) return;
    const editorOpen = editingHighlightId === id;
    removingHighlights.add(id);
    const updatedAt = nextHighlightTime(original.updated_at);
    const saved = await queueHighlightChange('highlight_delete', { ...original, deleted_at: updatedAt, updated_at: updatedAt });
    if (!saved) { removingHighlights.delete(id); return; }
    if (editorOpen) resolveLocalHighlightEdit(id);
    if (editorOpen) {
      editingHighlightId = null;
      if (notePanel) notePanel.hidden = true;
    }
    if (existingSelectionHighlightId === id) {
      stage.querySelectorAll<HTMLIFrameElement>('iframe').forEach((frame) => frame.contentDocument?.getSelection()?.removeAllRanges());
      setSelectionMode(false);
    }
    readerShell.querySelector('.reader-highlight-label')?.remove();
    renderHighlightsList();
    showHighlightToast(original.note ? 'Evidenziazione e nota rimosse' : 'Evidenziazione rimossa', { label: 'Annulla', run: () => { void undoHighlightDelete(id); } }, 6_000);
    removingHighlights.delete(id);
  };
  const undoHighlightDelete = async (id: string): Promise<void> => {
    const item = savedHighlights.find((entry) => entry.id === id);
    if (!item) return;
    if (await queueHighlightChange('highlight_restore', { ...item, deleted_at: null, updated_at: nextHighlightTime(item.updated_at) }))
      showHighlightToast('Evidenziazione ripristinata');
  };
  synchronizeHighlights = async (force = false): Promise<void> => {
    if (closed || !navigator.onLine) return;
    if (highlightSyncInFlight) return highlightSyncInFlight;
    const now = Date.now();
    if (now - lastSyncStartedAt < 5_000) {
      if (force) showHighlightToast('Sincronizzazione disponibile tra pochi secondi');
      window.clearTimeout(highlightSyncTimer);
      highlightSyncTimer = window.setTimeout(() => void synchronizeHighlights(), 5_000 - (now - lastSyncStartedAt));
      return;
    }
    lastSyncStartedAt = now;
    const request = (async (): Promise<void> => {
      try {
        await drainOfflineQueue();
        if ((await getQueueStats(bookRow.id)).pending) return;
        const rows = await getHighlightsSince(bookRow.id, syncCursor);
        const counts = { added: 0, modified: 0, deleted: 0 };
        let changed = false;
        for (const row of rows) {
          const current = savedHighlights.find((item) => item.id === row.id);
          const category = row.deleted_at ? 'deleted' : current ? 'modified' : 'added';
          if (current && !isNewerHighlight(row, current)) continue;
          counts[category] += 1;
          if (localHighlightEdits.has(row.id)) {
            const deferred = deferredHighlightUpdates.get(row.id);
            if (!deferred || isNewerHighlight(row, deferred)) deferredHighlightUpdates.set(row.id, row);
            continue;
          }
          changed = mergeHighlightRow(row) || changed;
        }
        lastSyncCounts = { ...counts, received: rows.length };
        const cursor = nextHighlightSyncCursor(syncCursor, rows);
        await cacheRemoteHighlights(bookRow.id, rows, cursor);
        syncCursor = cursor;
        lastSyncCompletedAt = new Date().toLocaleTimeString('it-IT');
        lastSyncError = 'nessuno';
        if (changed) repaintLoadedHighlightSections();
        else renderHighlightsList();
      } catch (error) {
        lastSyncError = error instanceof Error ? error.message : String(error);
        showHighlightToast(`Errore: ${lastSyncError}`);
      } finally {
        updateHighlightDiagnostic();
      }
    })();
    highlightSyncInFlight = request;
    try { await request; }
    finally {
      if (highlightSyncInFlight === request) highlightSyncInFlight = null;
      if (syncAgainAfterFlight) {
        syncAgainAfterFlight = false;
        void synchronizeHighlights();
      }
    }
  };
  const highlightPanelRefresh = highlightPanel?.querySelector<HTMLButtonElement>('[data-highlights-refresh]');
  highlightPanelRefresh?.addEventListener('click', () => void synchronizeHighlights(true));
  highlightPanel?.querySelector<HTMLButtonElement>('[data-highlights-close]')?.addEventListener('click', closeHighlightsPanel);
  highlightsButton?.addEventListener('click', openHighlightsPanel);
  notePanel?.querySelector('[data-note-cancel]')?.addEventListener('click', cancelHighlightEditor);
  notePanel?.querySelector('[data-note-save]')?.addEventListener('click', () => void saveEditedHighlight());
  const saveHighlight = async (color: HighlightColor, note: string | null): Promise<void> => {
    const snapshot = pendingHighlight ?? selectionSnapshot;
    highlightAttempt = new Date().toLocaleTimeString('it-IT');
    highlightColorAttempt = color;
    if (!snapshot?.textExcerpt || !snapshot.cfiRange) {
      highlightResult = 'snapshot vuoto';
      showHighlightToast('Seleziona il testo da evidenziare');
      updateHighlightDiagnostic();
      return;
    }
    const frameDocument = stage.querySelector<HTMLIFrameElement>('iframe')?.contentDocument;
    const selection = frameDocument?.getSelection();
    try {
      const now = new Date().toISOString();
      const item: HighlightRow = {
        id: crypto.randomUUID(), book_id: bookRow.id, cfi_range: snapshot.cfiRange,
        text_excerpt: snapshot.textExcerpt, color, note, created_at: now, updated_at: now, deleted_at: null,
      };
      if (!(await queueHighlightChange('highlight_create', item))) return;
      highlightResult = navigator.onLine ? 'salvata in locale' : 'in attesa di rete';
      showHighlightToast(navigator.onLine ? 'Evidenziazione salvata' : 'Evidenziazione salvata in locale');
      pendingHighlight = null;
      selectionSnapshot = null;
      selection?.removeAllRanges();
      notePanel?.setAttribute('hidden', '');
      setSelectionMode(false);
      if (actionBar) actionBar.hidden = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      highlightResult = `errore: ${message}`;
      lastHighlightError = message;
      showHighlightToast(`Errore: ${message}`);
      updateHighlightDiagnostic();
    }
  };
  const freezeSelectionSnapshot = (event: Event): void => {
    const target = event.target as Element | null;
    if (!target?.closest('[data-highlight-color], [data-highlight-note], [data-highlight-remove]')) return;
    if (selectionSnapshot) pendingHighlight = { ...selectionSnapshot };
    if (event.type === 'pointerdown') event.preventDefault();
  };
  actionBar?.addEventListener('pointerdown', freezeSelectionSnapshot, true);
  actionBar?.addEventListener('touchstart', freezeSelectionSnapshot, { capture: true, passive: true });
  actionBar?.addEventListener('click', (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>('[data-highlight-color], [data-highlight-note], [data-highlight-cancel], [data-highlight-remove]');
    if (!button) return;
    if (button.hasAttribute('data-highlight-remove')) {
      if (existingSelectionHighlightId) void deleteHighlight(existingSelectionHighlightId);
    } else if (button.hasAttribute('data-highlight-color')) {
      if (existingSelectionHighlightId) {
        const id = existingSelectionHighlightId;
        void changeHighlightColor(id, button.dataset.highlightColor as HighlightColor).then(() => {
          if (savedHighlights.find((item) => item.id === id)?.color === button.dataset.highlightColor) {
            stage.querySelectorAll<HTMLIFrameElement>('iframe').forEach((frame) => frame.contentDocument?.getSelection()?.removeAllRanges());
            setSelectionMode(false);
          }
        });
      } else void saveHighlight(button.dataset.highlightColor as HighlightColor, null);
    }
    else if (button.hasAttribute('data-highlight-note')) {
      if (existingSelectionHighlightId) {
        const item = savedHighlights.find((entry) => entry.id === existingSelectionHighlightId && !entry.deleted_at);
        if (item) { setSelectionMode(false); openEditor(item); }
        return;
      }
      pendingHighlight ??= selectionSnapshot ? { ...selectionSnapshot } : null;
      if (pendingHighlight && notePanel) {
        editingHighlightId = null;
        if (noteInput) noteInput.value = '';
        const heading = notePanel.querySelector<HTMLElement>('[data-note-heading]');
        if (heading) heading.textContent = 'Aggiungi una nota';
        const picker = notePanel.querySelector<HTMLElement>('[data-note-color-picker]');
        if (picker) picker.hidden = false;
        if (editorColors) editorColors.hidden = true;
        notePanel.hidden = false;
        noteInput?.focus();
      }
    } else { actionBar.hidden = true; setSelectionMode(false); }
  });
  notePanel?.addEventListener('pointerdown', (event) => { if (!editingHighlightId && (event.target as Element).closest('button')) { if (selectionSnapshot) pendingHighlight = { ...selectionSnapshot }; event.preventDefault(); } });
  const keyHandler = (event: KeyboardEvent): void => {
    const key = event.key;
    if (!['ArrowRight', 'ArrowLeft', ' ', 'PageDown', 'PageUp'].includes(key)) return;
    const target = event.target as Element | null;
    if (target?.closest('button, select, input, textarea, summary')) return;
    event.preventDefault();
    keyboardEventsReceived += 1;
    const direction: PageDirection = key === 'ArrowLeft' || key === 'PageUp' ? 'previous' : 'next';
    void turnPage(direction, {
      source: `tastiera ${key === ' ' ? 'Spazio' : key}`,
      start: null,
      end: null,
      zone: 'tastiera',
      decision: direction === 'next' ? 'avanti' : 'indietro',
      hitElement: 'documento attivo',
    });
  };
  document.addEventListener('keydown', keyHandler);
  readerShell.querySelector<HTMLButtonElement>('#reader-menu-toggle')?.addEventListener('click', toggleControls);
  readerShell.querySelector<HTMLButtonElement>('#reader-diagnostic-button')?.addEventListener('click', () => showDiagnostic());

  const applyFrameTheme = (frameDocument: Document, theme: ReaderTheme): void => {
    const root = frameDocument.documentElement;
    const colors = readerThemeColors(theme);
    root.style.setProperty('--reader-ink', colors.ink);
    root.style.setProperty('--reader-paper', colors.paper);
  };

  const applyPreferences = (next: ReaderPreferences, reportLocation = true): void => {
    const themeChanged = next.theme !== savedPreferences.theme;
    savedPreferences = next;
    saveReaderPreferences(next);
    readerShell.dataset.theme = next.theme;
    readerShell.style.setProperty('--reader-font-size', `${next.fontSize}px`);
    applyStatusBarTheme(next.theme);
    fontSizeLabel.textContent = `${next.fontSize}px`;
    if (rendition) {
      rendition.themes.select(next.theme);
      const colors = readerThemeColors(next.theme);
      rendition.themes.override('color', colors.ink, true);
      rendition.themes.override('background-color', colors.paper, true);
      stage.querySelectorAll<HTMLIFrameElement>('iframe').forEach((frame) => {
        if (frame.contentDocument) applyFrameTheme(frame.contentDocument, next.theme);
      });
      rendition.themes.fontSize(`${next.fontSize}px`);
      if (themeChanged) refreshHighlightStyles();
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
  flowSelect.addEventListener('change', () => {
    const nextFlow = flowSelect.value === 'scrolled' ? 'scrolled' : 'paginated';
    if (nextFlow === readerFlow) return;
    const previousFlow = readerFlow;
    flowSelect.disabled = true;
    void runNavigation(async () => {
      if (!rendition) throw new Error('Il lettore non è pronto per cambiare modalità.');
      const beforeRelocated = relocatedEvents;
      let resolveRelocation = (): void => undefined;
      const relocation = new Promise<void>((resolve) => {
        resolveRelocation = resolve;
        relocationWaiters.add(resolve);
      });
      let timerId = 0;
      readerFlow = nextFlow;
      readerShell.classList.toggle('reader-scroll-mode', nextFlow === 'scrolled');
      try {
        rendition.flow(nextFlow);
        await Promise.race([relocation, new Promise<void>((resolve) => { timerId = window.setTimeout(resolve, 3_000); })]);
        recordRenderingEvent(`Modalità lettura ${nextFlow}; relocated ${relocatedEvents - beforeRelocated}; ${layoutSnapshot()}`);
      } finally {
        window.clearTimeout(timerId);
        relocationWaiters.delete(resolveRelocation);
      }
    }).catch((error: unknown) => {
      readerFlow = previousFlow;
      readerShell.classList.toggle('reader-scroll-mode', previousFlow === 'scrolled');
      flowSelect.value = previousFlow;
      setStatus(`Cambio modalità non riuscito: ${error instanceof Error ? error.message : String(error)}`);
    }).finally(() => { flowSelect.disabled = false; });
  });
  themeSelect.addEventListener('change', () => {
    const theme = themeSelect.value as ReaderTheme;
    if (theme === 'light' || theme === 'sepia' || theme === 'dark') {
      applyPreferences({ ...savedPreferences, theme });
    }
  });
  applyStatusBarTheme(preferences.theme);
  themeSelect.addEventListener('change', () => applyStatusBarTheme(savedPreferences.theme));
  const refreshOfflineState = async (): Promise<void> => {
    try {
      const [stats, states, cache] = await Promise.all([
        getQueueStats(), getHighlightQueueStates(bookRow.id), getHighlightCache(bookRow.id),
      ]);
      if (closed) return;
      const previousStates = JSON.stringify([...queuedHighlightStates]);
      queueStats = stats;
      queuedHighlightStates = states;
      const indicator = readerShell.querySelector<HTMLElement>('#reader-queue-indicator');
      const offline = readerShell.querySelector<HTMLElement>('#reader-offline-indicator');
      if (indicator) {
        indicator.hidden = stats.pending === 0;
        indicator.textContent = `☁ ${stats.pending}`;
        indicator.setAttribute('aria-label', `${stats.pending} modifiche in attesa`);
      }
      if (offline) offline.hidden = navigator.onLine;
      let changed = false;
      for (const row of cache?.rows ?? []) {
        const current = savedHighlights.find((item) => item.id === row.id);
        if (localHighlightEdits.has(row.id)) {
          if (current && isNewerHighlight(row, current)) deferredHighlightUpdates.set(row.id, row);
        } else changed = mergeHighlightRow(row) || changed;
      }
      if (!syncCursor) syncCursor = cache?.syncCursor ?? null;
      if (changed) repaintLoadedHighlightSections();
      else if (previousStates !== JSON.stringify([...states])) renderHighlightsList();
      const line = diagnosticPanel?.querySelector('.diagnostic-queue-summary');
      if (line) line.textContent = queueDiagnostic();
    } catch (error) {
      if (!closed) setStatus(`Memoria locale non disponibile. ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const handleQueueEvent = (event: Event): void => {
    const detail = (event as CustomEvent<{ kind: string; message?: string }>).detail;
    if (detail?.kind === 'sent') {
      if (highlightSyncInFlight) syncAgainAfterFlight = true;
      else void synchronizeHighlights();
    }
    void refreshOfflineState();
  };
  window.addEventListener(OFFLINE_QUEUE_EVENT, handleQueueEvent);
  window.addEventListener('offline', handleQueueEvent);
  void refreshOfflineState();
  enableReaderGestures(
    readerShell,
    stage,
    (direction, action) => { void turnPage(direction, action); },
    (action) => { toggleControls(); recordNoNavigation(action); },
    recordNoNavigation,
    (event, hit) => recordInputEvent('documento padre', event, hit),
    showGestureIndicator,
    () => selectionMode,
    () => readerFlow === 'scrolled',
    handleLongPressSelection,
    handleSelectionModeParentTap,
    handleHighlightTap,
    tocEdge,
  );

  try {
    setStatus('Apro il libro…');
    const cached = await timed('Download completato (byte)', getCachedEpub(bookRow.drive_file_id).catch(() => null));
    let epubBytes = cached;
    if (!epubBytes) {
      if (!navigator.onLine) throw new Error('Questo libro non è nella cache. Collegati a Internet per scaricarlo.');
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
    EpubCfi = epubModule.EpubCFI;
    if (closed) return;
    epubBook = epubModule.default(epubBytes);
    await timed('book.ready', epubBook.ready);
    if (closed) return;
    const metadata = await epubBook.loaded.metadata;
    if (closed) return;
    const bookTitle = metadata.title?.trim() || bookRow.filename.replace(/\.epub$/iu, '');
    const bookAuthor = metadata.creator?.trim() || null;
    exportBook = { title: bookTitle, author: bookAuthor };
    title.textContent = bookTitle;
    author.textContent = bookAuthor ?? '';
    if (navigator.onLine && (!bookRow.metadata_read || !bookRow.title?.trim())) void updateBookMetadata(bookRow.id, bookTitle, bookAuthor).catch(() => {
      openingNotice = 'Metadati non salvati nel cloud: controlla la connessione e i permessi Supabase.';
    });
    setStatus('Apro la prima pagina…');
    const dimensions = stage.getBoundingClientRect();
    recordPhase('renderTo', `${Math.round(dimensions.width)} × ${Math.round(dimensions.height)} px; ${layoutSnapshot()}`);
    rendition = epubBook.renderTo(stage, {
      flow: 'paginated',
      manager: 'default',
      spread: 'none',
      width: Math.max(1, Math.round(dimensions.width)),
      height: Math.max(1, Math.round(dimensions.height)),
      snap: false,
    });
    registerThemes(rendition);
    applyPreferences(savedPreferences, false);
    rendition.hooks.content.register((contents: Contents) => {
      const sectionIndex = contents.sectionIndex;
      const source = `iframe sezione ${sectionIndex}`;
      const reportHookError = (block: string, error: unknown): void => {
        const message = error instanceof Error ? error.message : String(error);
        getSectionHighlightDiagnostic(sectionIndex).lastError = `${block}: ${message}`;
        lastHighlightError = `${block}: ${message}`;
        recordRenderingEvent(`Hook content sezione ${sectionIndex}, ${block}: ${message}`);
        updateHighlightDiagnostic();
      };
      try {
        contentHookRuns += 1;
        sectionHookRuns.set(sectionIndex, (sectionHookRuns.get(sectionIndex) ?? 0) + 1);
        if (diagnosticPanel) showDiagnostic();

        try {
          const result: unknown = contents.addStylesheetRules({
            img: { 'max-width': '100%', 'max-height': '100%', 'object-fit': 'contain' },
            html: { 'touch-action': 'pan-y' },
            body: { 'touch-action': 'pan-y' },
            '.epub-container, .epub-view': { 'overflow-x': 'hidden' },
          }, 'mundaneum-reader-images');
          if (result === false) reportHookError('stili base', 'epub.js non ha applicato le regole del lettore.');
          document.querySelectorAll<HTMLElement>('#epub-stage .epub-container, #epub-stage .epub-view').forEach((element) => { element.style.overflowX = 'hidden'; });
        } catch (error) { reportHookError('stili base', error); }

        try {
          applyFrameTheme(contents.document, savedPreferences.theme);
          addFrameCss(contents, forcedReaderThemeCss(), 'mundaneum-reader-forced-theme');
        } catch (error) { reportHookError('tema forzato', error); }

        try { paintSectionHighlights(contents); }
        catch (error) { reportHookError('evidenziazioni', error); }

        void contents.document.fonts.ready.then(() => {
          try { paintSectionHighlights(contents); }
          catch (error) { reportHookError('evidenziazioni dopo font', error); }
        }).catch((error: unknown) => reportHookError('font iframe', error));

        try { attachSelectionDiagnostics(contents.document, sectionIndex); }
        catch (error) { reportHookError('diagnostica selezione', error); }

        try {
          if (!inputCounts[source]) inputCounts[source] = createInputCounts();
          if (!sectionRenditionTouchCounts.has(sectionIndex)) sectionRenditionTouchCounts.set(sectionIndex, { touchstart: 0, touchend: 0 });
          const probeCounts = sectionProbeCounts.get(sectionIndex) ?? { documentElement: 0, window: 0 };
          sectionProbeCounts.set(sectionIndex, probeCounts);
          contents.document.documentElement.addEventListener('touchstart', () => { probeCounts.documentElement += 1; }, { capture: true, passive: true });
          contents.window.addEventListener('touchstart', () => { probeCounts.window += 1; }, { capture: true, passive: true });
          const attachedListeners = enableIframeGestures(
            contents,
            contents.window,
            sectionIndex,
            (direction, action) => { void turnPage(direction, action); },
            (action) => { toggleControls(); recordNoNavigation(action); },
            recordNoNavigation,
            (event, hit) => recordInputEvent(source, event, hit),
            keyHandler,
            showGestureIndicator,
            () => selectionMode,
            () => readerFlow === 'scrolled',
            handleSelectionModeParentTap,
            (x, y) => {
              const rect = contents.window.frameElement?.getBoundingClientRect();
              return rect ? handleHighlightTap(x + rect.left, y + rect.top) : false;
            },
            tocEdge,
          );
          sectionListenerCounts.set(sectionIndex, (sectionListenerCounts.get(sectionIndex) ?? 0) + attachedListeners + 2);
          totalIframeListenerAttachments += attachedListeners + 2;
        } catch (error) { reportHookError('listener gesti', error); }
      } catch (error) {
        reportHookError('errore hook', error);
      }
    });
    rendition.on('touchstart', (_event: Event, contents: Contents) => updateRenditionTouchCount(contents.sectionIndex, 'touchstart'));
    rendition.on('touchend', (_event: Event, contents: Contents) => updateRenditionTouchCount(contents.sectionIndex, 'touchend'));
    rendition.on('relocated', (location: EpubLocation) => {
      relocatedEvents += 1;
      for (const resolve of relocationWaiters) resolve();
      relocationWaiters.clear();
      currentCfi = location.start.cfi;
      currentSection = String(location.start.index);
      toc.setLocation(location.start.href, location.start.cfi, location.start.index);
      currentColumnIndex = `${location.start.displayed.page}/${location.start.displayed.total}`;
      recordRenderingEvent(`relocated: sezione ${currentSection}, CFI ${currentCfi}.`);
      scheduleVisibilityCheck('relocated +300 ms');
      updateProgressDisplay(location.start.cfi);
      if (ignoreFirstRelocation) {
        ignoreFirstRelocation = false;
        return;
      }
      scheduleProgress(location.start.cfi);
    });
    rendition.on('rendered', () => {
      recordRenderingEvent(`rendered: sezione ${currentSection}, viste rendition ${rendition?.views().length ?? 0}.`);
      scheduleVisibilityCheck('rendered +300 ms');
    });

    await timed('display', displayPage());
    recordPhase('display', 'prima pagina mostrata');
    void toc.load(epubBook);
    void loadMarkdownChapters(epubBook).then((chapters) => highlightExport.setChapters(chapters)).catch(() => highlightExport.setChapters([]));
    await refreshOfflineState();
    getCurrentContents().forEach((contents) => paintSectionHighlights(contents));
    renderHighlightsList();
    updateHighlightDiagnostic();
    void synchronizeHighlights(true);
    setStatus(openingNotice);
    void epubBook.locations.generate(1000).then(() => {
      locationsReady = true;
      toc.setLocationsReady();
      renderHighlightsList();
      updateProgressDiagnostic();
      finalizeProgressAfterLocations();
      recordPhase('locations', 'percentuale pronta');
    }).catch((error: unknown) => recordPhase('locations', error instanceof Error ? error.message : 'errore'));

    const localProgress = await getCachedProgress(bookRow.id).catch(() => null);
    if (localProgress) remoteProgress = { ...localProgress, user_id: bookRow.user_id };
    if (navigator.onLine) {
      try {
        await drainOfflineQueue();
        const cloudProgress = await timed('Lettura progresso remoto', getProgress(bookRow.id));
        if (cloudProgress && (!remoteProgress || Date.parse(cloudProgress.updated_at) >= Date.parse(remoteProgress.updated_at))) {
          remoteProgress = cloudProgress;
          await cacheRemoteProgress(cloudProgress).catch(() => undefined);
        }
      } catch {
        openingNotice = localProgress ? 'Progresso locale ripristinato.' : 'Progresso cloud non disponibile.';
      }
    }
    remoteProgressLoaded = true;
    setDisplayedProgress(remoteProgress?.percentage ?? null, remoteProgress ? 'remota' : 'in attesa');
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
        await timed('Posizione ripristinata', displayPage(startCfi));
        recordPhase('Posizione ripristinata', 'CFI valido');
      } catch {
        openingNotice = 'La posizione salvata non è valida; il libro parte dall’inizio.';
        recordPhase('Posizione ripristinata', 'CFI non valido, ignorato');
      }
    } else {
      recordPhase('Posizione ripristinata', 'nessun progresso remoto; inizio del libro');
    }
    if (closed) return;
    openingPositionResolved = true;
    finalizeProgressAfterLocations();
    setStatus([openingNotice, remoteProgress && startCfi ? 'Progresso ripristinato dal cloud.' : '']
      .filter(Boolean).join(' · '));
    clearTimeout(slowLoadTimer);
    hideDiagnostic();
    window.requestAnimationFrame(() => rendition?.resize(stage.clientWidth, stage.clientHeight));
  } catch (error) {
    if (!closed) {
      const message = error instanceof Error ? error.message : `Errore nella fase “${activePhase}”.`;
      setStatus(message);
      readerShell.classList.add('reader-warning', 'controls-visible');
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
        <button id="reader-toc-button" type="button" aria-controls="reader-toc-overlay" aria-expanded="false">Indice</button>
        <div class="reader-settings" aria-label="Impostazioni di lettura">
          <button id="reader-selection-toggle" type="button" aria-pressed="false">Selezione testo</button>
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
          <label class="flow-control" for="reader-flow">
            <span>Modo di lettura</span>
            <select id="reader-flow" aria-label="Modo di lettura">
              <option value="paginated" selected>Pagine</option>
              <option value="scrolled">Scorrimento</option>
            </select>
          </label>
          <button id="reader-reload-page" type="button">Ricarica pagina</button>
          <div class="reader-queue-control">
            <button id="reader-highlights-button" type="button">Evidenziazioni (0)</button>
            <span id="reader-queue-indicator" hidden></span>
            <small id="reader-offline-indicator" hidden>In attesa di rete</small>
          </div>
          <button id="reader-diagnostic-button" type="button">Diagnostica</button>
        </div>
      </div>
      <p id="reader-status" class="reader-status" role="status" aria-live="polite">Caricamento dell’EPUB…</p>
      <div id="reader-empty-notice" class="reader-empty-notice" role="status" hidden><span data-empty-message></span><button type="button" data-reload-page>Ricarica pagina</button></div>
      <section class="reader-view" aria-label="Pagina del libro">
        <div id="epub-stage" class="epub-stage"></div>
      </section>
      <div id="reader-toc-overlay" class="reader-toc-overlay" aria-hidden="true">
        <button type="button" class="reader-toc-backdrop" data-toc-backdrop aria-label="Chiudi indice" tabindex="-1"></button>
        <aside class="reader-toc-panel" aria-label="Indice del libro">
          <header><h2>Indice</h2><button type="button" data-toc-close aria-label="Chiudi indice">X</button></header>
          <nav id="reader-toc" class="reader-toc-list"><p>Caricamento dell’indice…</p></nav>
        </aside>
      </div>
      <div id="reader-selection-banner" class="reader-selection-banner" hidden><span>Modalità selezione · tocca “Esci da selezione” per tornare alla lettura</span><span class="reader-selection-hint">Tieni premuto su una parola.</span></div>
      <div id="reader-selection-active-label" class="reader-selection-active-label" hidden>Selezione attiva</div>
      <div id="highlight-action-bar" class="highlight-action-bar" role="toolbar" aria-label="Azioni sul testo selezionato" hidden>
        <button type="button" data-highlight-color="yellow" aria-label="Evidenzia in giallo" class="highlight-swatch-control"><span class="highlight-swatch-dot swatch-yellow" aria-hidden="true"></span></button>
        <button type="button" data-highlight-color="green" aria-label="Evidenzia in verde" class="highlight-swatch-control"><span class="highlight-swatch-dot swatch-green" aria-hidden="true"></span></button>
        <button type="button" data-highlight-color="blue" aria-label="Evidenzia in azzurro" class="highlight-swatch-control"><span class="highlight-swatch-dot swatch-blue" aria-hidden="true"></span></button>
        <button type="button" data-highlight-color="pink" aria-label="Evidenzia in rosa" class="highlight-swatch-control"><span class="highlight-swatch-dot swatch-pink" aria-hidden="true"></span></button>
        <button type="button" data-highlight-remove class="highlight-swatch-control" aria-label="Rimuovi evidenziazione" hidden><span class="highlight-swatch-dot swatch-none" aria-hidden="true"></span></button>
        <button type="button" data-highlight-note>Nota</button><button type="button" data-highlight-cancel>Annulla</button>
      </div>
      <section id="highlight-note-panel" class="highlight-note-panel" aria-label="Aggiungi una nota" hidden>
        <h2 data-note-heading>Aggiungi una nota</h2>
        <label for="highlight-note-input">Nota</label>
        <textarea id="highlight-note-input" lang="it" autocapitalize="sentences" spellcheck="true" rows="4"></textarea>
        <div data-note-color-picker><label for="highlight-note-color">Colore</label><select id="highlight-note-color"><option value="yellow">Giallo</option><option value="green">Verde</option><option value="blue">Azzurro</option><option value="pink">Rosa</option></select></div>
        <div id="highlight-edit-colors" hidden><span>Colore</span></div>
        <div class="highlight-note-actions"><button type="button" data-note-save>Salva</button><button type="button" class="secondary" data-note-cancel>Annulla</button></div>
      </section>
      <aside id="reader-highlights-panel" class="reader-highlights-panel" aria-label="Evidenziazioni" hidden>
        <header><h2>Evidenziazioni</h2><div><button type="button" data-highlights-refresh>Aggiorna</button><button type="button" data-export-open aria-expanded="false" aria-controls="highlight-export-menu" disabled>Esporta</button><button type="button" data-highlights-close>Chiudi</button></div></header>
        <small data-export-empty>Nessuna evidenziazione da esportare</small>
        <div id="highlight-export-menu" class="highlight-export-menu" data-export-menu hidden>
          <small data-export-loading>Preparazione dei capitoli…</small>
          <button type="button" data-export-copy>Copia Markdown</button>
          <button type="button" data-export-share>Condividi</button>
          <button type="button" data-export-download>Scarica file .md</button>
        </div>
        <div id="reader-highlights-list" class="reader-highlights-list"></div>
      </aside>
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

function caretRangeAtPoint(frameDocument: Document, x: number, y: number): Range | null {
  const caretDocument = frameDocument as CaretPointDocument;
  let directRange: Range | null = null;
  try {
    directRange = caretDocument.caretRangeFromPoint?.(x, y) ?? null;
  } catch {
    directRange = null;
  }
  if (directRange?.startContainer.nodeType === Node.TEXT_NODE) return directRange;
  const caret = caretDocument.caretPositionFromPoint?.(x, y);
  if (!caret || caret.offsetNode.nodeType !== Node.TEXT_NODE) return null;
  const range = frameDocument.createRange();
  try {
    range.setStart(caret.offsetNode, caret.offset);
    range.collapse(true);
    return range;
  } catch {
    return null;
  }
}

function wordRangeFromCaret(caretRange: Range): { range: Range; text: string } | null {
  const node = caretRange.startContainer;
  if (node.nodeType !== Node.TEXT_NODE) return null;
  const text = node.textContent ?? '';
  const isWordCharacter = (character: string): boolean => /[\p{L}\p{N}'’]/u.test(character);
  let position = caretRange.startOffset;
  if (!isWordCharacter(text[position] ?? '') && position > 0 && isWordCharacter(text[position - 1])) position -= 1;
  if (!isWordCharacter(text[position] ?? '')) return null;
  let start = position;
  let end = position + 1;
  while (start > 0 && isWordCharacter(text[start - 1])) start -= 1;
  while (end < text.length && isWordCharacter(text[end])) end += 1;
  const selectedText = text.slice(start, end);
  if (!/[\p{L}\p{N}]/u.test(selectedText)) return null;
  const range = caretRange.startContainer.ownerDocument?.createRange();
  if (!range) return null;
  range.setStart(node, start);
  range.setEnd(node, end);
  return { range, text: selectedText };
}

function enableIframeGestures(
  contents: Contents,
  frameWindow: Window,
  sectionIndex: number,
  navigate: (direction: PageDirection, action: NavigationAction) => void,
  toggleControls: (action: NavigationAction) => void,
  recordDecision: (action: NavigationAction) => void,
  onInput: (event: Event, hitElement?: string) => void,
  keyHandler: (event: KeyboardEvent) => void,
  showIndicator: (source: InputSource, x: number, y: number, label: string) => void,
  isSelectionMode: () => boolean,
  isScrolled: () => boolean,
  onSelectionModeTap: (source: string, action: NavigationAction) => void,
  onHighlightTap: (x: number, y: number) => boolean,
  tocEdge: TocEdgeGesture,
): number {
  const document = contents.document;
  const root = document.documentElement;
  root.setAttribute('data-reader-section', String(sectionIndex));
  root.style.touchAction = 'pan-y';
  document.body.style.touchAction = 'pan-y';
  document.body.style.overscrollBehaviorX = 'none';
  blockZoom(document);
  const listenerCount = wirePageGestures(document, frameWindow, document.documentElement, `iframe sezione ${sectionIndex}`, navigate, toggleControls, recordDecision, onInput, showIndicator, isSelectionMode, isScrolled, undefined, onSelectionModeTap, onHighlightTap, {
    isStart: (point) => {
      const rect = frameWindow.frameElement?.getBoundingClientRect();
      return rect ? tocEdge.isStart({ x: point.x + rect.left, y: point.y + rect.top }) : false;
    },
    open: tocEdge.open,
  });
  document.addEventListener('keydown', keyHandler, true);
  return listenerCount + 1;
}

function enableReaderGestures(
  shell: HTMLElement,
  stage: HTMLElement,
  navigate: (direction: PageDirection, action: NavigationAction) => void,
  toggleControls: (action: NavigationAction) => void,
  recordDecision: (action: NavigationAction) => void,
  onInput: (event: Event, hitElement?: string) => void,
  showIndicator: (source: InputSource, x: number, y: number, label: string) => void,
  isSelectionMode: () => boolean,
  isScrolled: () => boolean,
  onLongPress: (x: number, y: number, action: NavigationAction) => void,
  onSelectionModeTap: (source: string, action: NavigationAction) => void,
  onHighlightTap: (x: number, y: number) => boolean,
  tocEdge: TocEdgeGesture,
): void {
  shell.style.touchAction = 'pan-y';
  stage.style.touchAction = 'pan-y';
  blockZoom(document);
  stage.style.background = 'transparent';
  stage.style.pointerEvents = 'auto';
  wirePageGestures(document, window, stage, 'documento padre', navigate, toggleControls, recordDecision, onInput, showIndicator, isSelectionMode, isScrolled, onLongPress, onSelectionModeTap, onHighlightTap, tocEdge);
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
  eventWindow: Window,
  boundsElement: HTMLElement,
  inputSource: string,
  navigate: (direction: PageDirection, action: NavigationAction) => void,
  toggleControls: (action: NavigationAction) => void,
  recordDecision: (action: NavigationAction) => void,
  onInput: (event: Event, hitElement?: string) => void,
  showIndicator: (source: InputSource, x: number, y: number, label: string) => void,
  isSelectionMode: () => boolean,
  isScrolled: () => boolean,
  onLongPress?: (x: number, y: number, action: NavigationAction) => void,
  onSelectionModeTap?: (source: string, action: NavigationAction) => void,
  onHighlightTap?: (x: number, y: number) => boolean,
  tocEdge?: TocEdgeGesture,
): number {
  interface GestureStart { x: number; y: number; time: number; target: EventTarget | null; id: number; hitElement: string; }
  let pointerStart: GestureStart | null = null;
  let touchStart: GestureStart | null = null;
  const processedEvents = new WeakSet<Event>();
  let listenerCount = 0;
  const listenCapture = (eventName: InputEventKind, handler: (event: Event) => void, passive: boolean): void => {
    const oncePerEvent = (event: Event): void => {
      if (processedEvents.has(event)) return;
      processedEvents.add(event);
      handler(event);
    };
    target.addEventListener(eventName, oncePerEvent, { capture: true, passive });
    eventWindow.addEventListener(eventName, oncePerEvent, { capture: true, passive });
    listenerCount += 2;
  };
  const describeTarget = (element: Element | null): string => {
    if (!element) return 'nessun elemento';
    const tag = element.tagName.toLowerCase();
    const id = element.id ? `#${element.id}` : '';
    const classes = typeof element.className === 'string'
      ? element.className.trim().split(/\s+/u).filter(Boolean).map((className) => `.${className}`).join('')
      : '';
    return `${tag}${id}${classes}`;
  };
  const hitTest = (x: number, y: number): string => describeTarget(target.elementFromPoint(x, y));
  const makeAction = (source: string, start: GestureStart, x: number, y: number, zone: string, decision: string): NavigationAction => {
    const labels: Record<string, string> = {
      'tap sinistro': 'tap sinistro',
      'tap destro': 'tap destro',
      'tap centro': 'tap centro',
      'swipe sinistra': 'swipe avanti',
      'swipe destra': 'swipe indietro',
      'pressione lunga': 'seleziona parola',
      'tap controllo': 'ignorato: controllo',
      gesto: `ignorato: ${decision}`,
    };
    showIndicator(inputSource, x, y, labels[source] ?? source);
    return {
      source: `${source} · ${inputSource}`,
      start: { x: start.x, y: start.y },
      end: { x, y },
      zone,
      decision,
      hitElement: start.hitElement,
    };
  };
  const applyZoneOrSwipe = (start: GestureStart, x: number, y: number, endTime: number): void => {
    const dx = x - start.x;
    const dy = y - start.y;
    const movement = Math.hypot(dx, dy);
    const startedOnControl = isControlTarget(start.target);
    const startedOnOverlay = Boolean((start.target as Element | null)?.closest?.('.reader-highlights-panel, .highlight-note-panel, .reader-highlight-label, .highlight-toast, .reader-toc-overlay'));
    if (startedOnOverlay) {
      recordDecision(makeAction('tap controllo', start, x, y, 'pannello', 'gesto gestito dal pannello'));
      return;
    }
    if (isSelectionMode()) {
      const action = makeAction('gesto', start, x, y, 'modalità selezione', 'gesto di navigazione disattivato');
      if (endTime - start.time <= 450 && movement < 10 && !startedOnControl && onSelectionModeTap) {
        onSelectionModeTap(inputSource, action);
      } else {
        recordDecision(action);
      }
      return;
    }
    const swipeThreshold = startedOnControl ? 20 : 40;
    if (Math.abs(dx) >= swipeThreshold && Math.abs(dx) > Math.abs(dy)) {
      if (!startedOnControl && tocEdge?.isStart(start)) {
        if (dx > 60) tocEdge.open();
        recordDecision(makeAction('gesto', start, x, y, 'bordo sinistro', dx > 60 ? 'indice aperto' : 'navigazione ignorata'));
        return;
      }
      if (isScrolled()) {
        recordDecision(makeAction('gesto', start, x, y, 'modalità scorrimento', 'swipe orizzontale ignorato'));
        return;
      }
      const direction: PageDirection = dx < 0 ? 'next' : 'previous';
      const source = dx < 0 ? 'swipe sinistra' : 'swipe destra';
      const swipeDirection = dx < 0 ? 'verso sinistra' : 'verso destra';
      navigate(direction, makeAction(source, start, x, y, `swipe ${swipeDirection}`, `${direction === 'next' ? 'pagina avanti' : 'pagina indietro'}; dx=${Math.round(dx)}, dy=${Math.round(dy)}`));
      return;
    }
    if (endTime - start.time > 450) {
      const action = makeAction('pressione lunga', start, x, y, 'testo', 'pressione lunga senza movimento');
      if (movement < 10 && !startedOnControl && inputSource === 'documento padre' && !isScrolled() && onLongPress) {
        onLongPress(x, y, action);
      } else {
        recordDecision(action);
      }
      return;
    }
    if (movement >= 10) {
      recordDecision(makeAction('gesto', start, x, y, 'contenitore', `ignorato: movimento ${movement.toFixed(0)} px non classificato`));
      return;
    }
    if (startedOnControl) {
      recordDecision(makeAction('tap controllo', start, x, y, 'controllo', 'nessuna navigazione'));
      return;
    }
    if (onHighlightTap?.(x, y)) {
      recordDecision(makeAction('tap evidenziazione', start, x, y, 'evidenziazione', 'mostra testo e nota; nessuna navigazione'));
      return;
    }
    const rect = boundsElement.getBoundingClientRect();
    const relativeX = x - rect.left;
    const zone = relativeX < rect.width / 3 ? 'terzo sinistro' : relativeX > rect.width * 2 / 3 ? 'terzo destro' : 'terzo centrale';
    const zoneDetails = `${zone}; x relativo ${Math.round(relativeX)}/${Math.round(rect.width)}`;
    if (zone === 'terzo sinistro') navigate('previous', makeAction('tap sinistro', start, x, y, zoneDetails, 'pagina indietro'));
    else if (zone === 'terzo destro') navigate('next', makeAction('tap destro', start, x, y, zoneDetails, 'pagina avanti'));
    else toggleControls(makeAction('tap centro', start, x, y, zone, 'mostra o nasconde i controlli'));
  };
  listenCapture('pointerdown', (rawEvent) => {
    const event = rawEvent as PointerEvent;
    onInput(event);
    if (!event.isPrimary || event.button !== 0 || event.pointerType === 'touch') return;
    pointerStart = { x: event.clientX, y: event.clientY, time: Date.now(), target: event.target, id: event.pointerId, hitElement: describeTarget(event.target as Element | null) };
  }, true);
  listenCapture('pointermove', (event) => {
    onInput(event);
  }, true);
  listenCapture('pointerup', (rawEvent) => {
    const event = rawEvent as PointerEvent;
    onInput(event);
    if (!pointerStart || pointerStart.id !== event.pointerId) return;
    const start = pointerStart;
    pointerStart = null;
    applyZoneOrSwipe(start, event.clientX, event.clientY, Date.now());
  }, true);
  listenCapture('pointercancel', (event) => {
    onInput(event);
    const pointer = event as PointerEvent;
    if (pointerStart?.id === pointer.pointerId) pointerStart = null;
  }, true);
  listenCapture('touchstart', (rawEvent) => {
    const event = rawEvent as TouchEvent;
    const touch = event.touches[0];
    const hit = touch ? hitTest(touch.clientX, touch.clientY) : 'nessun elemento';
    onInput(event, hit);
    if (event.touches.length !== 1) { touchStart = null; return; }
    touchStart = { x: touch.clientX, y: touch.clientY, time: Date.now(), target: event.target, id: touch.identifier, hitElement: hit };
  }, true);
  listenCapture('touchmove', (rawEvent) => {
    const event = rawEvent as TouchEvent;
    onInput(event);
    if (!touchStart) return;
    const touch = [...event.changedTouches].find((item) => item.identifier === touchStart?.id);
    if (!touch) return;
    const dx = touch.clientX - touchStart.x;
    const dy = touch.clientY - touchStart.y;
    const overlayStart = Boolean((touchStart.target as Element | null)?.closest?.('.reader-highlights-panel, .highlight-note-panel, .reader-highlight-label, .highlight-toast, .reader-toc-overlay'));
    if (!overlayStart && !isSelectionMode() && !isControlTarget(touchStart.target) && tocEdge?.isStart(touchStart) &&
        Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) && event.cancelable) {
      event.preventDefault();
      return;
    }
    if (!overlayStart && !isSelectionMode() && !isScrolled() && Math.abs(dx) >= (isControlTarget(touchStart.target) ? 20 : 40) && Math.abs(dx) > Math.abs(dy) && event.cancelable) event.preventDefault();
  }, false);
  listenCapture('touchend', (rawEvent) => {
    const event = rawEvent as TouchEvent;
    onInput(event);
    if (!touchStart) return;
    const touch = [...event.changedTouches].find((item) => item.identifier === touchStart?.id);
    if (!touch) return;
    const start = touchStart;
    touchStart = null;
    applyZoneOrSwipe(start, touch.clientX, touch.clientY, Date.now());
  }, true);
  listenCapture('touchcancel', (rawEvent) => {
    const event = rawEvent as TouchEvent;
    onInput(event);
    if (touchStart) {
      const touch = event.changedTouches[0];
      showIndicator(inputSource, touch?.clientX ?? touchStart.x, touch?.clientY ?? touchStart.y, 'ignorato: gesto annullato dal browser');
      recordDecision({
        source: `touchcancel · ${inputSource}`,
        start: { x: touchStart.x, y: touchStart.y },
        end: { x: touch?.clientX ?? touchStart.x, y: touch?.clientY ?? touchStart.y },
        zone: 'gesto cancellato',
        decision: 'annullato dal browser; nessuna chiamata',
        hitElement: touchStart.hitElement,
      });
    }
    touchStart = null;
  }, true);
  return listenerCount;
}

function isControlTarget(target: EventTarget | null): boolean {
  const element = target as Element | null;
  return Boolean(element && typeof element.closest === 'function' && element.closest('button, select, summary, a, input, textarea, .reader-controls, .reader-highlights-panel, .highlight-note-panel'));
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

