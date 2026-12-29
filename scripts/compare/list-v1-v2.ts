/**
 * Blind old-vs-new comparison sheet for list builder v2 (`npm run compare:lists`). For each student, the v1 list and the
 * v2 list, labelled "List A" / "List B" by a seeded coin flip, side by side for a counselor to judge, plus a separate
 * answer key. No HTTP, no model call, nothing written to the database.
 *
 *   npm run compare:lists -- --offline
 *       the 20 eval personas over the synthetic schools (no database at all): a demo
 *   npm run compare:lists -- --student <id> [--student <id> ...]
 *   npm run compare:lists -- --counselor <id> [--max 60]
 *       real students from the database SUPABASE_URL names: LOCAL only, unless --i-know-target=<host>
 *
 * Options:
 *   --out <dir>              where to write (default list-compare/<UTC date-time>, git-ignored)
 *   --seed <text>            the A/B salt; the same salt reproduces the same labels (default: random, written to the key)
 *   --sizes matched|as-shown matched (default): both lists show min(v1, v2) schools per band, so the count can't give
 *                            the answer away; as-shown: exactly what the route shows (v1 4 a band, v2 the 4/5/4 quotas)
 *   --v1-match               v1 ordered by list matching (as users see it with LIST_MATCH_ENABLED on); default plain v1
 *   --embeddings             run the in-process gte-small model for opportunity scores (default off: none on either side)
 *   --i-know-target=<host>   allow a non-local database (a PERSON's step; also COMPARE_TARGET_HOST=<host>)
 *
 * Output: <out>/sheet/sheet.html and sheet.csv (share these: a short code, first name + last initial, school names and
 * bands, blank answer columns) and <out>/answer-key/answer-key.json and .csv (keep these: A/B -> v1/v2, the salt, the
 * student keys). Private answers (income range, support services) are never written: the sheet holds names and bands only.
 *
 * Database runs load .env from the current folder (src/env.ts), which in the main checkout is PRODUCTION: the target host
 * is printed first and anything but localhost is refused without --i-know-target naming it. Use
 * DOTENV_CONFIG_PATH=<file> or set SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY yourself. Needs the service role key.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const USAGE =
  "Usage: npm run compare:lists -- (--offline | --student <id> ... | --counselor <id> [--max N]) " +
  "[--out <dir>] [--seed <text>] [--sizes matched|as-shown] [--v1-match] [--embeddings] [--i-know-target=<host>]";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type CliArgs = {
  offline: boolean;
  students: string[];
  counselor: string | null;
  max: number;
  out: string | null;
  seed: string | null;
  sizes: "matched" | "as-shown";
  v1Match: boolean;
  embeddings: boolean;
  named: string | null;
};

export function parseArgs(argv: readonly string[], envHost?: string): CliArgs {
  const a: CliArgs = { offline: false, students: [], counselor: null, max: 60, out: null, seed: null, sizes: "matched", v1Match: false, embeddings: false, named: envHost?.trim() || null };
  const value = (i: number, flag: string) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const f = argv[i]!;
    if (f === "--offline") a.offline = true;
    else if (f === "--v1-match") a.v1Match = true;
    else if (f === "--embeddings") a.embeddings = true;
    else if (f.startsWith("--i-know-target=")) a.named = f.slice("--i-know-target=".length).trim() || null;
    else if (f === "--student") a.students.push(value(i++, f));
    else if (f === "--counselor") a.counselor = value(i++, f);
    else if (f === "--max") a.max = Number(value(i++, f));
    else if (f === "--out") a.out = value(i++, f);
    else if (f === "--seed") a.seed = value(i++, f);
    else if (f === "--sizes") {
      const v = value(i++, f);
      if (v !== "matched" && v !== "as-shown") throw new Error("--sizes is matched or as-shown");
      a.sizes = v;
    } else throw new Error(`Unknown argument: ${f}`);
  }
  const sources = [a.offline, a.students.length > 0, a.counselor !== null].filter(Boolean).length;
  if (sources !== 1) throw new Error("Pick exactly one of --offline, --student, --counselor");
  for (const id of [...a.students, ...(a.counselor ? [a.counselor] : [])]) if (!UUID.test(id)) throw new Error("A student or counselor id must be a uuid");
  if (!Number.isInteger(a.max) || a.max < 1 || a.max > 500) throw new Error("--max is 1-500");
  if (a.offline && (a.v1Match || a.embeddings)) throw new Error("--v1-match and --embeddings need a database run");
  if (a.seed !== null && !a.seed.trim()) throw new Error("--seed can't be blank");
  return a;
}

async function main(): Promise<void> {
  let args: CliArgs;
  try {
    args = parseArgs(process.argv.slice(2), process.env.COMPARE_TARGET_HOST);
  } catch (err) {
    console.error(`${err instanceof Error ? err.message : String(err)}\n${USAGE}`);
    process.exit(1);
  }

  if (args.offline) {
    // Like evals/list/env.ts: placeholders before anything imports src/env.ts, so no .env is ever read.
    process.env.DOTENV_CONFIG_PATH = "/nonexistent/.env";
    process.env.SUPABASE_URL = "http://127.0.0.1:54321";
    process.env.SUPABASE_ANON_KEY = "compare-offline-placeholder-0000";
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    process.env.APP_URL ??= "http://localhost:3000";
  }

  const sheetLib = await import("./sheet.js");
  const salt = args.seed ?? sheetLib.newSalt();
  let students: import("./sheet.js").StudentLists[];
  let host: string | undefined;
  let failed = 0;

  if (args.offline) {
    const { offlineStudents } = await import("./offline.js");
    students = offlineStudents(args.sizes);
    console.log(`Offline: ${students.length} eval personas over the synthetic schools (no database).`);
  } else {
    const { env } = await import("../../src/env.js");
    const { checkTarget } = await import("./target.js");
    const verdict = checkTarget(env.SUPABASE_URL, args.named);
    console.log(`Target database: ${verdict.host ?? "(not a URL)"} (from SUPABASE_URL; .env in this folder is loaded automatically)`);
    if (!verdict.ok) {
      console.error(verdict.reason);
      process.exit(1);
    }
    host = verdict.host;
    const { serviceClient } = await import("../../src/lib/supabase.js");
    const svc = serviceClient();
    if (!svc) {
      console.error("SUPABASE_SERVICE_ROLE_KEY is not set.");
      process.exit(1);
    }
    const live = await import("./live.js");
    const ids = args.counselor ? await live.caseloadIds(svc, args.counselor, args.max) : [...new Set(args.students)];
    if (!ids.length) {
      console.error("No students to compare (that counselor has no students with role student).");
      process.exit(1);
    }
    console.log(`Building v1 and v2 lists for ${ids.length} student(s)${args.v1Match ? " (v1 with list matching)" : ""}${args.embeddings ? " (with embeddings)" : ""}...`);
    ({ students, failed } = await live.liveStudents(svc, ids, { sizes: args.sizes, v1Match: args.v1Match, embeddings: args.embeddings }));
  }

  const { sheet, key } = sheetLib.blind(students, salt);
  const createdAt = new Date().toISOString();
  const out = resolve(args.out ?? join("list-compare", createdAt.replace(/[:.]/g, "-")));
  mkdirSync(join(out, "sheet"), { recursive: true });
  mkdirSync(join(out, "answer-key"), { recursive: true });
  writeFileSync(join(out, "sheet", "sheet.html"), sheetLib.sheetHtml(sheet));
  writeFileSync(join(out, "sheet", "sheet.csv"), sheetLib.sheetCsv(sheet));
  const info = { salt, source: args.offline ? ("offline-personas" as const) : ("database" as const), ...(host ? { host } : {}), sizes: args.sizes, v1Mode: args.v1Match ? ("match" as const) : ("plain" as const), createdAt };
  writeFileSync(join(out, "answer-key", "answer-key.json"), sheetLib.answerKeyJson(key, info));
  writeFileSync(join(out, "answer-key", "answer-key.csv"), sheetLib.answerKeyCsv(key));
  console.log(`Wrote ${sheet.length} student(s)${failed ? ` (${failed} skipped)` : ""}.`);
  console.log(`  Share with the counselor: ${join(out, "sheet")}`);
  console.log(`  Keep to yourself:         ${join(out, "answer-key")}`);
  console.log(`  Re-run with --seed ${salt} to get the same A/B labels.`);
}

// Run only as the script, not when a test imports parseArgs.
if (process.argv[1] && resolve(process.argv[1]).endsWith(join("scripts", "compare", "list-v1-v2.ts"))) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
