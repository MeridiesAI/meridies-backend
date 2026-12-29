// Every column the API reads from match_student_links as the caller must be granted to them, or the read is refused.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { COLUMNS } from "../../src/routes/matchLinks.js";

const dir = new URL("../../supabase/migrations/", import.meta.url);
const sql = readdirSync(dir)
  .filter((f) => f.endsWith(".sql"))
  .map((f) => readFileSync(new URL(f, dir), "utf8"))
  .join("\n");
const granted = new Set(
  [...sql.matchAll(/grant select \(([^)]*)\)\s+on public\.match_student_links to authenticated/g)].flatMap((m) =>
    m[1]!.split(",").map((c) => c.trim())
  )
);

test("the caller may read every column the link routes ask for, and never the Match id", () => {
  const missing = COLUMNS.split(",").map((c) => c.trim()).filter((c) => !granted.has(c));
  assert.deepEqual(missing, []);
  assert.equal(granted.has("match_student_ref"), false);
});
