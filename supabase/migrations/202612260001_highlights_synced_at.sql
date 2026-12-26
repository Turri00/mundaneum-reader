alter table public.highlights
  add column if not exists synced_at timestamptz not null default now();

create or replace function public.set_highlights_synced_at()
returns trigger
language plpgsql
as $$
begin
  new.synced_at := clock_timestamp();
  return new;
end;
$$;

drop trigger if exists set_highlights_synced_at on public.highlights;
create trigger set_highlights_synced_at
before insert or update on public.highlights
for each row execute function public.set_highlights_synced_at();

create index if not exists highlights_book_id_synced_at_idx
  on public.highlights (book_id, synced_at);
