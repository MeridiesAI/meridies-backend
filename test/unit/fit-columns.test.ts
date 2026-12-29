import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  attachHidden,
  CLIENT_COLUMN_LIST,
  CLIENT_COLUMNS,
  FIT_TABLES,
  HIDDEN_COLUMNS,
  hiddenFiller,
} from "../../src/lib/fitColumns.js";

// The list tables' band columns are served by the API only (20261230100001, lib/fitColumns.ts). These tests hold the
// three things that keep it working: the column lists match the migration's grants, the put-back reads only the rows
// it is handed (and fails closed), and no caller-client read of those tables asks for `*` or a hidden column.

const here = fileURLToPath(new URL(".", import.meta.url));
const root = join(here, "..", "..");
const MIGRATION = readFileSync(join(root, "supabase/migrations/20261230100001_list_fit_api_only.sql"), "utf8");
const log = { warnings: [] as unknown[], warn(obj: unknown) { this.warnings.push(obj); } };

type Call = { table: string; columns: string; ids: unknown };
function fakeSvc(rows: Record<string, Record<string, unknown>[]>, fail = false) {
  const calls: Call[] = [];
  return {
    calls,
    from(table: string) {
      return {
        select(columns: string) {
          return {
            in(_col: string, ids: string[]) {
              calls.push({ table, columns, ids });
              if (fail) return Promise.resolve({ data: null, error: { code: "57014" } });
              return Promise.resolve({ data: (rows[table] ?? []).filter((r) => ids.includes(String(r.id))), error: null });
            },
          };
        },
      };
    },
  };
}

test("each table's client columns are exactly the migration's column grant, and never a hidden column", () => {
  for (const table of FIT_TABLES) {
    const m = MIGRATION.match(new RegExp(`grant select \\(([^)]*)\\) on public\\.${table} to authenticated`));
    assert.ok(m, `the migration grants columns on ${table}`);
    const granted = m[1]!.split(",").map((c) => c.trim()).filter(Boolean);
    assert.deepEqual(granted, [...CLIENT_COLUMN_LIST[table]], table);
    for (const h of HIDDEN_COLUMNS[table]) assert.ok(!granted.includes(h), `${table}.${h} is not granted`);
    assert.match(MIGRATION, new RegExp(`revoke select on public\\.${table} from anon, authenticated;`));
  }
});

test("attachHidden puts the stored fit back by row id, one read per table", async () => {
  const svc = fakeSvc({ student_colleges: [{ id: "a", fit: "reach" }, { id: "b", fit: "likely" }, { id: "z", fit: "target" }] });
  const out = await attachHidden(svc, "student_colleges", [{ id: "a", name: "A" }, { id: "b", name: "B" }, { id: "c", name: "C" }], log);
  assert.deepEqual(out, [{ id: "a", name: "A", fit: "reach" }, { id: "b", name: "B", fit: "likely" }, { id: "c", name: "C", fit: null }]);
  assert.equal(svc.calls.length, 1);
  assert.deepEqual(svc.calls[0], { table: "student_colleges", columns: "id, fit", ids: ["a", "b", "c"] });
});

test("attachHidden reads only the ids it was handed (a row RLS hid is never asked for)", async () => {
  const svc = fakeSvc({ student_college_fit: [{ id: "x", fit: "reach", admit_probability: 0.2, admit_prob_school: null, admit_prob_region: 0.3 }] });
  const out = await attachHidden(svc, "student_college_fit", [{ id: "x" }], log);
  assert.deepEqual(out, [{ id: "x", fit: "reach", admit_probability: 0.2, admit_prob_school: null, admit_prob_region: 0.3 }]);
  assert.deepEqual(svc.calls[0]!.ids, ["x"]);
  assert.equal(svc.calls[0]!.columns, "id, fit, admit_probability, admit_prob_school, admit_prob_region");
});

test("hide: every hidden column null and nothing is read", async () => {
  const svc = fakeSvc({ student_colleges: [{ id: "a", fit: "reach" }] });
  const out = await attachHidden(svc, "student_colleges", [{ id: "a", fit: "reach", name: "A" }], log, true);
  assert.deepEqual(out, [{ id: "a", fit: null, name: "A" }]);
  assert.equal(svc.calls.length, 0);
});

test("a failed read or no service client leaves fit null (fail closed) and logs a code only", async () => {
  log.warnings.length = 0;
  const out = await attachHidden(fakeSvc({}, true), "student_colleges", [{ id: "a" }], log);
  assert.deepEqual(out, [{ id: "a", fit: null }]);
  assert.deepEqual(log.warnings, [{ code: "57014", table: "student_colleges" }]);
  assert.deepEqual(await attachHidden(null, "student_colleges", [{ id: "a" }], log), [{ id: "a", fit: null }]);
});

