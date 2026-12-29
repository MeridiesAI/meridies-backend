-- revert_major_alias(): a second undo steps one further back.
--
-- 20261229830001 undid the latest history row, and an undo is itself a history row: a second undo put back the code
-- the first one had removed, and fix, undo, fix, undo left the row marked corrected, so the crawl never took it back.
-- Now each undo names the correction it reversed (undoes), and only corrections not undone yet are candidates.
--
-- Additive: one nullable column, one index, the function replaced with the same signature, answer and grants. Rows
-- written before this file have undoes null and count as corrections; crawl v2 hasn't run on production, so there are
-- none there.

alter table public.college_major_alias_corrections
  add column if not exists undoes uuid references public.college_major_alias_corrections(id) on delete cascade;

comment on column public.college_major_alias_corrections.undoes is
  'Set on an undo: the correction it reversed. Null on a correction.';

create unique index if not exists college_major_alias_corrections_undoes_idx
  on public.college_major_alias_corrections (undoes) where undoes is not null;

create or replace function public.revert_major_alias(p_alias_id uuid, p_college_id uuid, p_note text)
returns json
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid    uuid := (select auth.uid());
  v_row    public.college_major_aliases%rowtype;
  v_last   public.college_major_alias_corrections%rowtype;
  v_note   text := nullif(btrim(coalesce(p_note, '')), '');
  v_left   integer;
begin
  if v_uid is null or not exists (select 1 from public.catalog_editors e where e.profile_id = v_uid) then
    raise exception 'only a catalog editor can undo a major mapping correction' using errcode = '42501';
  end if;
  if v_note is not null and length(v_note) > 500 then
    raise exception 'note is too long' using errcode = '22023';
  end if;

  select * into v_row from public.college_major_aliases
   where id = p_alias_id and college_id = p_college_id
   for update;
  if not found then
    raise exception 'no such major mapping' using errcode = 'P0002';
  end if;
  if v_row.corrected_at is null then
    raise exception 'this mapping has no correction to undo' using errcode = '22023';
  end if;

  -- The latest correction not undone yet. An undo is recorded too (undoes = the correction it reversed), and is never
  -- itself what gets undone.
  select c.* into v_last from public.college_major_alias_corrections c
   where c.alias_id = v_row.id
     and c.undoes is null
     and not exists (select 1 from public.college_major_alias_corrections u where u.undoes = c.id)
   order by c.created_at desc, c.id desc
   limit 1;
  if not found then
    raise exception 'this mapping has no correction to undo' using errcode = '22023';
  end if;
  -- Corrections still standing once this one is undone.
  select count(*) into v_left from public.college_major_alias_corrections c
   where c.alias_id = v_row.id
     and c.id <> v_last.id
     and c.undoes is null
     and not exists (select 1 from public.college_major_alias_corrections u where u.undoes = c.id);

  insert into public.college_major_alias_corrections (alias_id, college_id, old_cip_code, new_cip_code, note, corrected_by, undoes)
  values (v_row.id, v_row.college_id, v_row.cip_code, v_last.old_cip_code, coalesce(v_note, 'undo of the latest correction'), v_uid, v_last.id);

  -- Undoing the last standing correction hands the row back to the crawl (it may update the code again); otherwise the row
  -- stays corrected, by this editor.
  update public.college_major_aliases
     set cip_code = v_last.old_cip_code,
         corrected_by = case when v_left = 0 then null else v_uid end,
         corrected_at = case when v_left = 0 then null else now() end
   where id = v_row.id;

  return json_build_object('id', v_row.id, 'cip_code', v_last.old_cip_code, 'previous', v_row.cip_code, 'corrected', v_left > 0);
end;
$$;

comment on function public.revert_major_alias(uuid, uuid, text) is
  'Crawl v2: a catalog editor puts a major mapping back to its code before the latest correction not undone yet (recorded in college_major_alias_corrections, undoes = that correction). Undoing the last one standing returns the row to the crawl.';

revoke all on function public.revert_major_alias(uuid, uuid, text) from public, anon;
grant execute on function public.revert_major_alias(uuid, uuid, text) to authenticated;
