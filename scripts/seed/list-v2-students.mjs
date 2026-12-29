// List builder v2: a test practice with 8 fake students of different profiles, for trying Build College Lists by hand.
// Nothing here is a real student. The same 8 profiles, every run.
//
// LOCAL (the default; refuses anything that isn't this machine, scripts/seed/local-only.mjs, no override):
//
//   SUPABASE_URL=http://127.0.0.1:54321 SUPABASE_ANON_KEY=... SUPABASE_SERVICE_ROLE_KEY=... \
//   DB_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres npm run seed:list-v2
//
//   Creates an approved counselor with profiles.list_match_v2 = true, a firm they own ("List v2 Test Firm"), and the 8
//   students on their roster: academics (unweighted GPA, SAT), intended majors, home state and the ordinary list
//   answers (student_list_preferences), and for some the private answers (student_list_private_answers: income range,
//   support services). Prints the counselor's sign-in (LIST_V2_COUNSELOR_EMAIL / _PASSWORD) on stdout. Run the API
//   with LIST_MATCH_ENABLED=true (against the LOCAL stack) and open Build College Lists for any of the students.
//   Needs the local stack's migrations applied (20261222000003 for the answers tables, 20261222000005 for the flag).
//
// PRODUCTION, LATER, BY A PERSON (Claude never runs this against production):
//
//   node scripts/seed/list-v2-students.mjs --print-sql --counselor-id <an approved test counselor's profile id>
//
//   prints one SQL transaction and connects to nothing. A person reviews it and runs it in the Supabase SQL editor of
//   the production project. It puts the same 8 students on that counselor's roster (passwordless accounts with
//   @test.local addresses: they can't sign in and no email is sent to them) and turns list_match_v2 on for that counselor
//   only. Use a dedicated test counselor, never a real practice's account. `--print-cleanup-sql` prints the statement
//   that removes every student this script made (they cascade from auth.users).
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";

/**
 * The 8 students. `answers` is what the phase 3 form will store in student_list_preferences.answers (ordinary answers
 * only); `income` and `support` go to student_list_private_answers (null income = the student didn't say).
 */
export const LIST_V2_STUDENTS = [
  { key: "stem", name: "Avery Strongfield", grad: "2027", majors: ["Computer Science", "Mathematics"], gpa: 3.97, sat: 1550, state: "MA", income: "110k+", support: [], answers: { region: "any" } },
  { key: "average", name: "Jordan Midvale", grad: "2027", majors: ["Psychology"], gpa: 3.4, sat: 1180, state: "OH", income: "75-110k", support: [], answers: { size: ["Medium", "Large"] } },
  { key: "firstgen", name: "Priya Newpath", grad: "2027", majors: ["Biology"], gpa: 3.75, sat: 1290, state: "GA", income: "0-30k", support: ["first_gen", "tutoring"], answers: { aid: "Limited" } },
  { key: "testopt", name: "Mateo Nosat", grad: "2028", majors: ["Business"], gpa: 3.8, sat: null, state: "TX", income: "48-75k", support: [], answers: { testOptional: "Yes" } },
  { key: "undecided", name: "Sofia Openmind", grad: "2028", majors: [], gpa: 3.6, sat: 1350, state: "IL", income: null, support: [], answers: {} },
  { key: "artsy", name: "Kenji Brushwood", grad: "2027", majors: ["Studio Art", "Theatre"], gpa: 3.7, sat: 1280, state: "OR", income: null, support: ["mental_health"], answers: { size: ["Small"], setting: ["College town", "Rural"] } },
  { key: "athlete", name: "Amara Fastbreak", grad: "2028", majors: ["Kinesiology"], gpa: 3.3, sat: 1150, state: "FL", income: "48-75k", support: [], answers: { size: ["Large", "Very large"] } },
  { key: "budget", name: "Liam Thriftwood", grad: "2027", majors: ["Nursing"], gpa: 3.5, sat: 1250, state: "CA", income: "30-48k", support: ["first_gen"], answers: { budgetMax: 15000 } },
];

