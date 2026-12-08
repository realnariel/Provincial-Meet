-- Run ONCE in the provincial Supabase project's SQL Editor.
-- Hardens RLS policies, approval/update RPCs, and audit triggers WITHOUT
-- deleting, altering, or overwriting any existing events, results, awards,
-- qualifiers, teams, or coordinator records.
begin;

do $$
begin
  if to_regclass('public.cong_events') is not null then
    raise exception 'Refusing to run in a congressional database';
  end if;
  if to_regclass('public.prov_events') is null or
     to_regclass('public.prov_coordinators') is null or
     to_regclass('public.prov_qualifiers') is null or
     to_regprocedure('private.prov_is_admin()') is null then
    raise exception 'Provincial schema is incomplete; apply schema.sql first';
  end if;
end $$;

-- 1. Restrict prov_qualifiers read access to approved coordinators/admins only.
-- Unapproved Google sign-ins or arbitrary authenticated users cannot read PII.
drop policy if exists prov_qualifiers_staff_report_read on public.prov_qualifiers;
create policy prov_qualifiers_staff_report_read
  on public.prov_qualifiers
  for select
  to authenticated
  using (
    exists (
      select 1 from public.prov_coordinators c
      where c.auth_user_id = (select auth.uid())
    )
  );

-- 2. Enforce authentic updated_by and updated_at on prov_qualifiers writes.
create or replace function private.prov_guard_qualifier_write()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if (select auth.uid()) is not null then
    new.updated_by := (select auth.uid());
  end if;
  new.updated_at := now() at time zone 'utc';
  return new;
end;
$$;

drop trigger if exists prov_guard_qualifier_write on public.prov_qualifiers;
create trigger prov_guard_qualifier_write
  before insert or update on public.prov_qualifiers
  for each row execute function private.prov_guard_qualifier_write();

-- 3. Prevent non-admin coordinators from mutating prov_events.status directly
-- outside prov_publish_awards / prov_clear_result / prov_publish_result.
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
  new.last_updated_by := (
    select c.fullname from public.prov_coordinators c
    where c.auth_user_id = (select auth.uid())
  );
  new.updatedat := now() at time zone 'utc';
  return new;
end;
$$;

drop trigger if exists prov_guard_event_update on public.prov_events;
create trigger prov_guard_event_update
  before update on public.prov_events
  for each row execute function private.prov_guard_event_update();

