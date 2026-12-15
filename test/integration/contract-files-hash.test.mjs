// Bug sweep 2026-11-28, C3: a contract can't be registered with a made-up file hash (migration 20261216000012).
// The agreement a family accepts reads "File SHA-256: <contract_files.sha256>", so that hash must always be the
// stored file's. Only the API registers a contract (service role, after reading the bytes back and hashing them).
// Checks: a direct PostgREST insert with a forged hash is refused for the practice's own admin (and leaves no row);
// the database trigger refuses a client insert even if a grant came back; the API refuses a client-supplied hash and
// records the real one; a firm member who isn't an admin still can't register; a legitimate registration and its
// rename/archive keep working.
import { createHash, randomUUID } from "node:crypto";
import { call, check, rest, sql, user } from "./harness.mjs";

const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
const pdfBytes = Buffer.from(`%PDF-1.4\n% c3 contract ${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`);
const realSha = createHash("sha256").update(pdfBytes).digest("hex");
const fakeSha = createHash("sha256").update(`a different document ${tag}`).digest("hex");

const upload = async (S, bytes, contentType = "application/pdf") => {
  const u = await call(S.token, "POST", "/pipeline/contracts/upload-url", { contentType, sizeBytes: bytes.length });
  if (u.status !== 200) return { u };
  const fd = new FormData();
  fd.append("cacheControl", "3600");
  fd.append("", new Blob([bytes], { type: contentType }));
  const put = await fetch(u.body.uploadUrl, { method: "PUT", headers: { "x-upsert": "false" }, body: fd });
  return { u, put };
};

const S = await user("c3-solo");
const count = async (path) => Number(await sql(`select count(*) from public.contract_files where storage_path = '${path}'`));

// ---- The attack, straight through PostgREST ----------------------------------------------------------------
// A real object in the solo counselor's own folder (an API-shaped path), then a row naming a hash of something else.
const up = await upload(S, pdfBytes);
check("(an upload in the practice's own folder)", up.u.status === 200 && up.put?.ok, `${up.u.status} ${up.put?.status}`);
const forged = await rest(S.token, "POST", "/rest/v1/contract_files", {
  firm_id: null, counselor_id: S.id, practice_id: S.id, name: "Forged", storage_path: up.u.body.path,
  mime: "application/pdf", size_bytes: 999, sha256: fakeSha, created_by: S.id,
}, { Prefer: "return=representation" });
check("PostgREST: the practice's own admin can't insert a contract_files row (forged hash refused)", forged.status === 401 || forged.status === 403, `${forged.status} ${JSON.stringify(forged.body).slice(0, 200)}`);
check("...and no row was written", (await count(up.u.body.path)) === 0);

// A path that doesn't even exist, with a forged hash: same.
const ghostPath = `${S.id}/${randomUUID()}.pdf`;
const ghost = await rest(S.token, "POST", "/rest/v1/contract_files", {
  counselor_id: S.id, practice_id: S.id, name: "Ghost", storage_path: ghostPath, mime: "application/pdf", size_bytes: 10, sha256: fakeSha, created_by: S.id,
}, { Prefer: "return=minimal" });
check("PostgREST: a row for an object that was never uploaded is refused too", (ghost.status === 401 || ghost.status === 403) && (await count(ghostPath)) === 0, `${ghost.status}`);

// Upsert (POST with on_conflict) is an insert too.
const upsert = await rest(S.token, "POST", "/rest/v1/contract_files?on_conflict=storage_path", {
  counselor_id: S.id, practice_id: S.id, name: "Upsert", storage_path: up.u.body.path, mime: "application/pdf", size_bytes: 10, sha256: fakeSha, created_by: S.id,
}, { Prefer: "resolution=merge-duplicates,return=minimal" });
check("PostgREST: an upsert is refused", (upsert.status === 401 || upsert.status === 403) && (await count(up.u.body.path)) === 0, `${upsert.status}`);

