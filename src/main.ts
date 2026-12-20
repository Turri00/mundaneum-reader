import type { Session } from '@supabase/supabase-js';
import { LIBRARY_CATEGORIES } from './config';
import { getBooks, upsertDriveBooks } from './data/books';
import type { BookRow } from './data/books';
import { listDriveEpubs, listDriveFolders } from './data/driveProxy';
import { getProgressForBooks } from './data/progress';
import { cacheLibrary, cacheRemoteProgress, getCachedLibrary, getCachedProgress, OFFLINE_QUEUE_EVENT, setOfflineQueueUser, startOfflineQueue } from './data/offlineQueue';
import { supabase, supabaseConfigured } from './data/supabase';
import { openBookReader } from './reader';
import './style.css';

function getAppRoot(): HTMLDivElement {
  const element = document.querySelector<HTMLDivElement>('#app');
  if (!element) throw new Error('App root element was not found.');
  return element;
}

const app = getAppRoot();

for (const eventName of ['gesturestart', 'gesturechange', 'gestureend']) {
  document.addEventListener(eventName, (event) => event.preventDefault(), { passive: false });
}
document.addEventListener('touchstart', (event) => {
  if (event.touches.length > 1) event.preventDefault();
}, { passive: false });
document.addEventListener('touchmove', (event) => {
  if (event.touches.length > 1) event.preventDefault();
}, { passive: false });

function showConfigurationError(): void {
  app.innerHTML = `
    <main class="shell">
      <section class="card" aria-labelledby="config-title">
        <p class="eyebrow">Mundaneum Reader</p>
        <h1 id="config-title">Configurazione necessaria</h1>
        <p class="muted">Mancano le impostazioni di Supabase. Aggiungi URL e publishable key nel file locale <code>.env.local</code> oppure nelle variabili del repository GitHub per il sito pubblicato.</p>
      </section>
    </main>`;
}

function showLogin(message = ''): void {
  app.innerHTML = `
    <main class="shell">
      <section class="card login-card" aria-labelledby="login-title">
        <p class="eyebrow">La tua biblioteca personale</p>
        <h1 id="login-title">Mundaneum</h1>
        <p class="muted">Accedi con l’email e la password del tuo account.</p>
        <form id="login-form">
          <label for="email">Indirizzo email</label>
          <input id="email" name="email" type="email" autocomplete="email" required placeholder="nome@esempio.it" />
          <label for="password">Password</label>
          <input id="password" name="password" type="password" autocomplete="current-password" required />
          <button id="login-submit" type="submit">Accedi</button>
        </form>
        <div class="login-options">
          <p class="muted">In alternativa, puoi ricevere un link via email.</p>
          <button class="text-button" id="magic-link" type="button">Invia un link di accesso</button>
        </div>
        <p class="status" role="status" aria-live="polite">${message}</p>
        <button id="login-retry" class="secondary" type="button" hidden>Riprova</button>
      </section>
    </main>`;

  const form = app.querySelector<HTMLFormElement>('#login-form');
  const emailInput = app.querySelector<HTMLInputElement>('#email');
  const passwordInput = app.querySelector<HTMLInputElement>('#password');
  const status = app.querySelector<HTMLParagraphElement>('.status');
  const submitButton = app.querySelector<HTMLButtonElement>('#login-submit');
  const magicLinkButton = app.querySelector<HTMLButtonElement>('#magic-link');
  const retryButton = app.querySelector<HTMLButtonElement>('#login-retry');

  const resetLogin = (): void => {
    if (submitButton) submitButton.disabled = false;
    if (magicLinkButton) magicLinkButton.disabled = false;
  };

  retryButton?.addEventListener('click', () => form?.requestSubmit());

  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!supabase || !emailInput || !passwordInput || !status || !submitButton || !magicLinkButton) return;

    submitButton.disabled = true;
    magicLinkButton.disabled = true;
    if (retryButton) retryButton.hidden = true;
    status.textContent = 'Accesso in corso…';
    let phase = 'invio richiesta';
    let timeoutId = 0;
    console.info('[Mundaneum auth] richiesta inviata (signInWithPassword)');
    try {
      const result = await Promise.race([
        supabase.auth.signInWithPassword({
          email: emailInput.value.trim(),
          password: passwordInput.value,
        }),
        new Promise<never>((_, reject) => {
          timeoutId = window.setTimeout(() => reject(new Error('Timeout dopo 15 secondi')), 15_000);
        }),
      ]);
      window.clearTimeout(timeoutId);
      phase = 'salvataggio sessione';
      const responseStatus = result.error?.status ?? (result.data.session ? 200 : 'nessuno');
      console.info(`[Mundaneum auth] risposta ricevuta status=${responseStatus}${result.error ? ` errore=${result.error.message}` : ''}`);
      if (result.error) throw new Error(`HTTP ${result.error.status ?? 'n/d'}: ${result.error.message}`);
      if (!result.data.session) throw new Error('Risposta senza sessione autenticata');
      console.info('[Mundaneum auth] sessione salvata');
      // onAuthStateChange renders the library after leaving the Supabase callback.
    } catch (error) {
      window.clearTimeout(timeoutId);
      const reason = error instanceof Error ? error.message : String(error);
      const timedOut = reason.includes('Timeout dopo 15 secondi');
      console.error(`[Mundaneum auth] fermo durante ${phase}: ${reason}`);
      resetLogin();
      status.textContent = timedOut
        ? `Timeout dopo 15 secondi durante ${phase}. Dettaglio: ${reason}. Controlla la connessione e riprova.`
        : `Accesso non riuscito durante ${phase}. Dettaglio tecnico: ${reason}`;
      if (retryButton) retryButton.hidden = false;
    }
  });

  magicLinkButton?.addEventListener('click', async () => {
    if (!supabase || !emailInput || !status || !submitButton || !magicLinkButton) return;
    if (!emailInput.checkValidity()) {
      emailInput.reportValidity();
      return;
    }

    submitButton.disabled = true;
    magicLinkButton.disabled = true;
    status.textContent = 'Invio del link in corso…';
    const { error } = await supabase.auth.signInWithOtp({
      email: emailInput.value.trim(),
      options: {
        emailRedirectTo: window.location.href,
        shouldCreateUser: false,
      },
    });
    submitButton.disabled = false;
    magicLinkButton.disabled = false;
    status.textContent = error
      ? 'Non è stato possibile inviare il link. Controlla l’indirizzo e riprova.'
      : 'Controlla la tua email e apri il link per accedere.';
  });
}

