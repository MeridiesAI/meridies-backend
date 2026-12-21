-- The family's old address is told when a card edit cancels what was sent there (bug sweep 2026-11-28, A7 follow-up).
--
-- 20261218000003 made a change of the card's family address (the parent email, else the student email) expire every
-- live /agree link of the family's open agreements and take Review off every family pay token. A counselor can still
-- point the card at their own inbox and send the agreement again: the old links die and the acceptance records the
-- address, so there is a trail, but the family would never hear of it. Elvin's call (2026-12-21): email the old
-- address when that happens.
--
-- This file:
--   1. `public.family_address_notices`: one row per change that cancelled something (a live /agree link expired, or a
--      family pay token lost Review), with the old address and who made the change. Service role only: no client
--      reads or writes it (RLS on, no policies, no grants; the approval gate as every table).
--   2. `private.pipeline_contacts_family_address_changed` (the 20261218000003 trigger function) now also writes that
--      row, in the same statement as the card edit, so a direct PostgREST edit is covered too. A change that cancelled
--      nothing (no agreement out, a typo fixed before anything was sent) writes nothing: nobody is emailed for it. An
--      old address without an "@" (empty) writes nothing. A second change before the first notice went out adds its
--      own row only when its old address differs.
--
-- The API sends the rows (`lib/familyAddressNotice.ts`): right after PATCH /pipeline/contacts/:id, and on every run
-- of the message dispatch cron for the rest (a direct edit, a failed send). The email never names the new address.
--
-- Deploy order: either. Code first: nothing to send until this file applies (the reads fail soft and log). This file
-- first: rows wait until the new build's first dispatch run. Re-runnable. Not in REQUIRED_SCHEMA: nothing breaks
-- without it.

create table if not exists public.family_address_notices (
  id uuid primary key default gen_random_uuid(),
  contact_id uuid not null references public.pipeline_contacts (id) on delete cascade,
  old_email text not null check (char_length(old_email) between 3 and 320),
  changed_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  attempts integer not null default 0,
  sent_at timestamptz,
  last_error text
);

create index if not exists family_address_notices_pending on public.family_address_notices (created_at) where sent_at is null;
create index if not exists family_address_notices_contact on public.family_address_notices (contact_id);

alter table public.family_address_notices enable row level security;
revoke all on public.family_address_notices from public, anon, authenticated;
grant select, insert, update, delete on public.family_address_notices to service_role;
select private.attach_approval_gate('public.family_address_notices');

-- AxIS trash (20261108000003): the rows cascade from the contact, so an AxIS-deleted contact's notices are captured with
-- it and come back on Restore (test/integration/axis-trash-db.test.mjs, "every child row a covered delete reaches is
-- kept"). Skipped when the trash migration isn't in.
do $$
begin
  if to_regclass('private.axis_trash_rules') is not null
     and to_regprocedure('private.attach_axis_trash(regclass, text[], boolean)') is not null then
    insert into private.axis_trash_rules (table_name, rule, columns, student_col) values
      ('family_address_notices', 'parent', '{contact_id}', null)
    on conflict (table_name) do update set rule = excluded.rule, columns = excluded.columns, student_col = excluded.student_col;
    perform private.attach_axis_trash('public.family_address_notices');
  end if;
end;
$$;

create or replace function private.pipeline_contacts_family_address_changed()
returns trigger
language plpgsql
security definer
set search_path to 'private', 'public'
as $$
declare
  v_old text := lower(btrim(coalesce(nullif(btrim(old.parent_email), ''), old.student_email, '')));
  v_new text := lower(btrim(coalesce(nullif(btrim(new.parent_email), ''), new.student_email, '')));
  v_links integer := 0;
  v_tokens integer := 0;
begin
  if v_old is not distinct from v_new then
    return null;
  end if;
  update public.agreement_tokens t set expires_at = now()
   where t.expires_at > now()
     and t.agreement_id in (select a.id from public.agreements a where a.contact_id = new.id and a.status in ('draft', 'sent'));
  get diagnostics v_links = row_count;
  update public.pipeline_pay_tokens p set sent_to_family = false
   where p.sent_to_family
     and p.invoice_id in (select i.id from public.pipeline_invoices i where i.contact_id = new.id);
  get diagnostics v_tokens = row_count;
  if (v_links > 0 or v_tokens > 0)
     and position('@' in v_old) > 1
     and char_length(v_old) <= 320
     and not exists (
       select 1 from public.family_address_notices n
        where n.contact_id = new.id and n.old_email = v_old and n.sent_at is null
     ) then
    insert into public.family_address_notices (contact_id, old_email, changed_by)
    values (new.id, v_old, (select id from public.profiles where id = auth.uid()));
  end if;
  return null;
end;
$$;

revoke all on function private.pipeline_contacts_family_address_changed() from public, anon, authenticated;
