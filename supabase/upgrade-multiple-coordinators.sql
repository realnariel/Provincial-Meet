-- Run ONCE in the provincial Supabase project's SQL Editor.
-- Allows assigning multiple coordinators to the same event via
-- public.prov_event_coordinators while keeping prov_events.coordinatorid synced
-- with the primary coordinator for backwards compatibility.
begin;

do $$
begin
  if to_regclass('public.prov_events') is null or
     to_regclass('public.prov_coordinators') is null then
    raise exception 'Provincial schema is incomplete; apply schema.sql first';
  end if;
  if to_regclass('public.cong_events') is not null then
    raise exception 'Refusing to run in a congressional database';
  end if;
end $$;

create table if not exists public.prov_event_coordinators (
  event_id integer not null references public.prov_events(id) on delete cascade,
  coordinator_id integer not null references public.prov_coordinators(id) on delete cascade,
  assigned_at timestamptz not null default now(),
  primary key (event_id, coordinator_id)
);

create index if not exists prov_event_coordinators_coord_idx
  on public.prov_event_coordinators(coordinator_id);

-- Backfill existing single-coordinator assignments.
insert into public.prov_event_coordinators (event_id, coordinator_id)
select id, coordinatorid
from public.prov_events
where coordinatorid is not null
on conflict (event_id, coordinator_id) do nothing;

alter table public.prov_event_coordinators enable row level security;
revoke all on public.prov_event_coordinators from anon, authenticated;
grant select, insert, update, delete on public.prov_event_coordinators to authenticated;

drop policy if exists prov_event_coordinators_read on public.prov_event_coordinators;
create policy prov_event_coordinators_read on public.prov_event_coordinators
  for select to authenticated
  using (
    (select private.prov_is_admin()) or
    exists (
      select 1 from public.prov_coordinators c
      where c.id = coordinator_id and c.auth_user_id = (select auth.uid())
    )
  );

drop policy if exists prov_event_coordinators_admin_write on public.prov_event_coordinators;
create policy prov_event_coordinators_admin_write on public.prov_event_coordinators
  for all to authenticated
  using ((select private.prov_is_admin()))
  with check ((select private.prov_is_admin()));

-- Grant event management access to any coordinator listed in prov_event_coordinators
-- (or legacy prov_events.coordinatorid).
create or replace function private.prov_can_manage_event(p_event_id integer)
returns boolean language sql stable security definer set search_path = '' as $$
  select private.prov_is_admin() or exists (
    select 1 from public.prov_events e
    join public.prov_coordinators c on c.id = e.coordinatorid
    where e.id = p_event_id and c.auth_user_id = (select auth.uid())
  ) or exists (
    select 1 from public.prov_event_coordinators ec
    join public.prov_coordinators c on c.id = ec.coordinator_id
    where ec.event_id = p_event_id and c.auth_user_id = (select auth.uid())
  );
$$;

-- Replace the full list of coordinators for each event in the batch atomically.
-- Expects JSON array: [{"event_id": 1, "coordinator_ids": [2, 5]}, ...]
create or replace function public.prov_set_event_coordinators(p_assignments jsonb)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  v_count integer;
  v_distinct integer;
  v_item jsonb;
  v_event_id integer;
  v_coord_ids integer[];
  v_primary_id integer;
begin
  if not private.prov_is_admin() then
    raise exception 'Only an administrator may assign coordinators';
  end if;
  if jsonb_typeof(p_assignments) is distinct from 'array' then
    raise exception 'Assignments must be an array';
  end if;

  select count(*), count(distinct (x->>'event_id')::integer)
  into v_count, v_distinct
  from jsonb_array_elements(p_assignments) as item(x);

  if v_count <> v_distinct or exists (
    select 1 from jsonb_array_elements(p_assignments) as item(x)
    where (x->>'event_id') is null
       or (x->>'event_id') !~ '^[0-9]+$'
       or jsonb_typeof(coalesce(x->'coordinator_ids', '[]'::jsonb)) <> 'array'
       or not exists (select 1 from public.prov_events e where e.id = (x->>'event_id')::integer)
  ) then
    raise exception 'Duplicate or missing event in assignment batch';
  end if;

  if exists (
    select 1
    from jsonb_array_elements(p_assignments) as item(x),
         jsonb_array_elements_text(coalesce(x->'coordinator_ids', '[]'::jsonb)) as cid(val)
    where cid.val !~ '^[0-9]+$'
       or not exists (select 1 from public.prov_coordinators c where c.id = cid.val::integer)
  ) then
    raise exception 'Invalid coordinator ID in assignment batch';
  end if;

  for v_item in select x from jsonb_array_elements(p_assignments) as item(x) loop
    v_event_id := (v_item->>'event_id')::integer;
    select coalesce(array_agg(distinct cid.val::integer order by cid.val::integer), '{}'::integer[])
    into v_coord_ids
    from jsonb_array_elements_text(coalesce(v_item->'coordinator_ids', '[]'::jsonb)) as cid(val);

    delete from public.prov_event_coordinators
    where event_id = v_event_id
      and not (coordinator_id = any(v_coord_ids));

    insert into public.prov_event_coordinators (event_id, coordinator_id)
    select v_event_id, unnest(v_coord_ids)
    on conflict (event_id, coordinator_id) do nothing;

    select (cid.val)::integer into v_primary_id
    from jsonb_array_elements_text(coalesce(v_item->'coordinator_ids', '[]'::jsonb)) as cid(val)
    limit 1;

    update public.prov_events
    set coordinatorid = v_primary_id
    where id = v_event_id
      and coordinatorid is distinct from v_primary_id;
  end loop;

  return v_count;
