begin;

-- The legacy meet's Regional Qualifier and Participant reports are consolidated
-- reports for approved meet staff. This grants report-wide read access only to
-- users with a prov_coordinators record while retaining event-scoped write policies.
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

commit;