function showLibrary(session: Session): void {
  setOfflineQueueUser(session.user.id);
  const email = session.user.email ?? 'Utente';
  const activeCategory = LIBRARY_CATEGORIES[0];
  app.innerHTML = `
    <main class="shell">
      <header class="topbar">
        <div><p class="eyebrow">La tua biblioteca</p><h1>Mundaneum</h1></div>
        <button class="secondary" id="sign-out" type="button">Esci</button>
      </header>
      <p class="muted greeting">Ciao ${escapeHtml(email)}.</p>
      <section class="card library-card" aria-labelledby="library-title">
        <div class="library-heading">
          <div><p class="eyebrow">Libreria EPUB</p><h2 id="library-title">Categorie</h2></div>
          <button id="refresh-library" type="button">Aggiorna libreria</button>
        </div>
        <nav class="category-list" aria-label="Categorie">
          ${LIBRARY_CATEGORIES.map((category) => `<span class="category-chip" aria-current="true">${escapeHtml(category)}</span>`).join('')}
        </nav>
        <p id="library-status" class="status" role="status" aria-live="polite">Caricamento dei libri salvati…</p>
        <ul id="book-list" class="book-list" aria-label="Libri EPUB"></ul>
      </section>
      <footer class="build-version">Build ${escapeHtml(__BUILD_VERSION__)}</footer>
    </main>`;

  const refreshButton = app.querySelector<HTMLButtonElement>('#refresh-library');
  const status = app.querySelector<HTMLParagraphElement>('#library-status');
  const bookList = app.querySelector<HTMLUListElement>('#book-list');
  const booksById = new Map<string, BookRow>();

  if (status && bookList) {
    void loadSavedBooks(activeCategory, status, bookList, session.user.id, undefined, booksById);
  }
  bookList?.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const bookButton = target.closest<HTMLButtonElement>('[data-book-id]');
    const bookId = bookButton?.dataset.bookId;
    if (!bookId) return;
    const selectedBook = booksById.get(bookId);
    if (selectedBook) void openBookReader(app, selectedBook, () => showLibrary(session));
  });
  refreshButton?.addEventListener('click', async () => {
    if (!status || !bookList || !refreshButton) return;
    refreshButton.disabled = true;
    status.textContent = 'Aggiornamento della libreria in corso…';
    try {
      const folders = await listDriveFolders();
      const targetFolder = folders.find((folder) => normalizeCategory(folder.name) === normalizeCategory(activeCategory));
      if (!targetFolder) throw new Error(`La categoria “${activeCategory}” non è stata trovata in Google Drive.`);

      const driveBooks = await listDriveEpubs(targetFolder.id);
      await upsertDriveBooks(activeCategory, driveBooks);
      await loadSavedBooks(activeCategory, status, bookList, session.user.id, `${driveBooks.length} EPUB sincronizzati.`, booksById);
    } catch (error) {
      status.textContent = getErrorMessage(error, 'Non è stato possibile aggiornare la libreria.');
    } finally {
      refreshButton.disabled = false;
    }
  });

  app.querySelector<HTMLButtonElement>('#sign-out')?.addEventListener('click', async () => {
    const { error } = await supabase?.auth.signOut() ?? { error: new Error('Supabase non configurato') };
    if (error) showLibraryError(error.message);
  });
}

