# List builder v2 evals

`npm run eval:list` shows whether list builder v2 (spec `docs/superpowers/specs/2026-12-15-list-builder-v2.md`) does
what the spec says, on made-up data. Offline and deterministic: no database, no network, no model call. CI runs it on
every PR (the build job), and `test/unit/list-v2-evals.test.ts` runs it inside `npm test` too.

```
npm run eval:list                          every persona: table, v1 vs v2 top 10, checks, summary
npm run eval:list -- --summary             checks and summary only
npm run eval:list -- --persona athlete     one persona (repeat the flag for more)
npm run eval:list -- --json out.json       also write the results and lists as JSON
```

It exits 1 only when a check fails that isn't marked "expected fail".

## Files

| File | What |
|---|---|
| `fixture.ts` | 75 synthetic schools: 60 generated with a fixed seed (admit 4%-95%, SAT/GPA middles, net price by income band, graduation and retention, programs by 4-digit CIP with degrees and earnings, region, size, setting, test policy, core features, some data missing; plus, from a separate seed so the original numbers didn't move, CDS aid values for about half, athletics division, campus safety, airport access and student-faculty ratio) plus 15 hand-written edge cases (no admit rate, 2% and 100% admit, no programs, no money data, weighted GPA, hidden earnings, an in-state public, an engineering school without software engineering, a school whose newer reviewed CDS (`cds`) is far more selective than its official numbers, and three with IPEDS 6-digit completions for the 6-digit majors tiers: marine biology itself, ecology only, biology family only...). No real college or student. |
| `personas.ts` | 22 golden personas, one object each: broad major ("Engineering", the whole 14.xx family), strong STEM, strong humanities with a region, average, low-income first-gen, test optional, undecided, strict region, tight budget (a form with the Net cost dealbreaker and a $15,000 ceiling), artsy small college, athlete, impossible combination, low stats, in-state public, software engineering (family match), marine biology (6-digit tiers: exact 1.0, same group 0.7, family 0.4; without completions data, exactly the 4-digit list); and 5 with the student form (the 17-parameter path): small and rural, everything Very important (uniform), private support picks, undecided with Don't cares, every option picked; and one for the reviewed CDS odds (`cds-newer-odds`). |
| `pipeline.ts` | Runs a persona through v1 and v2 the way `POST /colleges/list-builder` does, with the reads replaced by the fixture. The scoring wiring is the route's own (`src/lib/listV2Plan.ts`), and the reviewed CDS odds are applied to the candidates as the route does (`applyCdsOdds`, rows shaped by `cdsOddsRows`); **keep the loader shapes, the CDS step, quotas and shown slice in step with the route**. |
| `checks.ts` | The checks. Each re-derives the spec's answer from the fixture's raw data and compares. |
| `run.ts` | The report and the exit code. |
| `env.ts` | Placeholder env, loaded first, so the eval can never pick up a real project from a `.env`. |

## The checks

| Check | Hard rule |
|---|---|
| `under-25-never-safe` | No school under 25% admitted is a target or likely. |
| `strong-gets-reaches` | A strong persona (`expect.strong`) gets at least 3 reaches shown. |
| `band-mix` | 4 / 5 / 4 shown, or a short band topped up from the nearest; 13 shown, or every candidate when fewer. |
| `dealbreakers-respected` | Every school passes each active dealbreaker or is marked not verified for exactly the unknown ones. |
| `unknown-kept` | A school with unknown data for a dealbreaker is never removed. |
| `relax-reported` | Relaxed only when nothing passes, in the spec's order (region just before budget, budget last), and reported; plus the persona's `expect.relaxed`. |
| `budget-dealbreaker` | Shown schools' net price at most the persona's `expect.budgetMax` (unknown kept, not verified), unless Budget was relaxed. Built in phase 3. |
| `majors-broad-family` | A broad major maps to its 2-digit family: every school with a program in the family is kept with availability 1.0, and none without one (unless Majors was relaxed). |
| `unknown-not-zero` | Unknown odds, net cost (including a public school out of state), graduation, programs, earnings and features are absent, never 0. |
| `private-income-unlogged` | With and without the income range: identical logged weights, attributes and logged scores; no `net_cost` and no sensitive key in a row; the version ends `+private` only with a range. |
| `deterministic` | Two runs, and the catalog in reverse order, give the same list. |
| `majors-exact-group` | A school kept on the Majors dealbreaker offers the same 4-digit CIP group. |
| `majors-family-credit` | Program availability: the exact 4-digit group 1.0, a family-only school 0.4, above one with nothing related. |
| `form-weights` | A form persona's weights equal the spec's rules re-derived: Dealbreaker/Very 1.0, Somewhat 0.5, Don't care 0, unanswered defaults, every option picked = 0, no major = 0 for the major parameters, undecided raise, 25% slack, top-3 x1.5. |
| `form-unanswered-defaults` | Unanswered parameters: universal 0.5, taste 0. |
| `form-uniform-flag` | Nearly uniform answers (6+ answers, 85% the same) are flagged; weights untouched. |
| `closer-ordinal` | Size and setting: 1 in a picked option, 0.6 / 0.2 / 0 by steps away, unknown absent. |
| `existence-type` | Research, study abroad, co-op: no = 0, yes = strength, unknown absent; the picked experiences only. |
| `dont-care-ignored` | A Don't care parameter has weight 0 and its follow-ups change nothing. |
| `cds-odds` | A school with a newer reviewed CDS (`cds` in the fixture) has the CDS admit rate / SAT / GPA middles as its v2 odds inputs (an older one only fills a missing value); for `expect.cdsMovesBand`, v1 keeps the official numbers and the band differs. |
| `private-support-unlogged` | The private support picks never reach a logged row (no `support` / `net_cost` weight, no `support_programs` / `net_price` attribute), logged scores don't depend on them, and a run they shaped ends `+private`. |

## Adding

- **A persona:** append to `PERSONAS` in `personas.ts`. Use `expect` for persona-specific checks.
- **A check:** append to `CHECKS` in `checks.ts`. Return `na()` when it doesn't apply. For a known gap, add
  `expectedFail: (persona) => reason | null`; when the gap is fixed the run says "unexpected pass" and you remove it.
  Add a mutation test in `test/unit/list-v2-evals.test.ts` that proves the check can fail.
- **A school:** append to `EDGE_SCHOOLS` in `fixture.ts`. Changing the generator moves every number, so expect the
  report to change.

## What it doesn't cover

- Opportunity scores (they need embeddings of the student's interests): the match score here is the parameter score alone.
- The model's cited reasons: the "why" column is the two biggest weighted parameters, from code.
- Load and database behavior (`test/integration/list-v2.test.mjs` covers the route against a local stack).
- v1 is shown as every user without the flag sees it with `LIST_MATCH_ENABLED` off: odds order, 4 a band.

## Manual testing

`scripts/seed/list-v2-students.mjs` (`npm run seed:list-v2`) puts a test firm with 8 fake students into a LOCAL stack;
its header says how a person would load the same students for a test counselor in production (printed SQL, run by
hand; Claude never does).

## Blind comparison sheet

`npm run compare:lists -- --offline` writes a counselor-facing "List A / List B" sheet (HTML + CSV) for these personas
plus a separate answer key; with `--student` / `--counselor` it does the same for real students on a LOCAL database
(production is a person's step). See `scripts/compare/list-v1-v2.ts` and AGENTS.md, "blind old-vs-new comparison sheet".
