-- Agreement invoices reach only the family's address on file (bug sweep 2026-11-28, A7 follow-up, second half).
--
-- 20261217000001 made Review and accept on the pay page work only on a pay token that was emailed or texted to the
-- family. Two ways were left for a counselor to make "the family's" email land in their own inbox:
--   * the invoice composer's To and Cc (the API now refuses them when an agreement is attached; code only), and
--   * the contact card itself: change the parent email to your own, and the old links are still live while the
--     fresh send goes to you.
-- And one more, found while confirming the first: `pipeline_invoices.agreement_id` was client-updatable. A counselor
-- could email a plain invoice to themselves (To is allowed without an agreement), then PATCH the invoice's
-- agreement_id to one of the family's open agreements through PostgREST, and press Review on their own token.
--
-- This file:
--   1. `pipeline_contacts_family_address_changed` (AFTER UPDATE OF parent_email, student_email): when the card's
--      family address changes (the parent email, else the student email, compared trimmed and lower-cased), every
--      unexpired /agree link of the family's open agreements (draft or sent) expires now, and every pay token of the
--      family's invoices loses `sent_to_family`. Those tokens still pay and still show the invoice; their pay page
--      shows the "use the link sent to the family" note in place of Review. The agreements stay `sent`: a fresh send
--      (Send again with the agreement, or the agreement's own Send) reaches the new address. A trigger, not a route
--      check, so a direct PostgREST edit of the card is covered too.
--   2. `agreement_id` loses its client UPDATE grant. Only the API links an agreement to an invoice now (service
--      role, right after the insert, before any token is minted).
--   3. `pipeline_invoices_agreement_relinked` (AFTER UPDATE OF agreement_id): if an invoice's agreement ever changes,
--      the tokens minted before it lose `sent_to_family` (a backstop: the API links before it mints).
--   4. Once: a family token of an invoice that carries an agreement and went out with a Cc, or whose last send went to
--      an address that isn't the card's family address, loses `sent_to_family` (paying keeps working). Only tokens
--      minted since 20261217000001 can be the family's at all, so this is a small set.
--
-- Deploy order: code first, then this file (either order is safe). Code first: the new build already refuses To/Cc
-- with an agreement, marks a token as the family's only when the email goes to the card's address alone, and links
-- agreement_id with the service role; until this file applies, a card edit leaves old links live (today's state).
-- This file first: the previous build links agreement_id with the caller's client, which is now refused; it logs a
-- warning and the invoice still goes out with its agreement block and /agree link, but its pay page offers no Review
-- (the family accepts from the /agree link) until the new build serves. Re-runnable. Not in REQUIRED_SCHEMA: nothing
-- breaks without it, it only closes doors.

-- 1. A changed family address cancels what went to the old one ---------------------------------------------------

create or replace function private.pipeline_contacts_family_address_changed()
returns trigger
language plpgsql
security definer
set search_path to 'private', 'public'
as $$
declare
  v_old text := lower(btrim(coalesce(nullif(btrim(old.parent_email), ''), old.student_email, '')));
  v_new text := lower(btrim(coalesce(nullif(btrim(new.parent_email), ''), new.student_email, '')));
begin
  if v_old is not distinct from v_new then
    return null;
  end if;
  update public.agreement_tokens t set expires_at = now()
   where t.expires_at > now()
     and t.agreement_id in (select a.id from public.agreements a where a.contact_id = new.id and a.status in ('draft', 'sent'));
  update public.pipeline_pay_tokens p set sent_to_family = false
   where p.sent_to_family
     and p.invoice_id in (select i.id from public.pipeline_invoices i where i.contact_id = new.id);
  return null;
end;
$$;

revoke all on function private.pipeline_contacts_family_address_changed() from public, anon, authenticated;

drop trigger if exists pipeline_contacts_family_address_changed on public.pipeline_contacts;
create trigger pipeline_contacts_family_address_changed after update of parent_email, student_email on public.pipeline_contacts
  for each row execute function private.pipeline_contacts_family_address_changed();

-- 2. Only the API links an agreement to an invoice ------------------------------------------------------------------

revoke update (agreement_id) on public.pipeline_invoices from public, anon, authenticated;

-- 3. Backstop: a token minted before the invoice's agreement changed is not the family's for that agreement ----------

create or replace function private.pipeline_invoices_agreement_relinked()
returns trigger
language plpgsql
security definer
set search_path to 'private', 'public'
as $$
begin
  if new.agreement_id is distinct from old.agreement_id then
    update public.pipeline_pay_tokens set sent_to_family = false where invoice_id = new.id and sent_to_family;
  end if;
  return null;
end;
$$;

revoke all on function private.pipeline_invoices_agreement_relinked() from public, anon, authenticated;

drop trigger if exists pipeline_invoices_agreement_relinked on public.pipeline_invoices;
create trigger pipeline_invoices_agreement_relinked after update of agreement_id on public.pipeline_invoices
  for each row execute function private.pipeline_invoices_agreement_relinked();

-- 4. Once (re-runnable): tokens that may have reached someone other than the family lose Review ----------------------

update public.pipeline_pay_tokens p set sent_to_family = false
  from public.pipeline_invoices i
  join public.pipeline_contacts c on c.id = i.contact_id
 where p.invoice_id = i.id
   and p.sent_to_family
   and i.agreement_id is not null
   and (
     coalesce(cardinality(i.cc), 0) > 0
     or (position('@' in coalesce(i.sent_to, '')) > 0
         and lower(btrim(i.sent_to)) is distinct from lower(btrim(coalesce(nullif(btrim(c.parent_email), ''), c.student_email, ''))))
   );