async function loadSavedBooks(
  category: string,
  status: HTMLParagraphElement,
  bookList: HTMLUListElement,
  userId: string,
  successMessage?: string,
  booksById?: Map<string, BookRow>,
): Promise<void> {
  try {
    let books: BookRow[] | null = null;
    if (navigator.onLine) {
      try {
        books = await getBooks(category);
        await cacheLibrary(userId, category, books).catch(() => undefined);
      } catch { /* Use the last local library when the cloud is unavailable. */ }
    }
    books ??= await getCachedLibrary(userId, category);
    if (!books) throw new Error('Libreria non disponibile offline. Collegati per caricare i libri.');
    booksById?.clear();
    for (const book of books) booksById?.set(book.id, book);
    let progressByBook = new Map<string, number>();
    let progressLoadFailed = false;
    try {
      if (!navigator.onLine) throw new Error('Offline');
      const progressRows = await getProgressForBooks(books.map((book) => book.id));
      progressByBook = new Map(progressRows.map((row) => [row.book_id, row.percentage]));
      await Promise.all(progressRows.map((row) => cacheRemoteProgress(row).catch(() => undefined)));
    } catch {
      progressLoadFailed = !navigator.onLine;
    }
    await Promise.all(books.map(async (book) => {
      const progress = await getCachedProgress(book.id).catch(() => null);
      if (progress) progressByBook.set(book.id, progress.percentage);
    }));
    bookList.innerHTML = books.length > 0
      ? books.map((book) => `
          <li>
            <button class="book-row" type="button" data-book-id="${escapeHtml(book.id)}" aria-label="Apri ${escapeHtml(book.title || book.filename)}">
            <div class="book-cover" aria-hidden="true">EPUB</div>
            <div class="book-details">
              <h3>${escapeHtml(book.title?.trim() || book.filename.replace(/\.epub$/iu, ''))}</h3>
              ${book.author ? `<p>${escapeHtml(book.author)}</p>` : ''}
              <span class="book-progress-label">${formatProgress(progressByBook.get(book.id) ?? 0)}</span>
              <span class="book-progress-track" aria-hidden="true"><span style="width:${progressToPercent(progressByBook.get(book.id) ?? 0)}%"></span></span>
            </div>
            <span class="book-size">${formatFileSize(book.size_bytes)}</span>
            </button>
          </li>`).join('')
      : '<li class="empty-books">Nessun EPUB in questa categoria. Tocca “Aggiorna libreria” per cercare i libri.</li>';
    status.textContent = !navigator.onLine || progressLoadFailed
      ? 'Libreria locale disponibile offline.'
      : successMessage ?? `${books.length} ${books.length === 1 ? 'libro' : 'libri'} salvati.`;
  } catch (error) {
    status.textContent = getErrorMessage(error, 'Non è stato possibile caricare i libri salvati.');
  }
}

