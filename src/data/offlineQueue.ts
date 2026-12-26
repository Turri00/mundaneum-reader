import type { BookRow } from './books';
import { applyHighlightRow, createHighlight, type HighlightRow } from './highlights';
import { applyQueuedProgress, type ProgressRow, type QueuedProgress } from './progress';
import { isPermanentError } from './requestError';

export type HighlightOperation = 'highlight_create' | 'highlight_update' | 'highlight_delete' | 'highlight_restore';
type QueueInput =
  | { type: HighlightOperation; bookId: string; userId: string; payload: HighlightRow }
  | { type: 'progress_set'; bookId: string; userId: string; payload: QueuedProgress };

type QueueOperation = QueueInput & {
  id: string;
  seq?: number;
  createdAt: string;
  attempts: number;
  lastError: string | null;
  state: 'pending' | 'sending' | 'failed';
  leaseUntil?: number;
};

export interface HighlightCache { bookId: string; rows: HighlightRow[]; syncCursor?: string | null; cancelledCreates?: string[] }
export type CachedProgress = Omit<ProgressRow, 'user_id'>;
export interface QueueStats { pending: number; failed: number; lastFlush: string | null; lastError: string | null }

const DATABASE = 'mundaneum-reader-offline';
const VERSION = 1;
const OPERATIONS = 'operations';
const HIGHLIGHTS = 'highlights';
const PROGRESS = 'progress';
const LIBRARY = 'library';
const META = 'meta';
export const OFFLINE_QUEUE_EVENT = 'mundaneum-offline-queue';
let activeUser: string | null = null;
let running: Promise<void> | null = null;
let retryTimer = 0;
let retryStep = 0;
let deferredWork = false;
const delays = [2_000, 5_000, 15_000, 60_000];

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore(OPERATIONS, { keyPath: 'seq', autoIncrement: true });
      db.createObjectStore(HIGHLIGHTS, { keyPath: 'bookId' });
      db.createObjectStore(PROGRESS, { keyPath: 'book_id' });
      db.createObjectStore(LIBRARY, { keyPath: 'key' });
      db.createObjectStore(META);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error('La memoria locale non è disponibile.'));
    request.onblocked = () => reject(new Error('La memoria locale è occupata da un’altra scheda.'));
  });
}

async function transaction<T>(
  stores: string[], mode: IDBTransactionMode,
  run: (tx: IDBTransaction, result: (value: T) => void) => void,
): Promise<T> {
  const db = await openDatabase();
  return await new Promise<T>((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    let value: T;
    tx.oncomplete = () => { db.close(); resolve(value); };
    tx.onerror = tx.onabort = () => { db.close(); reject(tx.error ?? new Error('Operazione sulla memoria locale interrotta.')); };
    try { run(tx, (result) => { value = result; }); }
    catch (error) { tx.abort(); db.close(); reject(error); }
  });
}

async function readValue<T>(store: string, key: IDBValidKey): Promise<T | null> {
  return await transaction<T | null>([store], 'readonly', (tx, result) => {
    const request = tx.objectStore(store).get(key);
    request.onsuccess = () => result((request.result as T | undefined) ?? null);
  });
}

function notify(kind: 'change' | 'drained' | 'sent' | 'error', message?: string): void {
  window.dispatchEvent(new CustomEvent(OFFLINE_QUEUE_EVENT, { detail: { kind, message } }));
}

export function setOfflineQueueUser(userId: string | null): void {
  activeUser = userId;
  if (userId) {
    void getQueueStats().then((stats) => {
      if (stats.pending) deferredWork = true;
      return drainOfflineQueue();
    }).catch((error: unknown) => notify('error', String(error)));
  } else { window.clearTimeout(retryTimer); retryTimer = 0; deferredWork = false; }
}

export function getHighlightCache(bookId: string): Promise<HighlightCache | null> {
  return readValue(HIGHLIGHTS, bookId);
}

export function getCachedProgress(bookId: string): Promise<CachedProgress | null> {
  return readValue(PROGRESS, bookId);
}

export async function cacheLibrary(userId: string, category: string, books: BookRow[]): Promise<void> {
  await transaction<void>([LIBRARY], 'readwrite', (tx) => {
    tx.objectStore(LIBRARY).put({ key: `${userId}:${category}`, books });
  });
}

export async function getCachedLibrary(userId: string, category: string): Promise<BookRow[] | null> {
  const entry = await readValue<{ books: BookRow[] }>(LIBRARY, `${userId}:${category}`);
  return entry?.books ?? null;
}

export async function cacheRemoteProgress(row: ProgressRow): Promise<void> {
  await transaction<void>([PROGRESS], 'readwrite', (tx) => {
    const store = tx.objectStore(PROGRESS);
    const request = store.get(row.book_id);
    request.onsuccess = () => {
      const current = request.result as CachedProgress | undefined;
      if (!current || Date.parse(row.updated_at) >= Date.parse(current.updated_at)) store.put(row);
    };
  });
}

