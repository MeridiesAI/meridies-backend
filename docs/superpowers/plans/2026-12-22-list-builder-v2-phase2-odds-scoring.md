# List builder v2, phase 2: odds and scoring on data we already have — Implementation Plan

> Written and built in one session under Elvin's standing go-ahead (2026-12-21: "full permissions... don't ask me questions").
> No separate review round: the spec's one round already happened, and problems found during the build are fixed in the build.

**Goal:** For students of counselors with `profiles.list_match_v2` on, Build College Lists uses v2 odds and v2 scoring
built from official data already in the database (`college_stats`, `college_fields_of_study`, `college_feature_values`),
and code picks a balanced list. Everyone else gets exactly what they get today.

**Spec:** `docs/superpowers/specs/2026-12-15-list-builder-v2.md` ("Changes after review": must-fix 3, 7, 8 and the
smaller fixes; build order step 2). Phase 1 (PR #268) is the base: this branch stacks on `feat/list-v2-phase1`.

## Decisions taken in this plan (not spelled out by the spec)

- **No form yet** (phase 3). Weights come from the card sort for the ten core features, as v1, plus the new official
  parameters at the spec's default: universal 0.5. Net cost, graduation, career outcomes and program quality are
  universal (every student prefers cheaper, more graduates, better outcomes).
- **The income range** is read from `student_list_private_answers` on the CALLER's client: only the student and the
  primary counselor can read it, so for a collaborator's run it is simply unknown and the overall average net price is
  used. With no range (or `prefer_not`), the school's overall average net price is used.
- **Home state** comes from `student_list_preferences.home_state`, read as the caller. A public school is in-state only
  when the home state is known and equals the school's state; otherwise its net cost is unknown (skipped).
- **Logged attributes leave out `net_cost`**: a school's net cost for the student's range would reveal the range. The
  weight is kept (spec must-fix 6).
- **Majors**: the criteria's majors (up to 3, ranked as typed) are mapped to 4-digit CIP codes in code
  (`lib/cipMatch.ts`, the NCES CIP 2020 list plus nicknames). A major that maps to nothing keeps the v1 field test.
- **Odds-ratio constants** stay 0.35 / 80 / 0.2 (fitted later from outcomes, spec).
- **Band quotas** apply when the request doesn't name `perTier`; an explicit `perTier` keeps the old paging.
- **Region** (the miles limit) becomes a relaxable constraint for v2, relaxed after Majors. **Budget** is a phase 3
  dealbreaker (it needs the form) and will be relaxed last.

## Tasks

1. **v2 odds** (`lib/listV2Odds.ts`, pure). `oddsV2(student, school, withScores)`: admit clamped to 1–99 %, odds ratio
   `a/(1-a) · e^(0.35 s + 0.35 g)`, `s = (SAT − mid)/80` when both are known and scores count, `g` only when the school's
   GPA middle is ≤ 4.0 and marked unweighted (no source marks it yet, so 0 today), capped at 90 %. `fitV2`: no admit
   rate → reach with `noAdmitData`; admit < 25 % or odds < 35 → reach; < 70 → target; else likely. Tests: 0 % and 100 %
   admit work, the 80 % example lands near 50 %, the cap, the under-25 rule, no admit data.
2. **Majors to CIP** (`lib/cipCodes.ts` data, `lib/cipMatch.ts`). `majorToCip(text)`: nicknames first (CS, bio, poli
   sci, econ, psych, pre-med, pre-law...), then exact 4-digit or 6-digit title, then best word overlap above a floor.
   `majorCredit(studentCips, schoolCips)`: same 4-digit 1.0, same 2-digit family 0.4, else 0.
3. **v2 parameters and score** (`lib/listV2Score.ts`, pure). Per school: `net_cost` (lower is better, percentile across
   candidates, unknown for out-of-state publics), `graduation` (mean of on-time/overall grad rate and retention),
   `career_outcomes` (major #1's earnings, percentile; unknown skipped), `program_quality` (best major share of the
   school's bachelor's degrees, weighted #1 1.0, #2 0.7, #3 0.4, percentile), plus the ten core features from
   `college_feature_values`. Parameter score with the thin-data shrink `(Σ w·v + k·0.5)/(Σ w + k)`, `k = 2`
   (`MATCH_CONFIG.shrinkK`); a negative taste weight scores `1 − v` at `|w|`. Both halves percentile-ranked across the
   candidates, then 50/50. Test from the spec: one perfect parameter scores below ten at 0.8.
4. **v2 list** (`buildListV2` in `lib/listV2.ts`). Dealbreaker tests answer pass / fail / unknown; unknown keeps the
   school, marked `notVerified: [constraint]`. Majors use CIP groups (4-digit match passes; family only earns credit).
   Relax order: Diversity, Financial aid, Location type, School size, Test optional, Learning support, Majors, Region.
   Band quotas 4 / 5 / 4, topped up from the nearest band. Each pick carries `match` (scores) and `notVerified`.
5. **Loading and the route** (`lib/listV2Load.ts`, `routes/collegesV10.ts`). When `listMatchV2For` says yes: read the
   candidates' `college_stats` and bachelor's `college_fields_of_study` rows, the private answers and home state (as the
   caller), the feature values, and the opportunities (reusing phase 1's loader); build with `buildListV2`; log with
   `SCORING_VERSION_V2` and the v2 weights; the answer gains `version: "v2"`, each school `oddsLabel`
   (`"no admit data"` when so) and `notVerified`. Explain: the payload goes through `assertNoSensitive`, and any reason
   `reasonMentionsSensitive` flags is dropped.
6. **Docs, tests, PR.** AGENTS.md section, the full unit run, the list-builder integration suites, one PR stacked on
   #268.
