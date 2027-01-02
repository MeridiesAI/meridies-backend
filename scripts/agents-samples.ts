// Five made-up students through the Follow-up agent's own rules: the standard wording always, and with --ai the same five
// written by the candidate models, with measured tokens, cost and whether each passed the checks. Local stack only.
//
//   npm run agents:samples                 (no AI call)
//   npm run agents:samples -- --ai         (real calls: needs ANTHROPIC_API_KEY; stops at --max <usd>, default 1)
//   npm run agents:samples -- --ai --models claude-haiku-5-5,claude-haiku-4-5
import { findIssues, standardText, parentIssues, subjectFor, wrapBody, type StudentFacts } from "../src/lib/agents/followUpRules.js";
import { aiFailure, claudeWriter, FOLLOW_UP_MODEL, type WriteInput } from "../src/lib/agents/followUpWriter.js";
import { usageUsd } from "../src/lib/aiBudget.js";
import { isLocalUrl } from "./seed/local-only.mjs";

const arg = (name: string) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const NOW = new Date("2027-01-08T07:30:00Z");
const ZONE = "America/New_York";
const task = (id: string, title: string, due: string | null, kind = "custom") =>
  ({ id, title, kind, status: "not-started", due_date: due, source: "counselor", visible_to_student: true, created_at: "2026-12-10T00:00:00Z", student_college_id: null });
const college = (id: string, name: string, deadline: string) => ({ id, name, deadline, custom_deadline: null, status: "in-progress" });
const student = (fullName: string, o: Partial<StudentFacts>): StudentFacts => ({
  id: "00000000-0000-4000-8000-000000000001", fullName, email: "made-up@agents-seed.test", createdAt: "2026-09-01T00:00:00Z",
  lastActiveAt: "2027-01-07T12:00:00Z", lastEventAt: null, tasks: [], colleges: [], handedIn: new Set(), ...o,
});
const liam = student("Liam O'Connor", { tasks: [task("3", "Ask Ms. Hart for a recommendation", "2027-01-02"), task("4", "Finish your activities list", "2027-01-06")], colleges: [college("c2", "University of Vermont", "2027-01-15")] });
const PEOPLE: [StudentFacts, "student" | "parents"][] = [
  [student("Maya Chen", { tasks: [task("1", "Request your transcript", "2027-01-04"), task("2", "Pick a spring test date", "2027-01-10")] }), "student"],
  [student("Noah Patel", { colleges: [college("c1", "Boston University", "2027-01-17")], lastActiveAt: "2026-12-19T12:00:00Z" }), "student"],
  [student("Sofia Alvarez", { tasks: [task("5", "Junior year report card", null, "document")] }), "student"],
  [liam, "student"],
  [liam, "parents"],
];
const inputs: WriteInput[] = PEOPLE.map(([f, audience]) => {
  const open = findIssues(f, NOW, ZONE);
  return {
    counselorId: "00000000-0000-4000-8000-0000000000aa", studentId: f.id, studentFirst: f.fullName!.split(" ")[0]!, audience,
    issues: audience === "parents" ? parentIssues(open, { tasks: true, colleges: true, essays: true }) : open,
  };
});
const show = (label: string, i: WriteInput, text: string) =>
  console.log(`--- ${label}: ${i.studentFirst}, to the ${i.audience}\nSubject: ${subjectFor(i.audience, i.issues, i.studentFirst)}\n\n${wrapBody(i.audience, text, i.studentFirst, "Dana Reyes")}\n`);

for (const i of inputs) show("STANDARD WORDING (built by code, not AI)", i, standardText(i.audience, i.issues, i.studentFirst));

if (process.argv.includes("--ai")) {
  if (!isLocalUrl(process.env.SUPABASE_URL)) throw new Error("Refusing to run: SUPABASE_URL isn't a local stack.");
  const max = Number(arg("--max") ?? 1);
  if (!(max > 0 && max <= 2.5)) throw new Error("--max is between 0 and 2.50");
  const quiet = { info() {}, warn() {}, error() {} };
  let spent = 0;
  models: for (const model of (arg("--models") ?? `${FOLLOW_UP_MODEL},claude-haiku-4-5,claude-sonnet-5-5`).split(",")) {
    const sum = { input: 0, output: 0, usd: 0, passed: 0, asked: 0 };
    const write = claudeWriter(quiet, max, model);
    for (const i of inputs) {
      if (spent >= max) { console.log(`Stopped at the $${max} limit.`); break models; }
      try {
        sum.asked += 1;
        const w = await write(i);
        const usd = (await usageUsd(model, { input: w.usage.inputTokens, output: w.usage.outputTokens }, quiet)) ?? 0;
        sum.input += w.usage.inputTokens; sum.output += w.usage.outputTokens; sum.usd += usd; spent += usd;
        if (w.text) { sum.passed += 1; show(`AI, ${model} (${w.usage.inputTokens} in, ${w.usage.outputTokens} out)`, i, w.text); }
        else console.log(`--- ${model}: ${i.studentFirst}, to the ${i.audience}: refused by the checks (${w.rejected})\n`);
      } catch (err) {
        const why = aiFailure(err);
        console.log(`--- ${model}: no answer (${why === "refused" ? "the key was refused" : why === "cap" ? "the limit was reached" : "the service was busy"})\n`);
        if (why !== "busy") break models;
      }
    }
    const n = Math.max(1, sum.asked);
    console.log(`MEASURED ${model}: ${sum.passed} of ${sum.asked} passed the checks; average ${Math.round(sum.input / n)} tokens in, ${Math.round(sum.output / n)} out, $${(sum.usd / n).toFixed(6)} a message.\n`);
  }
  console.log(`Spent $${spent.toFixed(4)}.`);
}