-- Update prov_publish_awards (when prov_event_awards exists) and prov_clear_result
-- to set the transaction-local internal RPC flag before updating prov_events.
do $$
begin
  if to_regclass('public.prov_event_awards') is not null then
    execute $fn$
      create or replace function public.prov_publish_awards(p_event_id integer, p_awards jsonb)
      returns void language plpgsql security definer set search_path = '' as $body$
      declare
        v_title text;
        v_award record;
        v_name text;
        v_gender text;
      begin
        if not private.prov_can_manage_event(p_event_id) then
          raise exception 'Not permitted to publish this event';
        end if;
        if jsonb_typeof(p_awards) is distinct from 'array' or jsonb_array_length(p_awards) > 100 then
          raise exception 'Awards must be an array of at most 100 entries';
        end if;
        if exists (
          select 1 from jsonb_array_elements(p_awards) as item(x)
          where jsonb_typeof(x) is distinct from 'object'
             or (x->>'medal') is null
             or x->>'medal' not in ('Gold', 'Silver', 'Bronze')
             or (x->>'team_id') is null
             or (x->>'team_id') !~ '^[0-9]+$'
        ) then
          raise exception 'Each award needs a valid medal and team';
        end if;

        select title into v_title from public.prov_events where id = p_event_id for update;
        if not found then raise exception 'Event not found'; end if;
        if exists (
          select 1 from jsonb_array_elements(p_awards) as item(x)
          left join public.prov_teams t on t.id = (x->>'team_id')::integer
          where t.id is null
        ) then
          raise exception 'Unknown award team';
        end if;
        if exists (
          select 1 from jsonb_array_elements(p_awards) as item(x)
          group by x->>'medal', x->>'team_id', lower(btrim(coalesce(x->>'winner_names', '')))
          having count(*) > 1
        ) then
          raise exception 'Duplicate team and athlete names for one medal';
        end if;

        delete from public.prov_event_awards where event_id = p_event_id;
        insert into public.prov_event_awards(event_id, medal, team_id, winner_names, sort_order)
        select p_event_id, x->>'medal', (x->>'team_id')::integer,
          nullif(btrim(x->>'winner_names'), ''),
          (row_number() over (partition by x->>'medal' order by ordinality) - 1)::integer
        from jsonb_array_elements(p_awards) with ordinality as item(x, ordinality);

        perform set_config('prov.internal_result_rpc', 'on', true);
        update public.prov_events set
          goldteamid = (select team_id from public.prov_event_awards where event_id = p_event_id and medal = 'Gold' order by sort_order limit 1),
          silverteamid = (select team_id from public.prov_event_awards where event_id = p_event_id and medal = 'Silver' order by sort_order limit 1),
          bronzeteamid = (select team_id from public.prov_event_awards where event_id = p_event_id and medal = 'Bronze' order by sort_order limit 1),
          gold_winner_name = (select winner_names from public.prov_event_awards where event_id = p_event_id and medal = 'Gold' order by sort_order limit 1),
          silver_winner_name = (select winner_names from public.prov_event_awards where event_id = p_event_id and medal = 'Silver' order by sort_order limit 1),
          bronze_winner_name = (select winner_names from public.prov_event_awards where event_id = p_event_id and medal = 'Bronze' order by sort_order limit 1),
          status = 'Completed'
        where id = p_event_id;
        perform set_config('prov.internal_result_rpc', '', true);

        v_gender := case when v_title ilike '%boys%' then 'M'
                         when v_title ilike '%girls%' then 'W' else null end;
        for v_award in
          select a.winner_names, t.name as team_name from public.prov_event_awards a
          join public.prov_teams t on t.id = a.team_id
          where a.event_id = p_event_id and a.medal = 'Gold'
        loop
          for v_name in
            select initcap(btrim(value)) from regexp_split_to_table(
              coalesce(v_award.winner_names, ''), E'[\r\n]+'
            ) as names(value) where btrim(value) <> ''
          loop
            update public.prov_qualifiers set participant_name = v_name,
              team = v_award.team_name, role = 'Athlete', gender = v_gender,
              updated_by = auth.uid(), updated_at = now() at time zone 'utc'
            where event_id = p_event_id and lower(participant_name) = lower(v_name);
            if not found then
              insert into public.prov_qualifiers(event_id, participant_name, team, role, gender, updated_by)
              values (p_event_id, v_name, v_award.team_name, 'Athlete', v_gender, auth.uid());
            end if;
          end loop;
        end loop;
      end;
      $body$;
    $fn$;

    execute $fn$
      create or replace function public.prov_clear_result(p_event_id integer)
      returns void language plpgsql security definer set search_path = '' as $body$
      begin
        if not private.prov_can_manage_event(p_event_id) then
          raise exception 'Not permitted to clear this event';
        end if;
        delete from public.prov_event_awards where event_id = p_event_id;
        perform set_config('prov.internal_result_rpc', 'on', true);
        update public.prov_events set status = 'Pending', goldteamid = null,
          silverteamid = null, bronzeteamid = null, gold_winner_name = null,
          silver_winner_name = null, bronze_winner_name = null where id = p_event_id;
        perform set_config('prov.internal_result_rpc', '', true);
        delete from public.prov_qualifiers where event_id = p_event_id;
      end;
      $body$;
    $fn$;

    revoke all on function public.prov_publish_awards(integer, jsonb) from public, anon;
    grant execute on function public.prov_publish_awards(integer, jsonb) to authenticated;
    revoke all on function public.prov_clear_result(integer) from public, anon;
    grant execute on function public.prov_clear_result(integer) to authenticated;
  end if;
end $$;

