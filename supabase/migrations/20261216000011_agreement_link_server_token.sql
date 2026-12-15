-- Agreements: only the API mints a link (bug sweep 2026-11-28, finding A7).
--
-- `issue_agreement_link(p_agreement, p_token_hash, p_expires_at)` (20261111000010) was EXECUTE to authenticated and
-- took the token's hash from its caller. Anyone who may bill a contact (`private.crm_can_bill`: a solo counselor, a
-- firm's owners/admins, the contact's owner) could call it straight through PostgREST with a token THEY chose, open
-- `/agree/<token>`, type the parent's name and submit: `accept_agreement` then recorded the acceptance with the
-- contact card's parent email as the signer and the acceptance emails went out as if the family had signed. The
-- same call also expired the link the family really received.
--
-- The point of the link is that its token reaches only the family's inbox. So the API makes the token, and the
-- function that records its hash is now EXECUTE to service_role only: `issue_agreement_link_as(p_actor,
-- p_agreement, p_token_hash, p_expires_at)` runs exactly the old checks for `p_actor`, which the API takes from the
-- caller's verified token (request.auth.userId), never from a request value. The old function keeps its body and
-- loses its authenticated grant (same as A3's parent_invite_create); a later PR can drop it once no serving build
-- calls it. `agreement_tokens` itself already has no client grant, and `accept_agreement` is service_role only.
--
-- Deploy order: either, never insecure in between. This file first: the previous build's Send (POST
-- /agreements/:id/send, and an invoice sent by hand with an agreement attached) answers 403 agreement_forbidden until
-- the new build serves. Code first: the new build reads the missing function as "not applied" and answers 503
-- agreements_unavailable for those two sends until this file is applied. The scheduled-invoice cron and the pay
-- page's Review button already mint with the service role and are unaffected either way. Agreements are off unless
-- AGREEMENTS_ENABLED=true. Not in REQUIRED_SCHEMA.

create or replace function public.issue_agreement_link_as(
  p_actor uuid, p_agreement uuid, p_token_hash text, p_expires_at timestamptz
) returns void
language plpgsql
security definer
set search_path to 'private', 'public'
as $$
declare
  v_uid uuid := p_actor;
  a     public.agreements;
begin
  if v_uid is null or not private.account_open(v_uid) then
    raise exception 'Only an approved counselor can send an agreement' using errcode = '42501';
  end if;
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'Bad token' using errcode = '22023';
  end if;
  select * into a from public.agreements where id = p_agreement for update;
  if not found or not private.crm_can_bill(a.contact_id, v_uid) then
    raise exception 'No agreement of yours matches that' using errcode = 'P0002';
  end if;
  if a.status not in ('draft', 'sent') then
    raise exception 'This agreement was already accepted or withdrawn' using errcode = 'P0001';
  end if;
  if p_expires_at is null or p_expires_at <= now() or p_expires_at > now() + interval '90 days' then
    raise exception 'A link lasts between now and 90 days' using errcode = '22023';
  end if;
  update public.agreement_tokens set expires_at = now()
   where agreement_id = p_agreement and expires_at > now();
  insert into public.agreement_tokens (token_hash, agreement_id, expires_at, created_by)
  values (p_token_hash, p_agreement, p_expires_at, v_uid);
  update public.agreements set status = 'sent' where id = p_agreement;
end;
$$;

revoke all on function public.issue_agreement_link_as(uuid, uuid, text, timestamptz) from public, anon, authenticated;
grant execute on function public.issue_agreement_link_as(uuid, uuid, text, timestamptz) to service_role;

-- No client mints a link any more: a token a client chose is a token a client can accept.
revoke execute on function public.issue_agreement_link(uuid, text, timestamptz) from public, anon, authenticated;