// Second line: even with an INSERT grant and a permissive policy put back, the trigger refuses a client session.
let triggerRefused = false;
try {
  await sql(`begin;
    grant insert on public.contract_files to authenticated;
    create policy c3_test_open on public.contract_files for insert to authenticated with check (true);
    set local role authenticated;
    select set_config('request.jwt.claims', '{"sub":"${S.id}","role":"authenticated"}', true);
    insert into public.contract_files (counselor_id, practice_id, name, storage_path, mime, size_bytes, sha256, created_by)
      values ('${S.id}', '${S.id}', 'Trigger', '${ghostPath}', 'application/pdf', 10, '${fakeSha}', '${S.id}');
    rollback;`);
} catch (e) {
  triggerRefused = /Upload contracts through Meridies/.test(String(e.stderr ?? e.message));
}
check("database: the guard trigger refuses a client insert even if a grant and policy came back", triggerRefused);
check("(that probe was rolled back)", (await count(ghostPath)) === 0 && Number(await sql(`select count(*) from pg_policies where policyname = 'c3_test_open'`)) === 0 && (await sql(`select has_table_privilege('authenticated', 'public.contract_files', 'INSERT')`)) === "f");

// ---- The API: no way to hand it a hash; it records the stored file's ------------------------------------------
const withHash = await call(S.token, "POST", "/pipeline/contracts", { path: up.u.body.path, name: "Engagement letter", sha256: fakeSha });
check("API: a client-supplied sha256 is refused (strict body)", withHash.status === 400 && (await count(up.u.body.path)) === 0, `${withHash.status}`);

const reg = await call(S.token, "POST", "/pipeline/contracts", { path: up.u.body.path, name: "Engagement letter" });
check("API: the legitimate registration still works (201)", reg.status === 201 && reg.body.id, `${reg.status} ${JSON.stringify(reg.body).slice(0, 200)}`);
const row = JSON.parse(await sql(`select row_to_json(c)::text from (select sha256, size_bytes, mime, created_by, counselor_id, practice_id, firm_id from public.contract_files where id = '${reg.body.id}') c`));
check("...recording the stored bytes' SHA-256, size and type, created_by the caller", row.sha256 === realSha && Number(row.size_bytes) === pdfBytes.length && row.mime === "application/pdf" && row.created_by === S.id && row.counselor_id === S.id && row.practice_id === S.id && row.firm_id === null, JSON.stringify(row));
check("...and it lists", (await call(S.token, "GET", "/pipeline/contracts")).body.contracts?.some((c) => c.id === reg.body.id));

// The client UPDATE grant is still name and archived_at only: the hash can't be swapped after the fact.
const swap = await rest(S.token, "PATCH", `/rest/v1/contract_files?id=eq.${reg.body.id}`, { sha256: fakeSha }, { Prefer: "return=representation" });
check("PostgREST: the recorded hash can't be changed afterwards", swap.status >= 400 && (await sql(`select sha256 from public.contract_files where id = '${reg.body.id}'`)) === realSha, `${swap.status}`);
const rename = await rest(S.token, "PATCH", `/rest/v1/contract_files?id=eq.${reg.body.id}`, { name: "Renamed letter" }, { Prefer: "return=representation" });
check("PostgREST: renaming (an allowed column) still works for the admin", rename.status === 200 && rename.body?.[0]?.name === "Renamed letter", `${rename.status}`);
const arch = await call(S.token, "DELETE", `/pipeline/contracts/${reg.body.id}`);
check("API: archiving still works", arch.status === 200 && arch.body.archivedAt, `${arch.status}`);

// ---- Another counselor: still can't register into someone else's practice ---------------------------------
const O = await user("c3-other");
const up2 = await upload(S, Buffer.concat([pdfBytes, Buffer.from(`% second ${tag}\n`)]));
const cross = await call(O.token, "POST", "/pipeline/contracts", { path: up2.u.body.path, name: "Theirs" });
check("API: another practice can't register our object (400) and no row is written", cross.status === 400 && (await count(up2.u.body.path)) === 0, `${cross.status}`);
const crossRest = await rest(O.token, "POST", "/rest/v1/contract_files", {
  counselor_id: S.id, practice_id: S.id, name: "Theirs", storage_path: up2.u.body.path, mime: "application/pdf", size_bytes: 10, sha256: fakeSha, created_by: O.id,
}, { Prefer: "return=minimal" });
check("PostgREST: another counselor can't insert one either", (crossRest.status === 401 || crossRest.status === 403) && (await count(up2.u.body.path)) === 0, `${crossRest.status}`);