-- 4. Harden prov_coordinator_requests RLS and approval/rejection RPCs (if table exists).
do $$
begin
  if to_regclass('public.prov_coordinator_requests') is not null then
    -- Prevent spoofing another user's email or self-approving/altering request rows.
    drop policy if exists prov_coord_requests_insert_own on public.prov_coordinator_requests;
    create policy prov_coord_requests_insert_own on public.prov_coordinator_requests
      for insert to authenticated
      with check (
        auth_user_id = (select auth.uid())
        and status = 'pending'
        and reviewed_at is null
        and reviewed_by is null
        and lower(btrim(email)) = lower(btrim(coalesce((select auth.jwt()) ->> 'email', '')))
        and lower(btrim(email)) <> ''
        and lower(btrim(email)) not like '%@accounts.provmeet.example.com'
      );

    drop policy if exists prov_coord_requests_update_own on public.prov_coordinator_requests;

    execute $fn$
      create or replace function public.prov_approve_coordinator_request(
        p_request_id integer,
        p_is_admin boolean default false
      )
      returns jsonb language plpgsql security definer set search_path = '' as $body$
      declare
        v_req record;
        v_auth_email text;
        v_email_verified boolean;
        v_effective_email text;
        v_base_username text;
        v_username text;
        v_counter integer := 1;
        v_coord_id integer;
        v_existing_auth_id uuid;
      begin
        if not private.prov_is_admin() then
          raise exception 'Only an administrator may approve coordinator requests';
        end if;

        select * into v_req
        from public.prov_coordinator_requests
        where id = p_request_id and status = 'pending'
        for update;

        if not found then
          raise exception 'Pending request not found';
        end if;

        select u.email, (u.email_confirmed_at is not null)
        into v_auth_email, v_email_verified
        from auth.users u
        where u.id = v_req.auth_user_id;

        if not found then
          raise exception 'Associated authentication user not found';
        end if;

        v_effective_email := lower(btrim(coalesce(v_auth_email, '')));
        if v_effective_email = '' or v_effective_email like '%@accounts.provmeet.example.com' then
          raise exception 'Invalid or synthetic account email';
        end if;

        -- Check if already a coordinator by auth_user_id
        select id into v_coord_id from public.prov_coordinators where auth_user_id = v_req.auth_user_id;
        if v_coord_id is not null then
          update public.prov_coordinator_requests
          set status = 'approved',
              reviewed_at = now(),
              reviewed_by = (select fullname from public.prov_coordinators where auth_user_id = (select auth.uid()))
          where id = p_request_id;
          return jsonb_build_object('ok', true, 'coordinator_id', v_coord_id, 'message', 'User is already an approved coordinator');
        end if;

        -- Only link an existing coordinator profile if its auth_user_id is NULL and
        -- the requesting auth user's email is verified in auth.users. Never overwrite
        -- an already-linked coordinator/admin auth_user_id.
        select id, auth_user_id
        into v_coord_id, v_existing_auth_id
        from public.prov_coordinators
        where lower(btrim(email)) = v_effective_email
        limit 1;

        if v_coord_id is not null then
          if v_existing_auth_id is not null and v_existing_auth_id <> v_req.auth_user_id then
            raise exception 'A coordinator account with this email is already linked to another login';
          end if;
          if not coalesce(v_email_verified, false) then
            raise exception 'Email address must be verified before linking to an existing coordinator';
          end if;

          update public.prov_coordinators
          set auth_user_id = v_req.auth_user_id,
              is_admin = (is_admin or coalesce(p_is_admin, false))
          where id = v_coord_id;

          update public.prov_coordinator_requests
          set status = 'approved',
              email = v_effective_email,
              reviewed_at = now(),
              reviewed_by = (select fullname from public.prov_coordinators where auth_user_id = (select auth.uid()))
          where id = p_request_id;

          return jsonb_build_object(
            'ok', true,
            'coordinator_id', v_coord_id,
            'message', 'Linked verified Google account to existing coordinator profile'
          );
        end if;

        v_base_username := lower(regexp_replace(split_part(v_effective_email, '@', 1), '[^a-z0-9._-]', '', 'g'));
        if length(v_base_username) < 3 then
          v_base_username := 'coord_' || v_base_username;
        end if;
        v_username := left(v_base_username, 40);

        while exists (select 1 from public.prov_coordinators where lower(username) = lower(v_username)) loop
          v_counter := v_counter + 1;
          v_username := left(v_base_username, 40) || v_counter::text;
        end loop;

        insert into public.prov_coordinators (
          username,
          fullname,
          email,
          is_admin,
          auth_user_id,
          passwordhash,
          must_change_password
        ) values (
          v_username,
          left(coalesce(nullif(btrim(v_req.fullname), ''), split_part(v_effective_email, '@', 1), 'Coordinator'), 100),
          v_effective_email,
          coalesce(p_is_admin, false),
          v_req.auth_user_id,
          '',
          false
        ) returning id into v_coord_id;

        update public.prov_coordinator_requests
        set status = 'approved',
            email = v_effective_email,
            reviewed_at = now(),
            reviewed_by = (select fullname from public.prov_coordinators where auth_user_id = (select auth.uid()))
        where id = p_request_id;

        return jsonb_build_object(
          'ok', true,
          'coordinator_id', v_coord_id,
          'username', v_username,
          'fullname', v_req.fullname,
          'email', v_effective_email
        );
      end;
      $body$;
    $fn$;

    -- Fix uuid = text type mismatch on p_auth_user_id comparison
    execute $fn$
      create or replace function public.prov_reject_coordinator_request(
        p_request_id integer default null,
        p_auth_user_id text default null
      )
      returns jsonb language plpgsql security definer set search_path = '' as $body$
      begin
        if not private.prov_is_admin() then
          raise exception 'Only an administrator may reject coordinator requests';
        end if;

        update public.prov_coordinator_requests
        set status = 'rejected',
            reviewed_at = now(),
            reviewed_by = (select fullname from public.prov_coordinators where auth_user_id = (select auth.uid()))
        where (p_request_id is not null and id = p_request_id)
           or (p_auth_user_id is not null and auth_user_id::text = btrim(p_auth_user_id));

        delete from public.prov_coordinator_requests
        where (p_request_id is not null and id = p_request_id)
           or (p_auth_user_id is not null and auth_user_id::text = btrim(p_auth_user_id));

        return jsonb_build_object('ok', true);
      end;
      $body$;
    $fn$;

    revoke all on function public.prov_approve_coordinator_request(integer, boolean) from public, anon;
    revoke all on function public.prov_reject_coordinator_request(integer, text) from public, anon;
    grant execute on function public.prov_approve_coordinator_request(integer, boolean) to authenticated;
    grant execute on function public.prov_reject_coordinator_request(integer, text) to authenticated;
  end if;
end $$;

commit;
