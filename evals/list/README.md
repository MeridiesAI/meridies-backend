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
| `fixture.ts` | 72 synthetic schools: 60 generated with a fixed seed (admit 4%-95%, SAT/GPA middles, net price by income band, graduation and retention, programs by 4-digit CIP with degrees and earnings, region, size, setting, test policy, core features, some data missing) plus 12 hand-written edge cases (no admit rate, 2% and 100% admit, no programs, no money data, weighted GPA, hidden earnings, an in-state public, an engineering school without software engineering...). No real college or student. |
| `personas.ts` | 14 golden personas, one object each: strong STEM, strong humanities with a region, average, low-income first-gen, test optional, undecided, strict region, tight budget, artsy small college, athlete, impossible combination, low stats, in-state public, software engineering (family match). |
| `pipeline.ts` | Runs a persona through v1 and v2 the way `POST /colleges/list-builder` does, with the reads replaced by the fixture. **Keep its glue in step with the route's `if (v2)` branch** (src/routes/collegesV10.ts). |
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
| `budget-dealbreaker` | Shown schools' net price at most the persona's `expect.budgetMax`. **Expected fail** until the phase 3 form adds the budget dealbreaker. |
| `unknown-not-zero` | Unknown odds, net cost (including a public school out of state), graduation, programs, earnings and features are absent, never 0. |
| `private-income-unlogged` | With and without the income range: identical logged weights, attributes and logged scores; no `net_cost` and no sensitive key in a row; the version ends `+private` only with a range. |
| `deterministic` | Two runs, and the catalog in reverse order, give the same list. |
| `majors-exact-group` | A school kept on the Majors dealbreaker offers the same 4-digit CIP group. |
| `majors-family-credit` | A school with only the same 2-digit family scores above one with nothing related. **Expected fail** until family credit (0.4) is wired into scoring. |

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
