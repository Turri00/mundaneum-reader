import { supabase } from './supabase';
import { RequestError } from './requestError';

export interface ProgressRow {
  book_id: string;
  user_id: string;
  cfi: string;
  percentage: number;
  device_id: string;
  updated_at: string;
}

export interface ProgressUpdate {
  bookId: string;
  cfi: string;
  percentage: number | null;
  deviceId: string;
}

export interface QueuedProgress extends ProgressUpdate {
  updatedAt: string;
}

export async function applyQueuedProgress(update: QueuedProgress): Promise<ProgressRow | null> {
  if (!supabase) throw new Error('La connessione a Supabase non è configurata.');
  const values = {
    cfi: update.cfi, device_id: update.deviceId, updated_at: update.updatedAt,
    ...(update.percentage === null ? {} : { percentage: Math.max(0, Math.min(1, update.percentage)) }),
  };
  const columns = 'book_id,user_id,cfi,percentage,device_id,updated_at';
  const result = await supabase.from('progress').update(values).eq('book_id', update.bookId)
    .lt('updated_at', update.updatedAt).select(columns).maybeSingle();
  if (result.error) throw new RequestError(`Progresso [${result.error.code}]: ${result.error.message}`, result.status);
  if (result.data) return result.data as ProgressRow;
  if (update.percentage !== null) {
    const insert = await supabase.from('progress').upsert({ book_id: update.bookId, ...values },
      { onConflict: 'book_id', ignoreDuplicates: true }).select(columns).maybeSingle();
    if (insert.error) throw new RequestError(`Progresso [${insert.error.code}]: ${insert.error.message}`, insert.status);
    if (insert.data) return insert.data as ProgressRow;
  }
  const existing = await supabase.from('progress').select(columns).eq('book_id', update.bookId).maybeSingle();
  if (existing.error) throw new RequestError(`Lettura progresso [${existing.error.code}]: ${existing.error.message}`, existing.status);
  return existing.data as ProgressRow | null;
}

export async function getProgress(bookId: string): Promise<ProgressRow | null> {
  if (!supabase) throw new Error('La connessione a Supabase non è configurata.');
  const { data, error } = await supabase
    .from('progress')
    .select('book_id,user_id,cfi,percentage,device_id,updated_at')
    .eq('book_id', bookId)
    .maybeSingle();
  if (error) throw new Error('Non è stato possibile caricare il progresso.');
  return data as ProgressRow | null;
}

export async function getProgressForBooks(bookIds: string[]): Promise<ProgressRow[]> {
  if (!supabase) throw new Error('La connessione a Supabase non è configurata.');
  if (bookIds.length === 0) return [];
  const { data, error } = await supabase
    .from('progress')
    .select('book_id,user_id,cfi,percentage,device_id,updated_at')
    .in('book_id', bookIds);
  if (error) throw new Error('Non è stato possibile caricare le percentuali di lettura.');
  return (data ?? []) as ProgressRow[];
}

export async function saveProgress(update: ProgressUpdate): Promise<string | null> {
  if (!supabase) throw new Error('La connessione a Supabase non è configurata.');
  const updatedAt = new Date().toISOString();
  if (update.percentage === null) {
    const { data, error } = await supabase.from('progress')
      .update({ cfi: update.cfi, device_id: update.deviceId, updated_at: updatedAt })
      .eq('book_id', update.bookId)
      .select('updated_at')
      .maybeSingle();
    if (error) throw new Error('Non è stato possibile aggiornare la posizione sul cloud.');
    return data ? (data as { updated_at: string }).updated_at : null;
  }
  const { data, error } = await supabase.from('progress').upsert({
      book_id: update.bookId,
      cfi: update.cfi,
      percentage: Math.max(0, Math.min(1, update.percentage)),
      device_id: update.deviceId,
      updated_at: updatedAt,
    }, { onConflict: 'book_id' })
    .select('updated_at')
    .single();
  if (error || !data) throw new Error('Non è stato possibile salvare il progresso sul cloud.');
  return (data as { updated_at: string }).updated_at;
}
