// Crawl v2 (20261229830001): it shares no row with the v1 crawl, and v1 lists read nothing it writes.
//   - match_college_opportunities: v1 rows only by default (the previous build's four-argument call); with
//     p_crawl_v2, a college's crawler 'v2' rows once it has an active one, else its v1 rows
//   - college_feature_values takes 'scraped_v2'; v1's college_core_features mirror never touches it
//   - college_crawl_pages: service role only
//   - correct_major_alias (approved counselor) and revert_major_alias (catalog editor only; undoing the only
//     correction hands the row back to the crawl)
// Database only: no API needed.
import { check, rest, sql, user } from "./harness.mjs";

const counselor = await user("crawl2-counselor");
const editor = await user("crawl2-editor");
const college = await sql(`select id from public.colleges order by name limit 1`);
const tag = Math.random().toString(36).slice(2, 8);
const vec = `[${Array(384).fill(0.05).join(",")}]`;
const ids = [];

const match = (args) =>
  rest(counselor.token, "POST", "/rest/v1/rpc/match_college_opportunities", {
    p_college_ids: [college],
    p_embedding: vec,
    p_weights: { research: 1 },
    p_top_k: 20,
    ...args,
  });
const names = (r) => (Array.isArray(r.body) ? r.body.map((x) => x.name).filter((n) => n.endsWith(tag)).sort() : []);
const addOpp = async (name, crawler, active = true) => {
  const id = await sql(`insert into public.college_opportunities (college_id, name, category, embedding, active, crawler)
    values ('${college}', '${name} ${tag}', 'research', '${vec}', ${active}, '${crawler}') returning id`);
  ids.push(id.split("\n")[0]);
  return ids[ids.length - 1];
};