end;
$$;

-- Add one coordinator to multiple events without removing existing co-coordinators.
create or replace function public.prov_assign_coordinator_to_events(
  p_coordinator_id integer,
  p_event_ids integer[]
)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  v_clean_ids integer[];
  v_added integer;
begin
  if not private.prov_is_admin() then
    raise exception 'Only an administrator may assign coordinators';
  end if;
  if p_coordinator_id is null or not exists (
    select 1 from public.prov_coordinators where id = p_coordinator_id
  ) then
    raise exception 'Invalid coordinator ID';
  end if;

  select coalesce(array_agg(distinct eid), '{}'::integer[])
  into v_clean_ids
  from unnest(coalesce(p_event_ids, '{}'::integer[])) as eid
  where eid is not null;

  if exists (
    select 1 from unnest(v_clean_ids) as eid
    where not exists (select 1 from public.prov_events e where e.id = eid)
  ) then
    raise exception 'One or more target events do not exist';
  end if;

  if coalesce(array_length(v_clean_ids, 1), 0) = 0 then
    return 0;
  end if;

  insert into public.prov_event_coordinators (event_id, coordinator_id)
  select eid, p_coordinator_id
  from unnest(v_clean_ids) as eid
  on conflict (event_id, coordinator_id) do nothing;

  update public.prov_events
  set coordinatorid = p_coordinator_id
  where id = any(v_clean_ids)
    and coordinatorid is null;

  return array_length(v_clean_ids, 1);
end;
$$;

-- Keep legacy single-coordinator batch RPC synced with prov_event_coordinators.
create or replace function public.prov_set_event_assignments(p_assignments jsonb)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  v_count integer;
  v_distinct integer;
  v_changed integer;
begin
  if not private.prov_is_admin() then
    raise exception 'Only an administrator may assign coordinators';
  end if;
  if jsonb_typeof(p_assignments) is distinct from 'array' then
    raise exception 'Assignments must be an array';
  end if;
  select count(*), count(distinct x.event_id) into v_count, v_distinct
  from jsonb_to_recordset(p_assignments) as x(event_id integer, coordinator_id integer);
  if v_count <> v_distinct or exists (
    select 1 from jsonb_to_recordset(p_assignments) as x(event_id integer, coordinator_id integer)
    where x.event_id is null or not exists (select 1 from public.prov_events e where e.id = x.event_id)
      or (x.coordinator_id is not null and not exists (
        select 1 from public.prov_coordinators c where c.id = x.coordinator_id))
  ) then
    raise exception 'Duplicate, missing event, or invalid coordinator in assignment batch';
  end if;

  delete from public.prov_event_coordinators ec
  using jsonb_to_recordset(p_assignments) as x(event_id integer, coordinator_id integer)
  where ec.event_id = x.event_id
    and (x.coordinator_id is null or ec.coordinator_id <> x.coordinator_id);

  insert into public.prov_event_coordinators (event_id, coordinator_id)
  select x.event_id, x.coordinator_id
  from jsonb_to_recordset(p_assignments) as x(event_id integer, coordinator_id integer)
  where x.coordinator_id is not null
  on conflict (event_id, coordinator_id) do nothing;

  update public.prov_events e set coordinatorid = x.coordinator_id
  from jsonb_to_recordset(p_assignments) as x(event_id integer, coordinator_id integer)
  where e.id = x.event_id;
  get diagnostics v_changed = row_count;
  if v_changed <> v_count then
    raise exception 'Only % of % assignments were saved', v_changed, v_count;
  end if;
  return v_changed;
end;
$$;

-- Update coordinator deletion helper to preserve remaining co-coordinators on shared events.
create or replace function public.prov_admin_delete_coordinator(
  p_id integer
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_caller_id integer;
  v_auth_user_id uuid;
begin
  if not private.prov_is_admin() then
    raise exception 'Only an administrator may delete coordinators';
  end if;

  select id into v_caller_id from public.prov_coordinators where auth_user_id = (select auth.uid());
  if v_caller_id = p_id then
    raise exception 'You cannot delete your own account';
  end if;

  select auth_user_id into v_auth_user_id from public.prov_coordinators where id = p_id;

  delete from public.prov_event_coordinators where coordinator_id = p_id;

  update public.prov_events e
  set coordinatorid = (
    select ec.coordinator_id
    from public.prov_event_coordinators ec
    where ec.event_id = e.id
    order by ec.assigned_at asc, ec.coordinator_id asc
    limit 1
  )
  where e.coordinatorid = p_id;

  delete from public.prov_coordinators where id = p_id;

  if v_auth_user_id is not null then
    delete from public.prov_coordinator_requests where auth_user_id = v_auth_user_id;
  end if;

  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.prov_set_event_coordinators(jsonb) from public;
revoke all on function public.prov_assign_coordinator_to_events(integer, integer[]) from public;
revoke all on function public.prov_set_event_assignments(jsonb) from public;
revoke all on function public.prov_admin_delete_coordinator(integer) from public;
grant execute on function public.prov_set_event_coordinators(jsonb) to authenticated;
grant execute on function public.prov_assign_coordinator_to_events(integer, integer[]) to authenticated;
grant execute on function public.prov_set_event_assignments(jsonb) to authenticated;
grant execute on function public.prov_admin_delete_coordinator(integer) to authenticated;

commit;