test("long lists are read in batches", async () => {
  const rows = Array.from({ length: 320 }, (_, i) => ({ id: `r${i}`, fit: "target" }));
  const svc = fakeSvc({ student_colleges: rows });
  const out = await attachHidden(svc, "student_colleges", rows.map(({ id }) => ({ id })), log);
  assert.equal(svc.calls.length, 3);
  assert.ok(out.every((r) => r.fit === "target"));
});

test("hiddenFiller: a counselor gets stored tags without any labels read", async () => {
  const svc = fakeSvc({ student_colleges: [{ id: "a", fit: "reach" }] });
  const fill = await hiddenFiller(svc as never, "counselor", "student-1", log);
  assert.deepEqual(await fill("student_colleges", [{ id: "a" }]), [{ id: "a", fit: "reach" }]);
  assert.ok(svc.calls.every((c) => c.table === "student_colleges"), "no profiles read for a counselor");
});

test("hiddenFiller: a student with LIST_MATCH_ENABLED off (v1) gets stored tags", async () => {
  const prev = process.env.LIST_MATCH_ENABLED;
  delete process.env.LIST_MATCH_ENABLED;
  try {
    const svc = fakeSvc({ student_colleges: [{ id: "a", fit: "likely" }] });
    const fill = await hiddenFiller(svc as never, "student", "student-1", log);
    assert.deepEqual(await fill("student_colleges", [{ id: "a" }]), [{ id: "a", fit: "likely" }]);
  } finally {
    if (prev !== undefined) process.env.LIST_MATCH_ENABLED = prev;
  }
});

// ---- Static guard: no caller-client read of these tables asks for `*` or a hidden column ----

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sourceFiles(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []
  );
}

/** The argument of the first `.select(` within the same statement after a `.from("<table>")`. */
function selectsAfterFrom(text: string, table: string): { at: number; arg: string | null }[] {
  const out: { at: number; arg: string | null }[] = [];
  const re = new RegExp(`\\.from\\(\\s*"${table}"\\s*\\)`, "g");
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const rest = text.slice(m.index, m.index + 600);
    const end = rest.search(/;\s*\n|\),\s*\n\s*(?:request\.db|db|svc)\b/);
    const stmt = end === -1 ? rest : rest.slice(0, end + 1);
    const sel = stmt.match(/\.select\(([^)]*)\)/);
    out.push({ at: m.index, arg: sel ? sel[1]!.trim() : null });
  }
  return out;
}

test("no source file reads a fit table with select('*'), select(), or a hidden column name (fitColumns.ts aside)", () => {
  const problems: string[] = [];
  for (const file of sourceFiles(join(root, "src"))) {
    const rel = relative(root, file);
    if (rel.endsWith("lib/fitColumns.ts")) continue;
    const text = readFileSync(file, "utf8");
    for (const table of FIT_TABLES) {
      for (const { at, arg } of selectsAfterFrom(text, table)) {
        if (arg === null) continue; // a write without a returned row
        const line = text.slice(0, at).split("\n").length;
        if (arg === "" || /^["'`]\*/.test(arg)) problems.push(`${rel}:${line} ${table} select(${arg})`);
        const literal = arg.match(/^["'`]([^"'`]*)["'`]/)?.[1];
        if (literal && HIDDEN_COLUMNS[table].some((h) => new RegExp(`(^|[\\s,(])${h}([\\s,)]|$)`).test(literal))) {
          problems.push(`${rel}:${line} ${table} select(${arg}) names a hidden column`);
        }
      }
      // An embedded read of the table must name its columns (ofStudent's default is `*`).
      const embed = new RegExp(`ofStudent\\(\\s*"[^"]+",\\s*"${table}"\\s*\\)`, "g");
      for (let m = embed.exec(text); m; m = embed.exec(text)) {
        problems.push(`${rel}:${text.slice(0, m.index).split("\n").length} ofStudent(..., "${table}") without columns`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test("the generic collection route for student_colleges names its columns and puts fit back", () => {
  const records = readFileSync(join(root, "src/routes/records.ts"), "utf8");
  const block = records.slice(records.indexOf('path: "student-colleges"'), records.indexOf('path: "notes"'));
  assert.match(block, /columns: CLIENT_COLUMNS\.student_colleges/);
  assert.match(block, /withRows:/);
});

test("the data export reads fit tables with their client columns", () => {
  const account = readFileSync(join(root, "src/routes/account.ts"), "utf8");
  assert.match(account, /isFitTable\(t\) \? CLIENT_COLUMNS\[t\] : "\*"/);
  assert.ok(CLIENT_COLUMNS.student_colleges.split(", ").includes("id"));
});