function mergeRows(cache: HighlightCache, rows: HighlightRow[]): void {
  for (const row of rows) {
    const index = cache.rows.findIndex((item) => item.id === row.id);
    if (index < 0) cache.rows.push(row);
    else if (Date.parse(row.updated_at) >= Date.parse(cache.rows[index].updated_at)) cache.rows[index] = row;
  }
}

export async function cacheRemoteHighlights(bookId: string, rows: HighlightRow[], syncCursor: string | null): Promise<HighlightCache> {
  return await transaction<HighlightCache>([HIGHLIGHTS], 'readwrite', (tx, result) => {
    const store = tx.objectStore(HIGHLIGHTS);
    const request = store.get(bookId);
    request.onsuccess = () => {
      const cache = (request.result as HighlightCache | undefined) ?? { bookId, rows: [], syncCursor: null };
      mergeRows(cache, rows);
      cache.syncCursor = syncCursor;
      store.put(cache);
      result(cache);
    };
  });
}

function target(operation: QueueInput): string {
  return operation.type === 'progress_set' ? `progress:${operation.bookId}` : `highlight:${operation.payload.id}`;
}

// Only pending operations are compacted. A sending operation may already have reached the server.
export function compactOperation(existing: QueueOperation | undefined, incoming: QueueInput): 'append' | 'replace' | 'cancel' {
  if (!existing) return 'append';
  if (existing.type === 'highlight_create' && incoming.type === 'highlight_delete')
    return existing.attempts === 0 ? 'cancel' : 'append';
  return 'replace';
}

export async function enqueueOffline(input: QueueInput, send = true): Promise<void> {
  await transaction<void>([OPERATIONS, HIGHLIGHTS, PROGRESS], 'readwrite', (tx) => {
    const operations = tx.objectStore(OPERATIONS);
    const highlights = tx.objectStore(HIGHLIGHTS);
    const read = highlights.get(input.bookId);
    read.onsuccess = () => {
      const cache: HighlightCache = (read.result as HighlightCache | undefined) ?? { bookId: input.bookId, rows: [], syncCursor: null };
      const cancelled = new Set(cache.cancelledCreates ?? []);
      let effective = input;
      if (input.type === 'highlight_restore' && cancelled.delete(input.payload.id)) {
        effective = { ...input, type: 'highlight_create' };
      }
      const request = operations.getAll();
      request.onsuccess = () => {
      const all = request.result as QueueOperation[];
      const previous = all.filter((op) => op.userId === effective.userId && op.state === 'pending' && target(op) === target(effective)).at(-1);
      const action = compactOperation(previous, effective);
      if (action === 'cancel' && previous?.seq !== undefined) {
        operations.delete(previous.seq);
        if (effective.type !== 'progress_set') cancelled.add(effective.payload.id);
      }
      else if (action === 'replace' && previous) {
        const type = previous.type === 'highlight_create' ? 'highlight_create' : effective.type;
        operations.put({ ...previous, ...effective, type, lastError: null });
      } else {
        operations.add({ ...effective, id: crypto.randomUUID(), createdAt: new Date().toISOString(), attempts: 0, lastError: null, state: 'pending' });
      }
      if (input.type === 'progress_set') {
        const row = input.payload;
        tx.objectStore(PROGRESS).put({
          book_id: input.bookId, cfi: row.cfi, percentage: row.percentage ?? 0,
          device_id: row.deviceId, updated_at: row.updatedAt,
        });
      } else {
        mergeRows(cache, [input.payload]);
        cache.cancelledCreates = [...cancelled];
        highlights.put(cache);
      }
      };
    };
  });
  if (!navigator.onLine) deferredWork = true;
  notify('change');
  if (send) void drainOfflineQueue();
}

export async function getHighlightQueueStates(bookId: string): Promise<Map<string, 'pending' | 'failed'>> {
  return await transaction<Map<string, 'pending' | 'failed'>>([OPERATIONS], 'readonly', (tx, result) => {
    const request = tx.objectStore(OPERATIONS).getAll();
    request.onsuccess = () => {
      const states = new Map<string, 'pending' | 'failed'>();
      for (const op of request.result as QueueOperation[]) {
        if (op.userId !== activeUser || op.bookId !== bookId || op.type === 'progress_set') continue;
        states.set(op.payload.id, op.state === 'failed' ? 'failed' : 'pending');
      }
      result(states);
    };
  });
}

export async function getQueueStats(bookId?: string): Promise<QueueStats> {
  return await transaction<QueueStats>([OPERATIONS, META], 'readonly', (tx, result) => {
    const meta = tx.objectStore(META).get(`flush:${activeUser ?? ''}`);
    const request = tx.objectStore(OPERATIONS).getAll();
    request.onsuccess = () => {
      const info = meta.result as { at: string; error: string | null } | undefined;
      const all = (request.result as QueueOperation[]).filter((op) => op.userId === activeUser);
      const relevant = bookId ? all.filter((op) => op.bookId === bookId) : all;
      const failedError = relevant.filter((op) => op.state === 'failed').at(-1)?.lastError;
      result({
        pending: relevant.filter((op) => op.state !== 'failed').length,
        failed: relevant.filter((op) => op.state === 'failed').length,
        lastFlush: info?.at ?? null, lastError: failedError ?? info?.error ?? null,
      });
    };
  });
}

