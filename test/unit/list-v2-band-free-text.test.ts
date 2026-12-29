import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";
import { env } from "../../src/env.js";
import { resetListMatchV2ForTest } from "../../src/lib/listMatchLoad.js";
import { BAND_FREE_TEXT_RULE, bandFreeTextRule, labelsHiddenFor, studentHidesFit } from "../../src/lib/listV2Labels.js";

// The band in AI-written reasons (spec decision table "Labels switch, reasons"; AGENTS.md "List builder v2: the labels
// gap in the database"). The AI routes that store a band beside a free-text reason a student can read (the board's
// recommendations `why`, the AI college lists' `note` / `strategy` / `rationale`) tell the model to keep the band out
// of that text when the student's labels are hidden, and only then (v1 and labels-shown students: no change).

const STUDENT = "11111111-1111-4111-8111-111111111111";
const COUNSELOR = "22222222-2222-4222-8222-222222222222";
const log = { warn: () => {} };
const setFlag = (v: "true" | "false") => ((env as Record<string, unknown>).LIST_MATCH_ENABLED = v);

function svc(counselor: Record<string, unknown> | null) {
  return {
    from: () => ({
      select: () => ({
        eq: (_c: string, id: string) => ({
          maybeSingle: async () => ({ data: id === STUDENT ? { counselor_id: COUNSELOR } : counselor, error: null }),
        }),
      }),
    }),
  } as never;
}
const v2 = (labels: boolean) => ({ role: "counselor", counselor_approved_at: "2026-10-01T00:00:00Z", list_match_v2: true, list_labels_for_students: labels });

beforeEach(() => {
  resetListMatchV2ForTest();
  setFlag("true");
});

test("labelsHiddenFor: hidden only for a v2 student whose counselor keeps labels hidden, whoever is asking", async () => {
  assert.equal(await labelsHiddenFor(svc(v2(false)), STUDENT, log), true);
  assert.equal(await labelsHiddenFor(svc(v2(true)), STUDENT, log), false, "labels shown");
  assert.equal(await labelsHiddenFor(svc({ ...v2(false), list_match_v2: false }), STUDENT, log), false, "v1 counselor");
  assert.equal(await labelsHiddenFor(null, STUDENT, log), false, "no service client: v1");
  setFlag("false");
  assert.equal(await labelsHiddenFor(svc(v2(false)), STUDENT, log), false, "kill switch off: v1");
});

test("studentHidesFit still asks only for a student caller", async () => {
  assert.equal(await studentHidesFit(svc(v2(false)), "student", STUDENT, log), true);
  assert.equal(await studentHidesFit(svc(v2(false)), "counselor", STUDENT, log), false);
});

test("bandFreeTextRule: the rule when hidden, nothing otherwise", () => {
  assert.equal(bandFreeTextRule(false), "");
  assert.equal(bandFreeTextRule(true), BAND_FREE_TEXT_RULE);
  for (const w of ["reach", "target", "likely", "safety", "odds", "fit field"]) assert.ok(BAND_FREE_TEXT_RULE.toLowerCase().includes(w), w);
});

test("both AI routes that store a band beside a reason add the rule for a hidden student", () => {
  const ai = readFileSync("src/routes/ai.ts", "utf8");
  const listRoute = ai.slice(ai.indexOf('"/college-list"'), ai.indexOf("// ---- Opportunity concierge"));
  assert.match(listRoute, /labelsHiddenFor\(serviceClient\(\), b\.studentId, request\.log\)/);
  assert.match(listRoute, /bandFreeTextRule\(/);
  const app = readFileSync("src/routes/applicationAi.ts", "utf8");
  const recs = app.slice(app.indexOf("Suggest schools to add to this student's college list") - 2000, app.indexOf("student_college_recommendations\").insert"));
  assert.match(recs, /labelsHiddenFor\(serviceClient\(\), studentId, request\.log\)/);
  assert.match(recs, /bandFreeTextRule\(/);
});
