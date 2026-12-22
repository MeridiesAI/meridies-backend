# List builder v2, phase 1: privacy, storage and logging — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Lay the storage, privacy rules and logging that every later v2 phase builds on, without changing any list a counselor sees today.

**Architecture:**
- Five small migrations add new tables and columns next to the existing ones. Nothing is renamed or dropped: drops come in a later PR, after the code that reads the old shape has shipped.
- A pure precedence module picks one value per attribute from per-source rows.
- A pure privacy module keeps sensitive keys out of logs and prompts.
- The impression logger starts recording attribute values, weights and a scoring version for the current v1 matching. Learning data starts accumulating now.
- A per-counselor flag decides who gets v2. It is read here, and phase 2 uses it.

**Tech Stack:** Fastify 5, TypeScript strict (ESM), Supabase Postgres + RLS, `node --test` unit tests, `test/integration/*.test.mjs` against the local stack.

**Spec:** `docs/superpowers/specs/2026-12-15-list-builder-v2.md`, especially "Changes after review (2026-12-21)", must-fix items 1, 2, 4, 5 and 6. Items 3, 7 and 8 and the smaller fixes are phase 2 (odds and scoring); the form, its routes and the data export of answers are phase 3. Each later phase gets its own plan when it starts.

## Global Constraints

