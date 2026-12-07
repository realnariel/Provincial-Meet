-- Run ONCE in the provincial Supabase project's SQL Editor.
-- Adds an optional contact_number column to public.prov_qualifiers.
begin;

do $$
begin
  if to_regclass('public.prov_qualifiers') is null then
    raise exception 'Provincial schema is incomplete; apply schema.sql first';
  end if;
  if to_regclass('public.cong_events') is not null then
    raise exception 'Refusing to run in a congressional database';
  end if;
end $$;

alter table public.prov_qualifiers
  add column if not exists contact_number text;

commit;
