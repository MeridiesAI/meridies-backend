-- Pay links: only the link that went to the family can open "Review and accept" (bug sweep 2026-11-28, A7 follow-up).
--
-- 20261216000011 took agreement-link minting away from clients, but a second door stayed open. The pay page's
-- "Review and accept the agreement" (POST /pay/:token/contract) mints a fresh /agree link with the service role for
-- whoever holds the pay token. A pay token is easy for practice staff to get: GET /pipeline/invoices/:id/pay-link
-- hands the url to the biller by design ("Copy pay link"), and `pipeline_pay_tokens` also took a client INSERT of a
-- hash the caller chose. So a biller could take their own token, press Review, and accept the invoice's agreement as
-- if they were the family.
--
-- Now every token says whether it went to the family: `sent_to_family` is true only for tokens the API mints for an
-- invoice it is emailing or texting to the family (a new invoice sent, Send again, and the scheduled dispatch). The
-- pay page offers Review only on those; on any other token (Copy pay link, older tokens) it shows a plain note and
-- POST /pay/:token/contract answers 403 with `X-Error-Code: agreement_review_family_link_only`. Paying works on
-- every token, as before.
--
-- No client writes a token any more. The table loses its INSERT grant and policy (the only user was the API's own
-- request client), and the API records a token through `mint_pay_token_as(p_actor, p_invoice, p_token_hash,
-- p_sent_to_family)`, EXECUTE to service_role only. It runs the old policy's checks for `p_actor` (an open account
-- that may bill the invoice's family, `private.crm_can_bill`), which the API takes from the caller's verified token
-- or, for a scheduled invoice, the draft's creator, never from a request value.
--
-- Existing tokens get `sent_to_family = false`: we can't tell which ones went out by email. Their pay page still
-- works for paying and shows the note in place of the Review button; the agreement's own /agree link went in the
-- same email and is untouched.
--
-- Deploy order: code first, then this file. Code first: the new build reads the missing function or column as
-- "not applied", records tokens the old way (the caller's client, RLS) and offers no Review on the pay page (the
-- note instead) until this file is applied; paying is unaffected. This file first: the previous build's request-
-- client insert is refused, so Copy pay link answers 500 and new invoice emails go without their pay/view link
-- until the new build serves (the scheduled dispatch, on the service role, keeps working). Re-runnable. Not in
-- REQUIRED_SCHEMA.

alter table public.pipeline_pay_tokens
  add column if not exists sent_to_family boolean not null default false;

comment on column public.pipeline_pay_tokens.sent_to_family is
  'True only when the API minted this token for an invoice email/text to the family; only such a token may open Review and accept on the pay page.';

create or replace function public.mint_pay_token_as(
  p_actor uuid, p_invoice uuid, p_token_hash text, p_sent_to_family boolean
) returns void
language plpgsql
security definer
set search_path to 'private', 'public'
as $$
declare
  v_contact uuid;
begin
  if p_actor is null or not private.account_open(p_actor) then
    raise exception 'Only an approved counselor can make a pay link' using errcode = '42501';
  end if;
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'Bad token' using errcode = '22023';
  end if;
  select contact_id into v_contact from public.pipeline_invoices where id = p_invoice;
  if not found or not private.crm_can_bill(v_contact, p_actor) then
    raise exception 'No invoice of yours matches that' using errcode = 'P0002';
  end if;
  insert into public.pipeline_pay_tokens (token_hash, invoice_id, created_by, sent_to_family)
  values (p_token_hash, p_invoice, p_actor, coalesce(p_sent_to_family, false));
end;
$$;

revoke all on function public.mint_pay_token_as(uuid, uuid, text, boolean) from public, anon, authenticated;
grant execute on function public.mint_pay_token_as(uuid, uuid, text, boolean) to service_role;

-- No client records a pay token: a token a client chose (or was handed) must not pass as the family's.
drop policy if exists pipeline_pay_tokens_insert on public.pipeline_pay_tokens;
revoke insert on public.pipeline_pay_tokens from public, anon, authenticated;