try {
  // ---- Programs: v1 lists see v1 rows only ----
  await addOpp("Old Lab", "v1");
  const v2 = await addOpp("New Lab", "v2");
  const v1Read = await match({});
  check("the four-argument call (v1 lists, the previous build) reads v1 rows only", v1Read.status === 200 && JSON.stringify(names(v1Read)) === JSON.stringify([`Old Lab ${tag}`]), `${v1Read.status} ${JSON.stringify(names(v1Read))}`);
  const off = await match({ p_crawl_v2: false });
  check("p_crawl_v2 false is the same", JSON.stringify(names(off)) === JSON.stringify([`Old Lab ${tag}`]), JSON.stringify(names(off)));
  const v2Read = await match({ p_crawl_v2: true });
  check("list builder v2 reads the college's v2 rows once it has one", JSON.stringify(names(v2Read)) === JSON.stringify([`New Lab ${tag}`]), JSON.stringify(names(v2Read)));
  await sql(`update public.college_opportunities set active = false where id = '${v2}'`);
  const fallback = await match({ p_crawl_v2: true });
  check("with no active v2 row, list builder v2 reads the v1 rows", names(fallback).includes(`Old Lab ${tag}`) && !names(fallback).includes(`New Lab ${tag}`), JSON.stringify(names(fallback)));
  let bad = "";
  try {
    await sql(`insert into public.college_opportunities (college_id, name, crawler) values ('${college}', 'Bad ${tag}', 'v3')`);
  } catch (err) {
    bad = String(err);
  }
  check("crawler is v1 or v2", bad.length > 0);

  // ---- Feature values: 'scraped_v2' is its own row ----
  const key = `c2_${tag}`;
  await sql(`insert into public.college_feature_values (college_id, feature_key, source_type, value) values ('${college}', '${key}', 'scraped_v2', 0.4)`);
  await sql(`insert into public.college_core_features (college_id, feature_key, value, quote) values ('${college}', '${key}', 0.9, 'v1')`);
  await sql(`delete from public.college_core_features where college_id = '${college}' and feature_key = '${key}'`);
  const v2Value = await sql(`select value from public.college_feature_values where college_id = '${college}' and feature_key = '${key}' and source_type = 'scraped_v2'`);
  check("v1's college_core_features mirror never touches the scraped_v2 row", Number(v2Value) === 0.4, v2Value);
  await sql(`delete from public.college_feature_values where college_id = '${college}' and feature_key = '${key}'`);

  // ---- college_crawl_pages: service role only ----
  const pages = await rest(counselor.token, "GET", "/rest/v1/college_crawl_pages?select=url&limit=1");
  check("a counselor can't read college_crawl_pages", pages.status >= 400 || (Array.isArray(pages.body) && pages.body.length === 0), `${pages.status}`);

  // ---- Major name corrections and the editor's undo ----
  const alias = (await sql(`insert into public.college_major_aliases (college_id, local_name, name_key, cip_code)
    values ('${college}', 'Computational Media ${tag}', 'computational media ${tag}', '0901') returning id`)).split("\n")[0];
  const fix = await rest(counselor.token, "POST", "/rest/v1/rpc/correct_major_alias", { p_alias_id: alias, p_college_id: college, p_cip_code: "1107", p_note: null });
  check("an approved counselor corrects a mapping", fix.status === 200 && fix.body.cip_code === "1107", `${fix.status} ${JSON.stringify(fix.body)}`);
  const notEditor = await rest(counselor.token, "POST", "/rest/v1/rpc/revert_major_alias", { p_alias_id: alias, p_college_id: college, p_note: null });
  check("a counselor who isn't a catalog editor can't undo", notEditor.status >= 400 && notEditor.body?.code === "42501", `${notEditor.status} ${JSON.stringify(notEditor.body)}`);
  await sql(`insert into public.catalog_editors (profile_id) values ('${editor.id}')`);
  const undo = await rest(editor.token, "POST", "/rest/v1/rpc/revert_major_alias", { p_alias_id: alias, p_college_id: college, p_note: "wrong group" });
  check("a catalog editor undoes it", undo.status === 200 && undo.body.cip_code === "0901" && undo.body.corrected === false, `${undo.status} ${JSON.stringify(undo.body)}`);
  const after = await sql(`select cip_code || '|' || coalesce(corrected_at::text, 'null') from public.college_major_aliases where id = '${alias}'`);
  check("undoing the only correction hands the row back to the crawl", after === "0901|null", after);
  const history = await sql(`select count(*) from public.college_major_alias_corrections where alias_id = '${alias}'`);
  check("both the correction and the undo are kept", history === "2", history);
  const again = await rest(editor.token, "POST", "/rest/v1/rpc/revert_major_alias", { p_alias_id: alias, p_college_id: college, p_note: null });
  check("nothing left to undo is refused", again.status >= 400 && again.body?.code === "22023", `${again.status}`);

  // ---- Undo steps back one correction at a time (20261230110001) ----
  const correct = (code) => rest(counselor.token, "POST", "/rest/v1/rpc/correct_major_alias", { p_alias_id: alias, p_college_id: college, p_cip_code: code, p_note: null });
  const undoOnce = () => rest(editor.token, "POST", "/rest/v1/rpc/revert_major_alias", { p_alias_id: alias, p_college_id: college, p_note: null });
  const state = () => sql(`select cip_code || '|' || (corrected_at is not null) from public.college_major_aliases where id = '${alias}'`);
  await correct("1107");
  await correct("5007");
  const first = await undoOnce();
  check("two corrections, one undo: the first correction stands", first.body?.cip_code === "1107" && first.body?.corrected === true && (await state()) === "1107|true", JSON.stringify(first.body));
  const second = await undoOnce();
  check("a second undo goes one further back, to the crawl's own code", second.body?.cip_code === "0901" && second.body?.corrected === false && (await state()) === "0901|false", JSON.stringify(second.body));
  const third = await undoOnce();
  check("a third has nothing to undo", third.status >= 400 && third.body?.code === "22023", `${third.status}`);
  await correct("1107");
  await undoOnce();
  await correct("5007");
  const last = await undoOnce();
  check("fix, undo, fix, undo hands the row back to the crawl", last.body?.corrected === false && (await state()) === "0901|false", JSON.stringify(last.body));
} finally {
  if (ids.length) await sql(`delete from public.college_opportunities where id in (${ids.map((i) => `'${i}'`).join(",")})`);
  await sql(`delete from public.college_opportunities where name like '% ${tag}'`);
  await sql(`delete from public.college_major_aliases where name_key like '% ${tag}'`);
  await sql(`delete from public.catalog_editors where profile_id = '${editor.id}'`);
}
