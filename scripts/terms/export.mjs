// Writes every signed copy of the Meridies terms to a folder: one file per signature, plus index.csv.
//
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... npm run terms:export [-- <folder>]
//
// The folder holds names and emails: keep it out of git and shared drives that outsiders can read.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.");
  process.exit(1);
}
const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const out = process.argv[2] ?? "terms-signatures";
await mkdir(out, { recursive: true });

// A leading =, +, - or @ would run as a formula when the sheet is opened.
const cell = (v) => `"${String(v ?? "").replace(/^([=+\-@])/, "'$1").replaceAll('"', '""')}"`;
const rows = [["signed_at", "signer_name", "signer_email", "terms_version", "sha256", "file"]];

for (let from = 0; ; ) {
  const { data, error } = await db
    .from("platform_terms_acceptances")
    .select("id, accepted_at, signer_name, signer_email, terms_version, document, document_sha256")
    .not("signer_name", "is", null)
    .order("accepted_at")
    .order("id")
    .range(from, from + 99);
  if (error) {
    console.error(error.message);
    process.exit(1);
  }
  if (data.length === 0) break;
  for (const r of data) {
    const slug = r.signer_name.replace(/[^\p{L}\p{N}]+/gu, "-").slice(0, 60);
    const file = `${r.accepted_at.slice(0, 10)}_${slug}_${r.id.slice(0, 8)}.md`;
    await writeFile(path.join(out, file), r.document);
    rows.push([r.accepted_at, r.signer_name, r.signer_email, r.terms_version, r.document_sha256, file]);
  }
  from += data.length;
}

await writeFile(path.join(out, "index.csv"), rows.map((r) => r.map(cell).join(",")).join("\n") + "\n");
console.log(`${rows.length - 1} signed copies written to ${out}/`);
