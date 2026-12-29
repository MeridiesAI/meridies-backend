-- A drag on the Contact Pipeline moves ONE card.
--
-- `apply_pipeline_layout` (20261005050001) writes every listed card into the stage it is listed under. The board sends
-- the whole column, so a board opened before a teammate moved a card put that teammate's card back when any other card
-- in the column was dragged. This function takes the card that was dragged: only it may change stage. Every other
-- listed card is only reordered, and only while it is still in that stage; one a teammate has moved or
-- deleted since is left alone.
--
-- `apply_pipeline_layout` stays: the API that is live while this is applied still calls it, and so does a caller that
-- doesn't name a card. Security invoker: row-level security and the stage guard apply as before.
--
-- Deploy order: either way round. The API writes the whole layout, as today, until this function is there. Not in
-- REQUIRED_SCHEMA.

create or replace function public.move_pipeline_card(p_layout jsonb, p_moved uuid)
returns void
language plpgsql
security invoker
set search_path to 'public', 'private'
as $$
declare
  v_uid    uuid := (select auth.uid());
  v_firm   uuid := private.crm_workspace_firm(v_uid);
  v_stage  text;
  v_ids    jsonb;
  v_placed boolean := false;
begin
  if p_layout is null or jsonb_typeof(p_layout) <> 'object' then
    raise exception 'Layout must be an object of stage ids' using errcode = '22023';
  end if;

  for v_stage, v_ids in select key, value from jsonb_each(p_layout) loop
    if jsonb_typeof(v_ids) <> 'array' then
      raise exception 'Each stage needs a list of contacts' using errcode = '22023';
    end if;
    if not exists (
      select 1 from public.pipeline_stages s
      where s.id = v_stage::uuid
        and ((v_firm is not null and s.firm_id = v_firm)
             or (v_firm is null and s.firm_id is null and s.counselor_id = v_uid))
    ) then
      raise exception 'That stage is not in your pipeline' using errcode = 'P0002';
    end if;

    if v_ids ? p_moved::text then
      if v_placed then
        raise exception 'A card can only be in one stage' using errcode = '22023';
      end if;
      v_placed := true;
    end if;

    update public.pipeline_contacts c
       set stage_id = v_stage::uuid, position = o.pos
      from (
        select (e.value #>> '{}')::uuid as id, e.ord - 1 as pos
        from jsonb_array_elements(v_ids) with ordinality as e(value, ord)
      ) o
     where c.id = o.id
       and (c.id = p_moved or c.stage_id = v_stage::uuid)
       and (c.stage_id, c.position) is distinct from (v_stage::uuid, o.pos)
       and c.firm_id is not distinct from v_firm
       and (v_firm is not null or c.counselor_id = v_uid);
  end loop;

  if not v_placed then
    raise exception 'The moved card must be in the layout' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.pipeline_contacts c
    where c.id = p_moved
      and c.firm_id is not distinct from v_firm
      and (v_firm is not null or c.counselor_id = v_uid)
  ) then
    raise exception 'That contact is no longer in your pipeline. Refresh and try again.' using errcode = 'P0002';
  end if;
end;
$$;

revoke all on function public.move_pipeline_card(jsonb, uuid) from public, anon;
grant execute on function public.move_pipeline_card(jsonb, uuid) to authenticated;
