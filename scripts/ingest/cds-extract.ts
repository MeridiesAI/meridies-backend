/**
 * Common Data Set, step 1 of 3: read each college's CDS into a REVIEW FILE. Writes nothing to the database.
 * (List builder v2 phase 4; src/lib/cds/. Step 2 is a person checking the file; step 3 is scripts/ingest/cds-import.ts.)
 *
 *   npx tsx scripts/ingest/cds-extract.ts --out ~/cds-review.csv                    every college with a link
 *   npx tsx scripts/ingest/cds-extract.ts --unitid 166027,130794 --out ~/cds.csv    only these (IPEDS unitids)
 *   npx tsx scripts/ingest/cds-extract.ts --file ./harvard-cds.pdf --unitid 166027 --cds-year 2024-2025 \
 *       --url https://... --out ~/cds.csv                                          a file you downloaded yourself
 *   add --links <csv>   another links file (default scripts/ingest/data/cds-links.csv)
 *   add --no-ai         spreadsheets only: a PDF is listed as skipped, no model call
 *
 * Spreadsheets (.xlsx) are read directly, no model. PDFs: text is extracted in process, then ONE Haiku call per college
 * (FAST_MODEL, the "college-features" system budget, an ai_runs row) fills the fixed template, and every number it
 * gives is kept only if it appears verbatim in the PDF's text (src/lib/cds/cdsPdf.ts). PDFs need ANTHROPIC_API_KEY;
 * the budget and ai_runs row need SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY (without them the budget is kept in memory
 * and no ai_runs row is written). Downloads: one at a time, https only, 25 MB at most each.
 *
 * ALWAYS set DOTENV_CONFIG_PATH (src/env.ts otherwise loads .env, which is PRODUCTION). src/env.ts also requires
 * SUPABASE_URL and SUPABASE_ANON_KEY, so the file needs: ANTHROPIC_API_KEY=..., SUPABASE_URL=http://127.0.0.1:54321
 * and SUPABASE_ANON_KEY=<local anon key from `supabase status`>.
 *
 * Every row of the output is `pending` (or `missing`). Open it in a spreadsheet, compare each value with the college's
 * CDS (`quote` says where it came from), set status to ok or drop, type in any missing value you can read (status ok),
 * then run cds-import.ts with --dry-run.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { FAST_MODEL, runSystemStructured } from "../../src/lib/anthropic.js";
import { cdsYearToFall } from "../../src/lib/cds/cdsFields.js";
import { parseCdsLinks, sniffCdsFile, type CdsLink } from "../../src/lib/cds/cdsLinks.js";
import { extractFromText, type CdsAsk } from "../../src/lib/cds/cdsPdf.js";
import { reviewRows, toReviewCsv, type ReviewRow } from "../../src/lib/cds/cdsReview.js";
import { extractFromSheets, readCdsWorkbook, type Extracted } from "../../src/lib/cds/cdsXlsx.js";
import { extractInThisThread } from "../../src/lib/pdfText.extract.js";

const args = process.argv.slice(2);
const value = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const usage = "Usage: npx tsx scripts/ingest/cds-extract.ts --out <review.csv> [--unitid a,b] [--links <csv>] [--no-ai] [--file <path> --unitid <id> --cds-year 2024-2025 --url <https>]";
const known = new Set(["--out", "--unitid", "--links", "--no-ai", "--file", "--cds-year", "--url"]);
for (let i = 0; i < args.length; i++) {
  if (!known.has(args[i]!)) {
    console.error(`Unknown argument: ${args[i]}\n${usage}`);
    process.exit(1);
  }
  if (args[i] !== "--no-ai") i++;
}
const out = value("out");
if (!out) {
  console.error(`--out is required.\n${usage}`);
  process.exit(1);
}
const noAi = args.includes("--no-ai");
const unitids = value("unitid")?.split(",").map((s) => Number(s.trim()));
if (unitids?.some((u) => !Number.isInteger(u) || u <= 0)) {
  console.error("--unitid takes IPEDS unitids, comma-separated.");
  process.exit(1);
}

const MAX_BYTES = 25 * 1024 * 1024;
const log = { warn: (o: unknown, m?: string) => console.warn(m ?? "", o), error: (o: unknown, m?: string) => console.error(m ?? "", o) };

const ask: CdsAsk = (o) =>
  runSystemStructured({ job: "college-features", module: "college-features", model: FAST_MODEL, system: o.system, prompt: o.prompt, schema: o.schema, toolName: o.toolName, maxTokens: o.maxTokens, log });

async function download(url: string): Promise<Uint8Array> {
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(60_000), headers: { "user-agent": "Mozilla/5.0 (compatible; college-data-review)" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (!res.url.startsWith("https://")) throw new Error("redirected off https");
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > MAX_BYTES) throw new Error("over 25 MB");
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > MAX_BYTES) throw new Error("over 25 MB");
  return buf;
}

async function extract(bytes: Uint8Array): Promise<{ found: Extracted[]; note: string }> {
  const kind = sniffCdsFile(bytes);
  if (kind === "xlsx") {
    const found = extractFromSheets(await readCdsWorkbook(bytes));
    return { found, note: `xlsx, ${found.length} fields` };
  }
  if (kind === "pdf") {
    if (noAi) return { found: [], note: "pdf skipped (--no-ai)" };
    const { text, pages } = await extractInThisThread(bytes, 150, 400_000);
    const { kept, dropped } = await extractFromText(text, ask);
    const why = dropped.length ? `; dropped ${dropped.map((d) => `${d.field} (${d.reason})`).join(", ")}` : "";
    return { found: kept, note: `pdf ${pages} pages, ${kept.length} fields verified${why}` };
  }
  return { found: [], note: "not a PDF or XLSX file (is the link a web page?)" };
}

const jobs: { link: CdsLink; bytes?: Uint8Array }[] = [];
const file = value("file");
if (file) {
  const cdsYear = value("cds-year") ?? "";
  const url = value("url") ?? "";
  if (!unitids || unitids.length !== 1 || cdsYearToFall(cdsYear) == null || !/^https:\/\//.test(url)) {
    console.error(`--file needs exactly one --unitid, --cds-year like 2024-2025 and the https --url it came from.\n${usage}`);
    process.exit(1);
  }
  jobs.push({ link: { unitid: unitids[0]!, name: "", cdsYear, url, sourcePage: "", checkedOn: "", notes: "" }, bytes: new Uint8Array(readFileSync(resolve(file))) });
} else {
  const linksPath = value("links") ?? "scripts/ingest/data/cds-links.csv";
  const { links, errors } = parseCdsLinks(readFileSync(linksPath, "utf8"));
  if (errors.length) {
    console.error(`${linksPath} has errors:\n${errors.join("\n")}`);
    process.exit(1);
  }
  for (const link of links) if (link.url && (!unitids || unitids.includes(link.unitid))) jobs.push({ link });
}

const rows: ReviewRow[] = [];
let failed = 0;
for (const { link, bytes } of jobs) {
  try {
    const { found, note } = await extract(bytes ?? (await download(link.url)));
    rows.push(...reviewRows(link.unitid, link.cdsYear, link.url, found));
    console.log(`${link.unitid} ${link.name || ""} ${link.cdsYear}: ${note}`);
  } catch (err) {
    failed++;
    console.error(`${link.unitid} ${link.name || ""}: failed (${err instanceof Error ? err.message : "unknown"})`);
  }
}
writeFileSync(resolve(out), toReviewCsv(rows));
console.log(`\nWrote ${rows.length} rows for ${jobs.length - failed} college(s) to ${resolve(out)}${failed ? ` (${failed} failed)` : ""}. Review it, then: npx tsx scripts/ingest/cds-import.ts --file ${out} --dry-run`);
process.exit(0);
