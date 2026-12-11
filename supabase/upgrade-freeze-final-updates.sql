-- Run ONCE in the provincial Supabase project's SQL Editor after the meet ends.
-- Freezes existing updatedat / last_updated_by on public.prov_events and
-- updated_at / updated_by on public.prov_qualifiers so post-meet admin edits
-- (results, event details, Manage Delegation, Edit Qualifiers) keep all final
-- timestamps and "Last updated by" values intact without modifying existing data.
begin;

do $$
begin
  if to_regclass('public.cong_events') is not null then
    raise exception 'Refusing to run in a congressional database';
  end if;
  if to_regclass('public.prov_events') is null or
     to_regclass('public.prov_qualifiers') is null or
     to_regprocedure('private.prov_is_admin()') is null then
    raise exception 'Provincial schema is incomplete; apply schema.sql first';
  end if;
end $$;

-- 1. Preserve existing prov_events.updatedat and prov_events.last_updated_by on updates.
create or replace function private.prov_guard_event_update()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_internal_rpc text := current_setting('prov.internal_result_rpc', true);
begin
  if not private.prov_is_admin() and (
    new.title is distinct from old.title or
    new.sport_name is distinct from old.sport_name or
    new.sport_category is distinct from old.sport_category or
    new.event_category is distinct from old.event_category or
    new.division is distinct from old.division or
    new.coordinatorid is distinct from old.coordinatorid or
    new.createdat is distinct from old.createdat or
    (v_internal_rpc is distinct from 'on' and (
      new.status is distinct from old.status or
      new.goldteamid is distinct from old.goldteamid or
      new.silverteamid is distinct from old.silverteamid or
      new.bronzeteamid is distinct from old.bronzeteamid or
      new.gold_winner_name is distinct from old.gold_winner_name or
      new.silver_winner_name is distinct from old.silver_winner_name or
      new.bronze_winner_name is distinct from old.bronze_winner_name
    ))
  ) then
    raise exception 'Only an administrator may edit event details, assignments, or status directly';
  end if;

  -- Meet finalized: do not overwrite final update date or last_updated_by.
  new.last_updated_by := old.last_updated_by;
  new.updatedat := old.updatedat;
  return new;
end;
$$;

drop trigger if exists prov_guard_event_update on public.prov_events;
create trigger prov_guard_event_update
  before update on public.prov_events
  for each row execute function private.prov_guard_event_update();

-- 2. Prevent new prov_events inserts from shifting the final medal tally "Last Update" date.
create or replace function private.prov_guard_event_insert()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  new.last_updated_by := null;
  new.updatedat := null;
  return new;
end;
$$;

drop trigger if exists prov_guard_event_insert on public.prov_events;
create trigger prov_guard_event_insert
  before insert on public.prov_events
  for each row execute function private.prov_guard_event_insert();

-- 3. Freeze updated_by and updated_at on prov_qualifiers writes (Manage Delegation / Edit Qualifiers).
create or replace function private.prov_guard_qualifier_write()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' then
    new.updated_by := old.updated_by;
    new.updated_at := old.updated_at;
  else
    new.updated_by := null;
    new.updated_at := coalesce(
      (select max(q.updated_at) from public.prov_qualifiers q),
      (select max(e.updatedat) from public.prov_events e where e.status = 'Completed'),
      new.updated_at
    );
  end if;
  return new;
end;
$$;

drop trigger if exists prov_guard_qualifier_write on public.prov_qualifiers;
create trigger prov_guard_qualifier_write
  before insert or update on public.prov_qualifiers
  for each row execute function private.prov_guard_qualifier_write();

commit;