- Every new table: RLS on, `revoke all ... from public, anon, authenticated`, explicit grants, and `select private.attach_approval_gate('public.<table>')` (`approval-db.test.mjs` fails without it).
- Every migration header states what it adds, who can read and write, and its **deploy order** (code first and migration first must both be safe). Nothing here goes in `REQUIRED_SCHEMA`.
- The code degrades without its migration and never answers 500 because of a missing table or column. It probes, warns once every 5 minutes, and does what it did before (the `listLearning.ts` pattern).
- Migration versions: take the next free timestamps after the newest file on `main` at build time (planned `20261222000001`–`…0005`). Check open PRs (e.g. backend #267) for clashes first.
- Never run the API or tests with the main `.env`, because it points at **production** Supabase. Unit tests: `DOTENV_CONFIG_PATH=/nonexistent/.env npm test`. Integration: local stack only.
- Sensitive keys, exactly: `incomeBand`, `income_band`, `supportServices`, `support_services`.
- Feature source types, exactly: `ipeds`, `scorecard`, `clery`, `cds`, `licensed`, `scraped`. Precedence tiers: official = `ipeds|scorecard|clery|cds` > counselor note > `licensed` > `scraped`; within a tier, higher `source_year` wins, then newer `extracted_at`.
- One PR for the whole phase, by Elvin's account workflow. Elvin merges; migrations reach prod through the Apply migrations workflow (Elvin approves).

## Review Focus

1. **A collaborator, a firm colleague or a parent tries the private answers table directly through PostgREST.** They must see 0 rows, and every write must be refused. Covered in Task 3's integration test.
2. **The impression logger gets a payload with `incomeBand` nested inside `criteria` or `attributes`.** The row must not be written: the whole run is skipped and the logger warns (no throw to the route). Covered in Task 4 and Task 5.
3. **The new migration applies while the previous build is serving.** The old build keeps writing `college_core_features` and impressions without the new columns: no errors, and new columns stay null. Covered by nullable columns and Task 5's fallback test.
4. **A college has only a `scraped` row for a feature, then an `ipeds` row arrives with an older year.** Official still wins whatever the year. Covered in Task 1's unit test.
5. **Counselor moves from a solo practice into a firm.** Their old notes stay with the solo practice id and are not shown to the firm. Covered in Task 2's integration test.

---

### Task 1: One feature row per source (must-fix 2)

**Files:**
- Create: `supabase/migrations/20261222000001_college_feature_values.sql`
- Create: `src/lib/featurePrecedence.ts`
- Modify: `src/lib/ingest/collegeFeaturesRun.ts:99-116` (mirror its `college_core_features` upsert AND its delete of cleared features into `college_feature_values`, `source_type = 'scraped'` only)
- Modify: `src/lib/listMatchLoad.ts:208-231` (`readFeatures`)
- Test: `test/unit/feature-precedence.test.ts`, `test/integration/college-feature-values.test.mjs`

**Interfaces:**
- Produces: `type SourceType = "ipeds" | "scorecard" | "clery" | "cds" | "licensed" | "scraped"`; `type FeatureRow = { collegeId: string; featureKey: string; sourceType: SourceType; sourceYear: number | null; value: number | null; extractedAt: string }`; `pickFeature(rows: FeatureRow[], counselorValue?: number | null): { value: number; sourceType: SourceType | "counselor" } | null`; `pickAll(rows: FeatureRow[]): Map<string /*collegeId*/, Record<string /*featureKey*/, number>>`. Phase 2 passes counselor values from Task 2's table.

Table `public.college_feature_values`: `college_id uuid not null references colleges on delete cascade`, `feature_key text not null` (same check as `college_core_features`), `source_type text not null check (source_type in (...six...))`, `source_year smallint check (source_year between 1990 and 2100)`, `value numeric check (null or 0..1)`, `raw numeric` (the number before 0–1 scaling; null for scraped), `quote text ≤ 2000`, `source_url text` (same check), `extracted_at timestamptz not null default now()`, **primary key (college_id, feature_key, source_type)**. Catalog read rule: `select to authenticated using (true)`, grant select to authenticated, all to service_role, approval gate. Backfill: `insert ... select college_id, feature_key, 'scraped', null, value, null, quote, source_url, extracted_at from college_core_features on conflict do nothing` (every current row came from the site crawl).

- [ ] **Step 1: Write the failing unit tests** in `test/unit/feature-precedence.test.ts`:
  - `official beats scraped whatever the year`: rows `scraped 2026 value 0.9` + `ipeds 2019 value 0.3` → `{ value: 0.3, sourceType: "ipeds" }`.
  - `newest year wins inside the official tier`: `ipeds 2022 0.4` + `cds 2024 0.6` → `0.6`.
  - `counselor note beats licensed and scraped but not official`: `scraped 0.9`, `licensed 0.8`, counselor `0.2` → `0.2`. With `scorecard 0.5` added → `0.5`.
  - `null values are skipped, never 0`: `ipeds null` + `scraped 0.7` → `0.7`. All null → `null`.
- [ ] **Step 2: Run** `DOTENV_CONFIG_PATH=/nonexistent/.env node --import tsx --import ./test/env.ts --test test/unit/feature-precedence.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `src/lib/featurePrecedence.ts` (pure, no imports beyond types).
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Write the migration** with the header (deploy order: either; before it, the reader falls back to `college_core_features`; the old build never reads the new table).
- [ ] **Step 6: Switch `readFeatures`** to read `college_feature_values` (`college_id, feature_key, source_type, source_year, value, extracted_at`) and return `pickAll(rows)`. On `42P01`/`PGRST205` (table missing), use the current `college_core_features` query; warn once every 5 minutes. Add the dual write in `collegeFeaturesRun.ts` (a failure there is logged, never fails the run).
- [ ] **Step 7: Write `test/integration/college-feature-values.test.mjs`:**
  - An approved counselor and a student can select.
  - A counselor's insert/update/delete is refused.
  - The backfill row exists for a seeded `college_core_features` row.
  - **Test named "a scrape never replaces official data":** as service role, upsert `ipeds 0.3`, then upsert `scraped 0.9` for the same college and feature. Both rows exist, and the API's list-builder answer (LIST_MATCH_ENABLED on in CI) uses 0.3.
- [ ] **Step 8: Run** `npm run typecheck`, the unit suite, then the integration file against the local stack. Expected: all PASS.
- [ ] **Step 9: Commit** `feat(list-v2): one feature row per source, precedence in code (migration 20261222000001)`.

### Task 2: Practice-private counselor notes (must-fix 1)

**Files:**
- Create: `supabase/migrations/20261222000002_college_counselor_notes.sql`
- Test: `test/integration/college-counselor-notes.test.mjs`

**Interfaces:**
- Produces: table `public.college_counselor_notes` for phase 2 (scoring reads it with `request.db`, so RLS scopes it to the caller's practice) and phase 3 (routes and UI). No route in this phase.

Copy the shape and policies of `college_accessibility_overrides` (`20261127000003`): `firm_id`, `counselor_id`, `scope_id` (the practice: `coalesce(firm_id, counselor_id)`), `college_id`, plus `note text check (length(btrim(note)) between 1 and 500)`, `tag text check (tag in ('strong_program','weak_program','great_aid','poor_aid','good_support','culture_fit','culture_mismatch','other'))`, `feature_key text null` + `value numeric null check (0..1)` (both or neither), `updated_by uuid references profiles on delete set null`, `created_at`, `updated_at` (trigger). Unique `(scope_id, college_id, tag)`. Grants and policies as the overrides table: practice members who are approved counselors read and write; nobody else. Not in the data export of any student (it isn't about a student); it is in the counselor's own export only if the overrides table is (follow that table).

- [ ] **Step 1: Write the failing integration test** with practices A (a firm with 2 counselors), B (solo), a student of A and a collaborator from B on that student:
  - "A's counselor writes a note, A's other counselor reads it."
  - **"another practice can't read them":** B's counselor, the collaborator included, selects 0 rows. Their update and delete affect 0 rows, and an insert naming A's `scope_id` is refused.
  - "a student reads 0 rows", "a parent account reads 0 rows", "a pending counselor reads 0 rows" (approval gate).
  - "a counselor who leaves a solo practice for a firm doesn't bring old notes" (Review Focus 5).
- [ ] **Step 2: Run** it on the local stack without the migration. Expected: FAIL (relation does not exist).
- [ ] **Step 3: Write the migration.** Deploy order: either; nothing reads it until phase 2.
- [ ] **Step 4: Run** the test. Expected: PASS. Run `approval-db.test.mjs` too: PASS.
- [ ] **Step 5: Commit** `feat(list-v2): practice-private counselor notes on colleges (migration 20261222000002)`.

### Task 3: Form answers, with the sensitive ones apart (must-fix 6, storage)

**Files:**
- Create: `supabase/migrations/20261222000003_student_list_answers.sql`
- Modify: `test/unit/context-allowlist.test.ts` (assert the private table is not allowed)
- Test: `test/integration/student-list-answers.test.mjs`

**Interfaces:**
- Produces, for phase 3's routes:
  - `public.student_list_preferences`: `student_id uuid primary key references profiles on delete cascade`, `answers jsonb not null check (jsonb_typeof = 'object' and octet_length ≤ 16000)`, `home_state text check (home_state ~ '^[A-Z]{2}$')`, `updated_by`, `updated_at`. Attach `private.attach_student_policies('public.student_list_preferences')`: the student, their counselor and write collaborators edit; read collaborators read.
  - `public.student_list_private_answers`: `student_id uuid primary key ...`, `income_band text check (income_band in ('0-30k','30-48k','48-75k','75-110k','110k+','prefer_not'))`, `support_services text[] check (support_services <@ array['first_gen','disability','tutoring','mental_health','career_coaching'])`, `updated_by`, `updated_at`.
- **Who reads `student_list_private_answers`:** one policy `for all to authenticated` admitting `student_id = auth.uid()` OR (`private.get_user_counselor_id(student_id) = auth.uid()` AND `private.is_counselor(auth.uid())`): the `student_learning_support` rule from `20261216000005`, plus the student. Nobody else. Not in `src/lib/context/ai-allowlist.ts`.

- [ ] **Step 1: Write the failing integration test** (student S with primary counselor P, a read collaborator C1, a write collaborator C2, a firm colleague F of P, a parent account G linked to S, another student S2):
  - "S writes and reads their own private answers", "P reads and writes them".
  - "**C1, C2, F, G and S2 each read 0 rows; every insert, update and delete by them is refused or affects 0 rows**" (Review Focus 1).
  - "an income band outside the list is refused", "an unknown support service is refused".
  - "after a caseload transfer the new primary reads them and the old one doesn't".
  - "`student_list_preferences`: C1 reads, C2 writes, F reads nothing".
- [ ] **Step 2: Add to `test/unit/context-allowlist.test.ts`:** `assert.ok(!("student_list_private_answers" in AI_ALLOWLIST))` and `assert.ok(!("college_counselor_notes" in AI_ALLOWLIST))` (`AI_ALLOWLIST` from `src/lib/context/ai-allowlist.ts`, deny by default).
- [ ] **Step 3: Run both.** Expected: the integration test FAILS (no relation). The unit assertion passes already: it guards the future.
- [ ] **Step 4: Write the migration.** Header: the privacy rule in words (spec must-fix 6) and the deploy order (either; nothing writes it until phase 3).
- [ ] **Step 5: Run** the tests plus `approval-db.test.mjs` and `student-rules-relationship.test.mjs`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(list-v2): student list answers, sensitive answers private to student and primary counselor (migration 20261222000003)`.

### Task 4: The privacy guard in code (must-fix 6, enforcement)

**Files:**
- Create: `src/lib/listPrivacy.ts`
- Test: `test/unit/list-privacy.test.ts`

**Interfaces:**
- Produces:
  - `SENSITIVE_KEYS: ReadonlySet<string>`, the four keys in Global Constraints.
  - `findSensitive(value: unknown): string | null`: the path of the first sensitive key at any depth (objects and arrays, cycle-safe, max depth 20), else null.
  - `assertNoSensitive(value: unknown, where: string): void`: throws `SensitiveDataError` (`code: "sensitive_data"`, message naming `where` and the path, never the value).
  - `reasonMentionsSensitive(text: string): boolean`: true when the text matches `/\b(income|salary|household earn\w*|can(?:'|no)t afford|disab\w*|mental[- ]health|anxiety|depress\w*|adhd|autis\w*|therap\w*|counseling services)\b/i`.
- Consumed by: Task 5 (impression rows), phase 2 (Sonnet payload before the call; each reason after it, dropped when true).

- [ ] **Step 1: Write the failing tests:**
  - `findSensitive({ a: { b: [{ incomeBand: "0-30k" }] } })` returns `"a.b.0.incomeBand"`.
  - `findSensitive({ weights: { netCost: 1, supportServices: 0.5 } })` is non-null: a key named like a sensitive answer is refused even as a weight. Weights use the parameter keys `net_cost` and `support`, never these names.
  - `findSensitive({ weights: { net_cost: 1, support: 0.5 } })` returns null.
  - A cyclic object doesn't hang.
  - `assertNoSensitive` throws with `code === "sensitive_data"` and its message doesn't contain the value.
  - `reasonMentionsSensitive` is true for "Strong disability services fit her needs" and "affordable for your income", and false for "Strong marine biology program with first-year research".
- [ ] **Step 2: Run** `DOTENV_CONFIG_PATH=/nonexistent/.env node --import tsx --import ./test/env.ts --test test/unit/list-privacy.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `src/lib/listPrivacy.ts`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(list-v2): privacy guard for sensitive answers in logs, prompts and reasons`.

### Task 5: Log what learning will need (must-fix 4)

**Files:**
- Create: `supabase/migrations/20261222000004_list_impressions_scoring.sql`
- Modify: `src/lib/listLearning.ts` (`ImpressionRun`, `impressionRows`, `logImpressions`)
- Modify: `src/routes/collegesV10.ts:1244` (the `logImpressions` call) to pass the scoring block when list matching ran
- Modify: `src/lib/listMatchLoad.ts` so `loadListMatch` also returns the weights and per-school feature values it used (add to its result; no extra query)
- Test: `test/unit/list-learning.test.ts` (extend), `test/integration/list-learning.test.mjs` (extend)

**Interfaces:**
- Consumes: `assertNoSensitive` (Task 4).
- Produces:
  - `ImpressionRun.scoring?: { version: string; weights: Record<string, number>; attributes: ReadonlyMap<string /*collegeId*/, Record<string, number | null>> }`.
  - `SCORING_VERSION_V1 = "v1-cards-2026-12"` in `listMatch.ts`. Phase 2 adds `"v2-…"`.
  - The row gains `scoring_version`, `weights` (same object on every row of the run) and `attributes` (that school's values).

Migration: `alter table list_builder_impressions add column if not exists scoring_version text check (scoring_version is null or length(scoring_version) between 1 and 40)`; `weights jsonb check (weights is null or (jsonb_typeof(weights)='object' and octet_length(weights::text) <= 2000))`; `attributes jsonb` (same, ≤ 4000). Nullable, so the serving build's inserts still work. Deploy order: either. With the code first, the insert fails on the unknown column, so `logImpressions` retries once without the three keys (`42703`/`PGRST204`) and marks them unavailable for 5 minutes.

- [ ] **Step 1: Write the failing unit tests** in `list-learning.test.ts`:
  - "rows carry scoring version, weights and the school's own attributes": a run with 2 schools → each row's `attributes` is its own school's map, and `weights` and `scoring_version` are equal across rows.
  - "**a run whose criteria or scoring holds a sensitive key writes nothing**": `scoring.weights = { incomeBand: 1 }` → `logImpressions` resolves 0, warns, and the fake svc saw no insert.
  - "without scoring, rows are exactly as before": a snapshot of today's keys.
- [ ] **Step 2: Run** the unit file. Expected: FAIL.
- [ ] **Step 3: Implement** the run fields, `impressionRows`, `assertNoSensitive(rows, "list_builder_impressions")` inside the existing try in `logImpressions` (caught → warn with `code`, return 0), the retry without the new columns, and the route wiring (`version: SCORING_VERSION_V1`, the weights from `studentWeights`, the attributes from the loader).
- [ ] **Step 4: Run** unit tests. Expected: PASS.
- [ ] **Step 5: Extend `list-learning.test.mjs`:** with LIST_MATCH_ENABLED on in CI, a list-builder call writes rows whose `scoring_version = 'v1-cards-2026-12'` and whose `weights` has the 10 core feature keys. Then the Review Focus 3 check: insert a row as service role without the new columns and confirm it succeeds.
- [ ] **Step 6: Write the migration; run** the integration file. Expected: PASS.
- [ ] **Step 7: Commit** `feat(list-v2): log attribute values, weights and scoring version with every list shown (migration 20261222000004)`.

### Task 6: Per-counselor v2 flag (must-fix 5)

**Files:**
- Create: `supabase/migrations/20261222000005_profiles_list_match_v2.sql`
- Modify: `src/lib/listMatchLoad.ts` (add `listMatchV2For`)
- Test: `test/unit/list-match-flag.test.ts`, `test/integration/list-learning.test.mjs` (extend with the grant check)

**Interfaces:**
- Produces: `listMatchV2For(svc: Db, studentId: string, log: Log): Promise<boolean>`. It is true only when `listMatchEnabled()` is true AND the student's `profiles.counselor_id` has `list_match_v2 = true` AND that counselor is approved (`isCounselorApproved`). It is false on any read error or a missing column, with a warning once every 5 minutes. Phase 2 branches on it.

Migration: `alter table public.profiles add column if not exists list_match_v2 boolean not null default false;` with no client UPDATE grant (profiles' UPDATE grant is per column, so adding none is enough; say so in the header, as `20261120000001` does). The header gives the hand command: `update public.profiles set list_match_v2 = true where id = '<counselor id>';`.

- [ ] **Step 1: Write the failing unit tests** with a fake db: env off → false; env on with flag false → false; env on, flag true, approved → true; flag true but counselor not approved → false; the column-missing error (`42703`) → false and one warning; a student with no counselor → false.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement `listMatchV2For`.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Extend `list-learning.test.mjs`:** "a counselor can't set `list_match_v2` on themselves". A PATCH through PostgREST returns ≥ 400, or the column is still false.
- [ ] **Step 6: Write the migration; run** the integration file. Expected: PASS.
- [ ] **Step 7: Commit** `feat(list-v2): per-counselor v2 flag (migration 20261222000005)`.

### Task 7: Docs and the whole-branch check

**Files:**
- Modify: `AGENTS.md`: in the `lib/` tree add `featurePrecedence.ts` and `listPrivacy.ts` with one line each. Add a short "List builder v2: privacy and storage" bullet under the schema rules, giving the three tables, who reads them, the sensitive-answer rule and its tests.
- Modify: `src/lib/listContract.ts`: in the header comment, note that `college_feature_values` replaces `college_core_features` for reads.

- [ ] **Step 1: Write the AGENTS.md and contract comment changes.**
- [ ] **Step 2: Run everything:** `npm run typecheck`, `DOTENV_CONFIG_PATH=/nonexistent/.env npm test`, `npm run test:integration` on the local stack. Expected: all PASS. Copy the summary lines into the PR body.
- [ ] **Step 3: Commit** `docs(list-v2): AGENTS.md for v2 privacy and storage`, push the branch, and open one PR listing the five migrations and their deploy order. Elvin merges; the Apply migrations workflow applies them.