async function claimNext(userId: string): Promise<QueueOperation | null> {
  return await transaction<QueueOperation | null>([OPERATIONS], 'readwrite', (tx, result) => {
    const store = tx.objectStore(OPERATIONS);
    const request = store.getAll();
    request.onsuccess = () => {
      const all = (request.result as QueueOperation[]).filter((op) => op.userId === userId);
      const now = Date.now();
      if (all.some((op) => op.state === 'sending' && (op.leaseUntil ?? 0) > now)) { result(null); return; }
      const next = all.filter((op) => op.state !== 'failed')
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || (a.seq ?? 0) - (b.seq ?? 0))[0];
      if (!next) { result(null); return; }
      next.state = 'sending';
      next.leaseUntil = now + 60_000;
      store.put(next);
      result(next);
    };
  });
}

async function finishOperation(op: QueueOperation, remote: HighlightRow | ProgressRow | null): Promise<void> {
  await transaction<void>([OPERATIONS, HIGHLIGHTS, PROGRESS, META], 'readwrite', (tx) => {
    if (op.seq !== undefined) tx.objectStore(OPERATIONS).delete(op.seq);
    if (remote && op.type === 'progress_set') {
      const store = tx.objectStore(PROGRESS);
      const request = store.get(op.bookId);
      request.onsuccess = () => {
        const current = request.result as CachedProgress | undefined;
        if (!current || Date.parse(remote.updated_at) >= Date.parse(current.updated_at)) store.put(remote);
      };
    } else if (remote && op.type !== 'progress_set') {
      const store = tx.objectStore(HIGHLIGHTS);
      const request = store.get(op.bookId);
      request.onsuccess = () => {
        const cache = (request.result as HighlightCache | undefined) ?? { bookId: op.bookId, rows: [], syncCursor: null };
        mergeRows(cache, [remote as HighlightRow]);
        store.put(cache);
      };
    }
    tx.objectStore(META).put({ at: new Date().toISOString(), error: null }, `flush:${op.userId}`);
  });
}

async function failOperation(op: QueueOperation, error: unknown): Promise<boolean> {
  const permanent = isPermanentError(error);
  const message = error instanceof Error ? error.message : String(error);
  await transaction<void>([OPERATIONS, META], 'readwrite', (tx) => {
    tx.objectStore(OPERATIONS).put({ ...op, state: permanent ? 'failed' : 'pending',
      attempts: op.attempts + 1, lastError: message, leaseUntil: 0 });
    tx.objectStore(META).put({ at: new Date().toISOString(), error: message }, `flush:${op.userId}`);
  });
  if (permanent) notify('error', message);
  return permanent;
}

function scheduleRetry(): void {
  window.clearTimeout(retryTimer);
  const delay = delays[Math.min(retryStep, delays.length - 1)];
  retryStep += 1;
  retryTimer = window.setTimeout(() => { retryTimer = 0; void drainOfflineQueue(); }, delay);
}

export async function drainOfflineQueue(): Promise<void> {
  if (running) return running;
  if (!activeUser) return;
  window.clearTimeout(retryTimer);
  retryTimer = 0;
  const userId = activeUser;
  const task = (async (): Promise<void> => {
    let sent = false;
    try {
      const initial = await getQueueStats();
      if (!initial.pending) return;
      if (!navigator.onLine) { deferredWork = true; scheduleRetry(); return; }
      while (activeUser === userId) {
        const op = await claimNext(userId);
        if (!op) {
          if ((await getQueueStats()).pending) scheduleRetry();
          break;
        }
        try {
          let remote: HighlightRow | ProgressRow | null;
          if (op.type === 'progress_set') remote = await applyQueuedProgress(op.payload);
          else if (op.type === 'highlight_create') {
            const row = op.payload;
            remote = await createHighlight({ id: row.id, bookId: row.book_id, cfiRange: row.cfi_range,
              textExcerpt: row.text_excerpt, color: row.color, note: row.note, createdAt: row.created_at, updatedAt: row.updated_at });
          } else remote = await applyHighlightRow(op.payload);
          await finishOperation(op, remote);
          sent = true;
          retryStep = 0;
          notify('change');
        } catch (error) {
          if (!(await failOperation(op, error))) { deferredWork = true; scheduleRetry(); break; }
          notify('change');
        }
      }
      const final = await getQueueStats();
      if (sent) notify('sent');
      if (sent && !final.pending && !final.failed && deferredWork) { deferredWork = false; notify('drained'); }
    } catch (error) {
      notify('error', error instanceof Error ? error.message : String(error));
      scheduleRetry();
    }
  })();
  running = task;
  try { await task; } finally {
    if (running === task) running = null;
    if (!retryTimer && activeUser === userId) {
      void getQueueStats().then((stats) => {
        if (stats.pending && !running && !retryTimer) void drainOfflineQueue();
      }).catch(() => undefined);
    }
  }
}

export function startOfflineQueue(): void {
  window.addEventListener('online', () => { retryStep = 0; void drainOfflineQueue(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void drainOfflineQueue();
  });
}