const EMAIL_PREFIX = "list-v2-seed-";
const q = (s) => String(s).replace(/'/g, "''");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One transaction: the 8 students on `counselorId`'s roster, with their records, and the counselor's v2 flag on. */
export function studentsSql(counselorId, tag) {
  if (!UUID.test(counselorId)) throw new Error("--counselor-id must be a profile id (a uuid)");
  if (!/^[a-z0-9]+$/.test(tag)) throw new Error("bad tag");
  const rows = LIST_V2_STUDENTS.map(
    (s) =>
      `('${q(s.key)}', '${EMAIL_PREFIX}${q(s.key)}-${tag}@test.local', '${q(s.name)}', '${s.grad}', '${q(JSON.stringify(s.majors))}'::jsonb, ` +
      `${s.gpa}, ${s.sat ?? "null"}, '${s.state}', ${s.income ? `'${q(s.income)}'` : "null"}, ` +
      `array[${s.support.map((x) => `'${q(x)}'`).join(",")}]::text[], '${q(JSON.stringify(s.answers))}'::jsonb)`
  );
  return `-- List builder v2 test students (scripts/seed/list-v2-students.mjs), tag ${tag}. Fake people only.
begin;

create temporary table list_v2_seed (key text, email text, full_name text, grad_year text, majors jsonb, gpa numeric, sat int,
  home_state text, income text, support text[], answers jsonb) on commit drop;
insert into list_v2_seed values
  ${rows.join(",\n  ")};

-- The counselor must exist and be approved; stop here otherwise.
do $$ begin
  if not exists (select 1 from public.profiles where id = '${counselorId}' and role = 'counselor' and counselor_approved_at is not null) then
    raise exception 'profile ${counselorId} is not an approved counselor';
  end if;
end $$;

-- Passwordless accounts (they can't sign in); the signup trigger makes their profiles.
-- The four token columns are '' (not NULL): Supabase Auth can fail to read a user row where they are NULL.
insert into auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change)
select gen_random_uuid(), '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', s.email, '', now(),
  jsonb_build_object('full_name', s.full_name, 'role', 'student'), now(), now(), '', '', '', ''
from list_v2_seed s;

update public.profiles p set counselor_id = '${counselorId}', role = 'student', role_confirmed = true, onboarding_complete = true,
  grad_year = s.grad_year, profile = coalesce(p.profile, '{}'::jsonb) || jsonb_build_object('intendedMajors', s.majors)
from list_v2_seed s join auth.users u on u.email = s.email
where p.id = u.id;

insert into public.student_academics (student_id, gpa_unweighted, gpa_scale, test_status, sat_superscore)
select u.id, s.gpa, '4.0', case when s.sat is null then 'test-optional' else 'taken' end, s.sat
from list_v2_seed s join auth.users u on u.email = s.email;

insert into public.student_list_preferences (student_id, home_state, answers)
select u.id, s.home_state, s.answers from list_v2_seed s join auth.users u on u.email = s.email;

-- PRIVATE answers (student and primary counselor only). Rows only for students who answered something.
insert into public.student_list_private_answers (student_id, income_band, support_services)
select u.id, s.income, s.support from list_v2_seed s join auth.users u on u.email = s.email
where s.income is not null or cardinality(s.support) > 0;

-- List builder v2 for this counselor only (still needs LIST_MATCH_ENABLED=true on the API).
update public.profiles set list_match_v2 = true where id = '${counselorId}';

commit;
`;
}

export const cleanupSql = () =>
  `-- Removes every student scripts/seed/list-v2-students.mjs made (profiles and records cascade). The counselor's flag stays.
delete from auth.users where email like '${EMAIL_PREFIX}%@test.local';
`;

async function seedLocal() {
  // e2e-stack refuses anything but this machine when it loads (assertLocalStack), before any write.
  const { createPersona, seedFirm, sql } = await import("./e2e-stack.mjs");
  const tag = `${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;
  const counselor = await createPersona({ tag: `listv2-${tag}`, fullName: "List V2 Test Counselor" });
  await seedFirm(counselor, "List v2 Test Firm");
  sql(studentsSql(counselor.id, tag));
  const n = sql(`select count(*) from public.profiles where counselor_id = '${counselor.id}'`);
  console.error(`[seed] list v2: ${n} students on ${counselor.email}, list_match_v2 on`);
  console.log(`LIST_V2_COUNSELOR_EMAIL=${counselor.email}`);
  console.log(`LIST_V2_COUNSELOR_PASSWORD=${counselor.password}`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--print-cleanup-sql")) return void process.stdout.write(cleanupSql());
  if (args.includes("--print-sql")) {
    const id = args[args.indexOf("--counselor-id") + 1];
    if (!args.includes("--counselor-id") || !id) throw new Error("--print-sql needs --counselor-id <uuid>");
    return void process.stdout.write(studentsSql(id, `${Date.now().toString(36)}${randomBytes(2).toString("hex")}`));
  }
  await seedLocal();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err) => {
    console.error(`[seed] failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
