import { supabase } from './supabase';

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
  deleted_at: string | null;
}

export interface CreateHighlight {
  bookId: string;
  cfiRange: string;
  textExcerpt: string;
  color: HighlightColor;
  note: string | null;
}

export async function getHighlights(bookId: string): Promise<HighlightRow[]> {
  if (!supabase) throw new Error('La connessione a Supabase non è configurata.');
  const { data, error } = await supabase.from('highlights')
    .select('id,book_id,cfi_range,text_excerpt,color,note,created_at,updated_at,deleted_at')
    .eq('book_id', bookId).is('deleted_at', null).order('created_at', { ascending: true });
  if (error) throw new Error(`Non è stato possibile caricare le evidenziazioni [${error.code}]: ${error.message}`);
  return (data ?? []) as HighlightRow[];
}

export async function createHighlight(input: CreateHighlight): Promise<HighlightRow> {
  if (!supabase) throw new Error('La connessione a Supabase non è configurata.');
  const { data, error } = await supabase.from('highlights').insert({
    book_id: input.bookId,
    cfi_range: input.cfiRange,
    text_excerpt: input.textExcerpt,
    color: input.color,
    note: input.note,
  }).select('id,book_id,cfi_range,text_excerpt,color,note,created_at,updated_at,deleted_at').single();
  if (error) throw new Error(`Non è stato possibile salvare l’evidenziazione [${error.code}]: ${error.message}`);
  if (!data) throw new Error('Non è stato possibile salvare l’evidenziazione [nessun dato]: la risposta è vuota.');
  return data as HighlightRow;
}
