import { supabase } from './supabase';
import { RequestError } from './requestError';

export type HighlightColor = 'yellow' | 'green' | 'blue' | 'pink';

export interface HighlightRow {
  id: string;
  book_id: string;
  cfi_range: string;
  text_excerpt: string;
  color: HighlightColor;
  note: string | null;
  created_at: string;
  updated_at: string;
  synced_at?: string;
  deleted_at: string | null;
}

export interface CreateHighlight {
  id: string;
  bookId: string;
  cfiRange: string;
  textExcerpt: string;
  color: HighlightColor;
  note: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UpdateHighlight {
  note?: string | null;
  color?: HighlightColor;
}

const HIGHLIGHT_COLUMNS = 'id,book_id,cfi_range,text_excerpt,color,note,created_at,updated_at,deleted_at,synced_at';

function highlightRequestError(action: string, error: { code: string; message: string }): Error {
  return new Error(`${action} [${error.code}]: ${error.message}`);
}

export async function getHighlights(bookId: string): Promise<HighlightRow[]> {
  if (!supabase) throw new Error('La connessione a Supabase non è configurata.');
  const { data, error } = await supabase.from('highlights')
    .select(HIGHLIGHT_COLUMNS)
    .eq('book_id', bookId).is('deleted_at', null).order('created_at', { ascending: true });
  if (error) throw new Error(`Non è stato possibile caricare le evidenziazioni [${error.code}]: ${error.message}`);
  return (data ?? []) as HighlightRow[];
}

export async function getHighlightsSince(bookId: string, sinceIso: string | null): Promise<HighlightRow[]> {
  if (!supabase) throw new Error('La connessione a Supabase non è configurata.');
  const rows: HighlightRow[] = [];
  const pageSize = 1000;
  for (let offset = 0; ; offset += pageSize) {
    let query = supabase.from('highlights').select(HIGHLIGHT_COLUMNS).eq('book_id', bookId);
    if (sinceIso) query = query.gte('synced_at', sinceIso);
    const { data, error } = await query.order('synced_at', { ascending: true })
      .order('id', { ascending: true }).range(offset, offset + pageSize - 1);
    if (error) throw highlightRequestError('Non è stato possibile sincronizzare le evidenziazioni', error);
    const page = (data ?? []) as HighlightRow[];
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
}

export async function createHighlight(input: CreateHighlight): Promise<HighlightRow> {
  if (!supabase) throw new Error('La connessione a Supabase non è configurata.');
  const { data, error, status } = await supabase.from('highlights').upsert({
    id: input.id,
    book_id: input.bookId,
    cfi_range: input.cfiRange,
    text_excerpt: input.textExcerpt,
    color: input.color,
    note: input.note,
    created_at: input.createdAt,
    updated_at: input.updatedAt,
  }, { onConflict: 'id', ignoreDuplicates: true }).select(HIGHLIGHT_COLUMNS).maybeSingle();
  if (error) throw new RequestError(`Salvataggio evidenziazione [${error.code}]: ${error.message}`, status);
  if (data) return data as HighlightRow;
  const existing = await getHighlight(input.id);
  if (Date.parse(existing.updated_at) >= Date.parse(input.updatedAt)) return existing;
  return await applyHighlightRow({
    id: input.id, book_id: input.bookId, cfi_range: input.cfiRange, text_excerpt: input.textExcerpt,
    color: input.color, note: input.note, created_at: input.createdAt, updated_at: input.updatedAt, deleted_at: null,
  });
}

async function getHighlight(id: string): Promise<HighlightRow> {
  if (!supabase) throw new Error('La connessione a Supabase non è configurata.');
  const { data, error, status } = await supabase.from('highlights').select(HIGHLIGHT_COLUMNS).eq('id', id).maybeSingle();
  if (error) throw new RequestError(`Lettura evidenziazione [${error.code}]: ${error.message}`, status);
  if (!data) throw new RequestError('Evidenziazione non trovata.', 404);
  return data as HighlightRow;
}

export async function applyHighlightRow(row: HighlightRow): Promise<HighlightRow> {
  if (!supabase) throw new Error('La connessione a Supabase non è configurata.');
  const { data, error, status } = await supabase.from('highlights').update({
    color: row.color, note: row.note, deleted_at: row.deleted_at, updated_at: row.updated_at,
  }).eq('id', row.id).lt('updated_at', row.updated_at).select(HIGHLIGHT_COLUMNS).maybeSingle();
  if (error) throw new RequestError(`Modifica evidenziazione [${error.code}]: ${error.message}`, status);
  return data ? data as HighlightRow : await getHighlight(row.id);
}

export async function updateHighlight(id: string, update: UpdateHighlight): Promise<HighlightRow> {
  if (!supabase) throw new Error('La connessione a Supabase non è configurata.');
  const values: { updated_at: string; note?: string | null; color?: HighlightColor } = { updated_at: new Date().toISOString() };
  if (Object.hasOwn(update, 'note')) values.note = update.note;
  if (update.color !== undefined) values.color = update.color;
  const { data, error } = await supabase.from('highlights').update(values).eq('id', id).select(HIGHLIGHT_COLUMNS).single();
  if (error) throw highlightRequestError('Non è stato possibile modificare l’evidenziazione', error);
  if (!data) throw new Error('Non è stato possibile modificare l’evidenziazione [nessun dato]: la risposta è vuota.');
  return data as HighlightRow;
}

export async function softDeleteHighlight(id: string): Promise<HighlightRow> {
  if (!supabase) throw new Error('La connessione a Supabase non è configurata.');
  const now = new Date().toISOString();
  const { data, error } = await supabase.from('highlights').update({ deleted_at: now, updated_at: now })
    .eq('id', id).select(HIGHLIGHT_COLUMNS).single();
  if (error) throw highlightRequestError('Non è stato possibile eliminare l’evidenziazione', error);
  if (!data) throw new Error('Non è stato possibile eliminare l’evidenziazione [nessun dato]: la risposta è vuota.');
  return data as HighlightRow;
}

export async function restoreHighlight(id: string): Promise<HighlightRow> {
  if (!supabase) throw new Error('La connessione a Supabase non è configurata.');
  const now = new Date().toISOString();
  const { data, error } = await supabase.from('highlights').update({ deleted_at: null, updated_at: now })
    .eq('id', id).select(HIGHLIGHT_COLUMNS).single();
  if (error) throw highlightRequestError('Non è stato possibile ripristinare l’evidenziazione', error);
  if (!data) throw new Error('Non è stato possibile ripristinare l’evidenziazione [nessun dato]: la risposta è vuota.');
  return data as HighlightRow;
}