function normalizeCategory(value: string): string {
  return value.normalize('NFD').replace(/\p{Diacritic}/gu, '').replace(/[^a-z0-9]/giu, '').toLocaleLowerCase('it');
}

function formatFileSize(size: number | null): string {
  if (size === null || !Number.isFinite(size)) return '';
  if (size < 1_000_000) return `${Math.max(1, Math.round(size / 1000))} kB`;
  return `${(size / 1_000_000).toLocaleString('it-IT', { maximumFractionDigits: 1 })} MB`;
}

function progressToPercent(percentage: number): number {
  return Math.max(0, Math.min(100, Math.round(percentage * 100)));
}

function formatProgress(percentage: number): string {
  return `${progressToPercent(percentage)}% letto`;
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function showLibraryError(message: string): void {
  const header = app.querySelector('header');
  if (!header) return;
  const alert = document.createElement('p');
  alert.className = 'status error';
  alert.setAttribute('role', 'alert');
  alert.textContent = `Errore durante l’uscita: ${message}`;
  header.after(alert);
}

function escapeHtml(value: string): string {
  const element = document.createElement('span');
  element.textContent = value;
  return element.innerHTML;
}

async function start(): Promise<void> {
  if (!supabaseConfigured || !supabase) {
    showConfigurationError();
    return;
  }

  const { data, error } = await supabase.auth.getSession();
  if (error) {
    showLogin('Non è stato possibile verificare la sessione. Riprova.');
  } else if (data.session) {
    console.info('[Mundaneum auth] avvio della libreria dalla sessione esistente');
    showLibrary(data.session);
  } else {
    showLogin();
  }

  supabase.auth.onAuthStateChange((event, session) => {
    if (event === 'SIGNED_IN' && session) {
      window.setTimeout(() => {
        console.info('[Mundaneum auth] avvio della libreria dopo SIGNED_IN');
        showLibrary(session);
      }, 0);
    } else if (event === 'SIGNED_OUT' || !session) {
      setOfflineQueueUser(null);
      showLogin();
    }
  });
}

let queueToastTimer = 0;
window.addEventListener(OFFLINE_QUEUE_EVENT, (event) => {
  const detail = (event as CustomEvent<{ kind: string; message?: string }>).detail;
  if (detail.kind !== 'drained' && detail.kind !== 'error') return;
  let toast = document.querySelector<HTMLDivElement>('.offline-queue-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.className = 'offline-queue-toast';
    toast.setAttribute('role', 'status');
    document.body.append(toast);
  }
  toast.textContent = detail.kind === 'drained' ? 'Modifiche sincronizzate' :
    `Errore: ${detail.message ?? 'Sincronizzazione non riuscita'}`.slice(0, 120);
  toast.hidden = false;
  window.clearTimeout(queueToastTimer);
  queueToastTimer = window.setTimeout(() => { if (toast) toast.hidden = true; }, 3_000);
});
startOfflineQueue();
void start();

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', async () => {
    const registration = await navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`, {
      scope: import.meta.env.BASE_URL,
      updateViaCache: 'none',
    });

    const updateBanner = (): void => {
      const banner = document.createElement('div');
      banner.className = 'update-banner';
      if (app.querySelector('.update-banner')) return;
      banner.innerHTML = '<span>Aggiornamento disponibile</span><button type="button">Ricarica</button>';
      banner.querySelector('button')?.addEventListener('click', () => {
        registration.waiting?.postMessage({ type: 'SKIP_WAITING' });
      });
      app.prepend(banner);
    };

    if (registration.waiting) updateBanner();
    registration.addEventListener('updatefound', () => {
      const worker = registration.installing;
      worker?.addEventListener('statechange', () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) updateBanner();
      });
    });
    if (registration.installing) {
      registration.installing.addEventListener('statechange', () => {
        if (registration.waiting) updateBanner();
      });
    }
    navigator.serviceWorker.addEventListener('controllerchange', () => window.location.reload(), { once: true });
    const checkForUpdate = (): void => {
      void registration.update().then(() => {
        if (registration.waiting) updateBanner();
      }).catch((error: unknown) => console.warn('[Mundaneum PWA] controllo aggiornamenti non riuscito', error));
    };
    checkForUpdate();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') checkForUpdate();
    });
  });
}
