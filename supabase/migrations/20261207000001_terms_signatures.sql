-- Typed signatures on the Meridies platform terms (routes/platformTerms.ts).
--
-- Each signed row carries the typed name and the whole document as signed, so the team can read it in the
-- Supabase table editor or export it (scripts/terms/export.mjs). Rows from before this have no signature.
-- A signed record outlives the account: deleting a profile now clears user_id instead of deleting the row
-- (Student Data Addendum 8.3: acceptance records may be kept).

alter table public.platform_terms_acceptances
  add column if not exists signer_name     text,
  add column if not exists signer_email    text,
  add column if not exists document        text,
  add column if not exists document_sha256 text;

alter table public.platform_terms_acceptances
  drop constraint if exists platform_terms_acceptances_signature_check;
alter table public.platform_terms_acceptances
  add constraint platform_terms_acceptances_signature_check check (
    (signer_name is null and document is null and document_sha256 is null)
    or (length(signer_name) between 2 and 120 and document is not null and document_sha256 is not null)
  );

alter table public.platform_terms_acceptances alter column user_id drop not null;
alter table public.platform_terms_acceptances
  drop constraint if exists platform_terms_acceptances_user_id_fkey;
alter table public.platform_terms_acceptances
  add constraint platform_terms_acceptances_user_id_fkey
  foreign key (user_id) references public.profiles(id) on delete set null;
