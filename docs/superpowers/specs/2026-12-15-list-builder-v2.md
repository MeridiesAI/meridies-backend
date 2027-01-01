# College list builder v2 spec

2026-12-15 · Quandale Dinho

> Copied from the Claude Doc "College list builder v2 spec" (https://claude.ai/artifact/RBYpwbKmqznBLgvjaKvkGg) on 2026-12-21. **The section "Changes after review (2026-12-21)" overrides anything it contradicts** in the original text that follows it.

## Changes after review (2026-12-21)

One review round (2026-12-21) checked this spec against the code. These rules are now part of the spec, and they override the original text below wherever the two disagree.

### Must-fix items

1. **Counselor notes stay inside the practice.** They never go in `college_core_features`, which every approved counselor and student can read. They go in their own table, `college_counselor_notes`, with one row per practice (the firm, else the solo counselor) per college. Only that practice's approved counselors can read or write them; students, parents and other practices see 0 rows. They follow the `college_accessibility_overrides` pattern. A test proves another practice can't read them.
2. **One stored value per source.** Attribute values live in `college_feature_values`, keyed by (college, feature, source type). Code picks the value to use, in this order: official (`ipeds`, `scorecard`, `clery`, `cds`), then the practice's counselor note, then licensed reviews, then `scraped`. Within a tier the newest `source_year` wins. A website scrape can never overwrite or outrank official data. A test proves it. `college_core_features` stays in place for the current build and is dropped in a later PR.
3. **Thin data can't win.** The parameter score is pulled toward 0.5 when few parameters are known: `score = (Σ wᵢ·vᵢ + k·0.5) / (Σ wᵢ + k)`, with `k = 2` in the contract file. A test proves that one perfect parameter (1.0) scores below ten good ones (0.8 each). This also fixes today's `coreScore`.
4. **Learning gets its inputs from day one.** Every logged list stores, per school, the attribute values the score used; for the run, the student's non-sensitive weights and a `scoring_version`. These can't be rebuilt later.
5. **The flag is per counselor, not per firm.** Every production counselor is solo, so `profiles.list_match_v2` (set by hand, like `exclude_from_learning`) turns v2 on. The flag is read from the student's counselor. `LIST_MATCH_ENABLED` stays as the global kill switch.
6. **Sensitive answers have a privacy rule.**
   - Sensitive means the household income range and the support-services answers (first-gen, disability, tutoring, mental health, career coaching).
   - They are stored in `student_list_private_answers`, separate from the other form answers.
   - Only the student and their primary counselor (`profiles.counselor_id`, approved) can read or write them. Collaborators, firm colleagues, parents and AxIS's context layer can't. This is the `student_learning_support` rule.
   - They never go into a model prompt (the Sonnet payload, AxIS), a log (impressions, `ai_runs`, request logs) or a written reason. Code is the only thing that uses them: it applies the income range to net price and the support answers to the support score.
   - The logs keep only the importance level (weight) of Net cost and Support services, never the range or the services picked.
   - A code check refuses any prompt or log row that contains a sensitive key. A filter drops any written reason that mentions income, disability or mental health.
   - The student's own data export includes them.
7. **Net cost and GPA aren't guessed.**
   - Federal net price at a public college covers in-state students only. Confirmed in the NCES Average Institutional Net Price FAQ: "For public institutions, average net price is calculated only for students who paid the in-state or in-district tuition rate."
   - So for a public college outside the student's home state, Net cost is unknown and skipped. The form asks for the home state, in Location.
   - The Common Data Set doesn't say whether a GPA is weighted. **Changed 2026-12-27 (Elvin): GPA counts as in v1.** The GPA term is used whenever the school's middle GPA is 4.0 or lower (a higher middle is weighted or on another scale and is left out), so a test-optional student's GPA still moves the odds.
8. **Odds handle the edges.**
   - The admit rate is clamped to 1–99% before the odds ratio, so 0% and 100% work.
   - A school with no admit rate gets no odds. It is placed as a reach and labelled "no admit data", which is today's behavior.
   - The under-25% rule and the 90% cap stay.

### Smaller fixes

- **Odds side effect, accepted.** At an 80% school, a student two steps below on both SAT and GPA now comes out at about 50% (target), where today's formula gave about 20% (reach). The odds ratio is the more honest model. The golden personas check it before launch.
- **Same scale for both halves.** The parameter score and the opportunity score are each percentile-ranked across the candidates before the 50/50 blend, so programs don't dominate.
- **Majors.** Only a match on the same 4-digit CIP group passes a major dealbreaker; a 2-digit family match only earns credit. `college_fields_of_study` stores 4-digit codes, so v2 starts at 4 digits (exact group 1.0, family 0.4). The 6-digit level comes with IPEDS completions data.
- **Program quality** uses the major's share of the school's degrees, not the raw count.
- **Major earnings are often hidden** for small programs. Unknown is skipped, never 0.
- **Form changes.**
  - Arts scene and outdoors leave the culture grid; the "ideal college" sentence covers them, through embeddings.
  - Work-study and capstone/thesis are removed: there is no data source for them.
  - Honors (existing `honors_program`), test-optional and diversity (existing list criteria) are back.
- **Dealbreakers with unknown data.**
  - A school whose data is unknown for a dealbreaker stays on the list, marked "not verified". It is never removed for unknown data.
  - In the relax order, region is relaxed just before budget, and budget is relaxed last.
- **Crawl budget.**
  - The first pass extracts at most 60 pages per college: about 1,200 Haiku calls for 200 colleges at 10 pages per call, inside the 1,500-a-month cap.
  - Colleges counselors use get more pages in later months.
- **Inactive programs.** A program counts a miss only when its page was actually fetched again (as today).
- **Final list.**
  - Code picks the 12–15 schools from the ranked bands, using fixed band quotas: 4 reach, 5 target, 4 likely, topped up from the nearest band when one runs short.
  - Sonnet only writes one cited reason per school. Lists stay balanced and repeatable.
- **Learning gate.** The gate is 10 counselors with at least 50 choices each (`minFirms` is dropped: there are no firms), and shrinkage `k = 50`, as the original text says. `LEARNING_CONFIG` is updated to match when learning is built.

### Open decisions, defaults taken

| Decision | Default (change any time) |
|---|---|
| Composite internal weights | Equal, until the test personas show a problem |
| Default weights | Universal parameters 0.5, taste parameters 0 |
| Review data (Niche or similar) | Skip for now |
| Counselor notes format | A short note (≤ 500 characters) plus one tag, private to the practice |
| Per-counselor learning threshold | 50 choices |
| Learning: what counts as a choice (2026-12-28, build) | A keep (added or recommended) or a remove linked to a shown v2 list (`run_id`); the newest per list and school wins. Only these "usable" choices count toward the gates |
| Learning: whose vote a choice is | The student's primary counselor (`profiles.counselor_id`), whoever clicked |
| Learning: who joins the global fit | Only counselors with at least 50 usable choices (one vote each); smaller counselors wait |
| Learning: per-counselor prior | The global learned weights when the global gate is met, else the hand-set prior; the ±0.2 cap is always measured from the hand-set prior |
| Learning: which runs | Scoring versions starting `v2-` (v1 runs are left out), never `+private`; runs scored with learned weights (`+learned`) are kept |
| Learning: coefficient to weight | target = prior + tanh(coef / 4), held to the range (universal 0..1, taste -1..1); moved by min(level share, feature share), both n/(n+50) |
| Learning: time decay / position bias | Half-life 180 days, nothing older than 730 days; a keep at position p counts 1/(1 + 1/p) |
| Learning: "student first" (fixed 2026-12-28, review of #273) | A learned weight replaces only a parameter the student said nothing about: no rated card maps to it. A parameter a card maps to is never replaced, even when its value equals the default (ratings are centred on the student's average, so all-equal ratings or a card at their average land on the default). Career and program quality stay 0 without a major. If nothing about the student could be read, no learned weight is used |
| Learning: running the job | Prints the target database host first; `--write` also needs `--i-know-target=<host>` (or `LEARN_TARGET_HOST`) naming that host, because the job auto-loads `.env` |
| Learning: switch | Env `LIST_LEARNED_WEIGHTS=true` (off by default) and a stored row; the ±0.2 cap stays until the team raises it in `LEARNING_CONFIG` |
| Embedding model | Keep gte-small until the personas say otherwise |
| IPEDS Completions year and counting (2026-12-28) | C2024_A (award year 2023-24, newest published); bachelor's (AWLEVEL 5) only; `awards` = first majors, second majors kept in their own column; a school's newest year is used; codes stored without the dot (`110701`) |
| 6-digit CIP list for the major search (2026-12-28) | NCES CIP 2020, minus deleted/moved-away codes and the same non-major families as the 4-digit list (21, 32-37, 53, 60-61, 99): 1,734 programs |
| Official data already in `college_stats` (4-year grad rate, retention, student-faculty ratio, enrollment, locale, coordinates) | Not copied into `college_feature_values`; scorers read `college_stats` (2026-12-28, official-data ingest) |
| Athletics division source | EADA institution file (`source_type` `eada`, official tier): IPEDS only records NCAA membership, not the division. Value I-FBS 1, I-FCS 0.85, I no football 0.75, II 0.5, III 0.3, other associations 0.2 |
| Safety (Clery) measure | On-campus criminal offenses (all 11), all campuses, mean of the file's years, per 1,000 total students; value = 1 − percentile among catalog schools; raw rate kept for per-list percentiles; low confidence |
| Airport list and scale | Large/medium US airports with scheduled service from OurAirports (public domain), committed; `source_type` `computed` (official tier); value 1 at 0 miles, 0 at 120+. Kept as a fact to show, **never scored** (Elvin, 2026-12-30): a far airport is no reason to rank a school lower |
| Whether students see reach/target/likely | **Each counselor decides** (Elvin, 2026-12-22): a per-counselor switch in phase 3, suggested default hidden; counselors see the labels either way |
| How the personas are checked (evals) | `npm run eval:list`, offline on 75 synthetic schools and 22 personas (5 with a form, 1 for the reviewed CDS odds, 1 for the 6-digit tiers: `marine-bio-6digit` also checks that missing completions change nothing), in CI; no expected fails since phase 3 (budget dealbreaker built); 2-digit family credit and broad-major family checks are real checks (confirmed by Elvin 2026-12-29) |
| "Strong student still gets reaches" | At least 3 reaches shown (quota 4) for a persona marked strong (confirmed by Elvin 2026-12-29) |
| v1 in the side-by-side | v1 as users without the flag see it, `LIST_MATCH_ENABLED` off: odds order, 4 a band (confirmed by Elvin 2026-12-29) |
| Test students in production | A person runs the seed script's printed SQL for a dedicated test counselor; local runs are automatic (confirmed by Elvin 2026-12-29) |
| Blind old-vs-new comparison (`npm run compare:lists`) | A script, not a screen: per student the v1 and v2 lists as "List A" / "List B" (seeded coin flip per student, salt kept in a separate answer key), first name + last initial, school name and band only, blank "which is better / why". both lists cut to min(v1, v2) schools per band (`--sizes matched`, each keeps its own top ones) so the count doesn't give it away; v1 plain unless `--v1-match`; criteria = the form's starting answers (the student's majors); no counselor notes and no opportunity scores (no signed-in caller, no embedding) unless `--embeddings`. Local by default; a production run is a person's step with `--i-know-target=<host>` (confirmed by Elvin 2026-12-29) |
| The 17 parameters in code | `src/lib/listV2Params.ts` (contract + attribute-type scoring), `src/lib/listV2Form.ts` (form answers -> preferences), `v2FormValues` in `src/lib/listV2Score.ts`, wiring in `src/lib/listV2Plan.ts` (shared by the route and the evals) (code map, not a decision) |
| No form vs a form | No usable form (no row, invalid, or no importance answer): the phase 2 card-sort path stays, version `v2-cards-2026-12`. A form: the 17 parameters, version `v2-form-2026-12`; a parameter the form leaves unanswered takes the review default (universal 0.5, taste 0) (confirmed by Elvin 2026-12-29) |
| Honors and class size | Academic environment = class size (one composite attribute: % of classes under 20 and the student-faculty ratio, 1 at 5:1, 0 at 25:1; the two measure the same thing) + honors program (existence, counted only when the student asks for honors) (confirmed by Elvin 2026-12-29) |
| CIP credit | Program availability is a scored parameter, `major_match`: per ranked major 1.0 same 4-digit group, 0.4 same 2-digit family, times the rank weight (1 / 0.7 / 0.4), best of three. It is also on the card path. Families come from `list_v2_programs`' new `families` field (`20261229800001`); before it, no family credit. Only a 4-digit match passes the Majors dealbreaker (unchanged) (confirmed by Elvin 2026-12-29) |
| Program quality vs career outcomes | Program quality = one composite: degree share percentile + major earnings percentile (equal); career outcomes = major #1 earnings + employment rate (no source yet: unknown) (confirmed by Elvin 2026-12-29) |
| Form weight rules | Slack 25% toward the average of the student's answered NON-ZERO weights (Don't care stays 0), then the top 3 x1.5. Uniform = at least 6 importance answers and the most common at least 85%. Undecided (or interest areas and no major) adds 0.5 to Academic flexibility, at most 1.0, unless the student said Don't care (confirmed by Elvin 2026-12-29) |
| Closer-to-target scales | Continuous (class size, curriculum, Greek life, athletics, housing): credit = 1 - 2 x distance to the nearest target. Ordinal (size bins, settings): 1 / 0.6 / 0.2 / 0 by steps away. Region: 1 in a picked state or Census region, 0.5 in a bordering region. Distance from home: 1 within the max, 0 at twice it (confirmed by Elvin 2026-12-29) |
| Option targets | Class size: under 20 = 1, mix 0.6, 20-50 0.4, "big lectures fine" = no target. Curriculum: set core 0, some requirements 0.5, open 1. Housing: 4-year guarantee 1, first year only 0.5 (confirmed by Elvin 2026-12-29) |
| Safety default | Universal 0.5 like the others (the review default); `campus_safety` is stored inverted (1 = fewest reported crimes), scored "more" (confirmed by Elvin 2026-12-29) |
| Support services, private | Parameter key `support` (never `support_services`, an answer name). The private picks only choose which support factors count; a run they shaped is logged `+private`. Logged weights leave out `net_cost` and `support`; logged attributes leave out `net_price` and `support_programs` (confirmed by Elvin 2026-12-29) |
| Opportunity score | Top 3 by cosine x category weight (the spec), re-ranked from each school's 10 most similar active programs; v1 still takes the top 3 by cosine (confirmed by Elvin 2026-12-29) |
| Majors source | The request's majors (Build College Lists) first; with none, the form's ranked majors (scoring only; the Majors dealbreaker stays on the request's) (confirmed by Elvin 2026-12-29) |
| Counselor notes in scoring | Read as the caller: the practice's notes count for its counselors; a student's own run sees none (confirmed by Elvin 2026-12-29) |
| Form dealbreakers | Applied since phase 3 (confirmed by Elvin 2026-12-29), in `applyFormDealbreakers` (`src/lib/listV2.ts`), filling only what the request's criteria leave open: majors (program availability dealbreaker, request has none), setting (fewer than 5 picked), test optional, diversity, location (picked states/regions join the Region test: either the miles or the places failing fails Region), and **Budget** (net cost dealbreaker with `budgetMax`: the student's net price, out-of-state public unknown, over the ceiling fails; unknown keeps the school "not verified"). Relax order ends Majors, Region, Budget. Distance from home stays scored only |
| Attribute read | One `list_v2_feature_rows` call per run (`20261229800002`) returns every source's row; which one counts is still decided in code (`pickFeature`). Every core (card-sort) key is read too. Before the migration, the plain selects (confirmed by Elvin 2026-12-29) |
| Merge order with the learning PR (#273) | #273 first (its migration `20261229500001` sorts before this PR's `20261229800001`-`02`, and production refuses out-of-order files), then #278 rebased on it, restricting the learning to `v2-cards-` rows (or fitting `v2-form-` rows separately) and calling `planV2Scoring`: the two paths' weights have different keys and meanings. #278's migrations apply after every other open v2 PR's. Done 2026-12-28 (main merged into #278): `planV2Scoring` applies learned weights on both paths, student first (card: rated cards' features; form: every parameter answered at any importance, Don't care included); learning reads `v2-cards-` rows only, form-run learning is a later step (confirmed by Elvin 2026-12-29). **Superseded 2026-12-29:** form runs no longer use learned weights at all (row "Learned weights on form runs") |
| Form storage and routes | `GET/PUT /students/:id/list-form` (the standard student guard `resolveStudentId`: the student and their counselor; it refuses collaborators app-wide today, because `profiles` RLS doesn't show them the student); private answers at `GET/PUT /students/:id/list-form/private` for the student and their PRIMARY counselor only (403 `private_answers_primary_only` otherwise, `no-store`). Both write as the caller (RLS underneath). The form refuses an income range or support pick (400) (confirmed by Elvin 2026-12-29) |
| Who writes the private answers | The student AND their primary counselor (must-fix 6: "only the student and their primary counselor"), not counselor-only; a collaborator never (confirmed by Elvin 2026-12-29) |
| Labels switch | `profiles.list_labels_for_students` (`20261229810002`), the counselor's own row, default off; `GET/PUT /colleges/list-builder/settings`. Hidden = a v2 student's list-builder answer is ONE unlabelled list best match first (`labelsHidden: true`), `fit` null on `/list-builder/add`, `GET /application/college-list` and every list-row answer a student gets (add, update: `studentHidesFit` in `lib/listV2Labels.ts`, one decision for all). A v1 student is unchanged; counselors always see labels. Since `20261230100001` the database agrees (next row) (confirmed by Elvin 2026-12-29) |
| Labels switch, database | **No client reads a band column straight from the database**, for anyone (`20261230100001`, `lib/fitColumns.ts`): `fit` on `student_colleges`, `student_college_recommendations`, `college_list_items`, and `fit` + the three admit probabilities on `student_college_fit`. `authenticated` keeps SELECT on every other column (a column grant; `select=*` is refused); writes unchanged. The API reads the other columns as the caller and puts the band back with the service role, by the ids of the rows the caller's own RLS read returned, null when `studentHidesFit`. Why everyone and not only hidden students: Postgres can't hide a column for some rows, and a counselor and a student are the same database role; a per-student database rule also couldn't see `LIST_MATCH_ENABLED` (an API setting), so it would hide labels from students the API calls v1. The app reads no list table directly (checked 2026-12-29), so nobody sees a change. Runner-up: a masking view or SECURITY DEFINER read function per table (rejected: every read and write path renamed, and the env-flag mismatch above). Also closed on the API side: a hidden student's own record (`GET /students/:id`), the older `/student-colleges` list, their data export, their board's recommendations, and their own AI tools' brief now say null (before, the export and the older routes showed the tag). Deploy: code first, migration after (confirmed by Elvin 2026-12-29) |
| Labels switch, reasons | The band can also sit in AI-written text the student reads: the board's AxIS recommendations (`why`, which the API serves to the student) and the AI college lists of `POST /ai/college-list` (`college_list_items.note`, `college_list_variants.strategy` / `rationale`, readable through PostgREST; the app never calls this route). When the student's labels are hidden (`labelsHiddenFor`: `LIST_MATCH_ENABLED`, their counselor on v2, the switch off; whoever runs the tool), both routes add `BAND_FREE_TEXT_RULE` to the system prompt: never name or hint at the band or the odds in a reason, the band goes only in `fit`. Otherwise the prompt is byte for byte as before (v1: no change). A model instruction, not a guarantee: rows written before, rows written while the switch was on, and a model that ignores the rule can still name the band. Runner-up: revoke those text columns from clients and null them in the API for hidden students (rejected for now: a hidden student would lose every recommendation's reason, the main value of the card; a text scrubber was rejected as easy to get around). Elvin to decide whether the remaining gap is acceptable, or whether to also hide old reasons / delete the unused `POST /ai/college-list` (STEPS.md already suggests deleting it) (confirmed by Elvin 2026-12-29) |
| Counselor notes | One row per practice per college (`20261229810001`: unique (scope, college), older duplicates deleted newest kept); `PUT /colleges/:id/counselor-note` writes over the practice's note whoever wrote it. Every read and write (and the list builder's note read) is scoped to the caller's CURRENT workspace (`crm_my_workspace`: the firm, else solo), so a counselor's old solo notes never mix into a firm they join; they stay in the table, unseen (confirmed by Elvin 2026-12-29) |
| Broad majors | A broad name ("Engineering", "Business", "Arts", a CIP family title, or a 2-digit code) maps to the 2-digit family: any group of the family passes the Majors dealbreaker and earns 1.0 availability; quality sums the family's awards, earnings take the family's rows (confirmed by Elvin 2026-12-29) |
| 6-digit majors: which majors get 6 digits | Only a major that names a specific program: a 6-digit code, a program's exact CIP 2020 title, or a short nickname (CS, marine biology, SWE, Mech E, EE, BME, neuroscience); and every 4-digit group the major maps to must have a named program. "Biology", "Economics" (whose 6-digit titles end ", General"), broad majors and tracks stay 4-digit (group 1.0), and so does a several-program group's own title even when a program shares it word for word ("Journalism", "Philosophy", "Social Work", "Public Relations, Advertising, and Applied Communication": 21 groups; fixed after review 2026-12-29), so a general major is never cut to 0.7 (confirmed by Elvin 2026-12-29) |
| 6-digit majors: the tiers in code | With a 6-digit major AND the school's IPEDS completions rows: same code 1.0, same group (a fields-of-study row or another completions code of the group) 0.7, family 0.4. A school without completions rows keeps the 4-digit credit (group 1.0), so until the data is loaded nothing changes; after it, a school missing from completions can still out-score a covered school with the group only (completions cover about 2,440 schools). Applies to program availability (`major_match` / `program_availability`) only (confirmed by Elvin 2026-12-29) |
| 6-digit majors: what stays 4-digit | The Majors dealbreaker (a 4-digit match passes, as the spec says), program quality and career outcomes (degree share and earnings from college fields of study), the scoring versions (logged values carry the tier). Moving quality to completions' 6-digit degree share is a later step (confirmed by Elvin 2026-12-29) |
| 6-digit majors: major search | Results whose label names one program carry `cip6`; specific programs (own title) are listed after every group result, "Other" catch-alls left out, and programs whose title the list builder can't read back into their group (23 titles, e.g. "Forensic Science and Technology") are not offered, so every pick maps to a major (fixed after review 2026-12-29). Additive: existing results keep their order (confirmed by Elvin 2026-12-29) |
| Pre-med / pre-law tracks | A track maps to related majors (pre-med 26.01, 26.02, 40.05; pre-law 45.10, 38.01, 54.01; pre-vet, pre-dental too) and adds a line of opportunity text to the interest vector, so pre-med advising and programs rank up ("opportunity-catalog search"). Major search marks it `isTrack` with a note (confirmed by Elvin 2026-12-29) |
| Major search | `GET /colleges/majors/search?q=` (any signed-in student or counselor): tracks, synonyms (CS, econ, poli sci, ...), family names, CIP titles; every result's label maps back to its codes (confirmed by Elvin 2026-12-29) |
| v2 candidates | `catalogListCandidatesV2`: the strict v1 search plus searches without the filters v2 relaxes or treats as unknown (no major filter, no test-optional filter, no distance filter), 100 each by enrollment, de-duplicated (confirmed by Elvin 2026-12-29) |
| What learning logs (phase 3) | v2 rows log `perBand` (the real 4/5/4 counts, `perTier` null); the published-average net cost as attribute `net_price_avg` (percentile across the list, the same with or without the private range) (confirmed by Elvin 2026-12-29) |
| Paging with quotas | In v2 quota mode an `offset` counts pages of 4 (offset 4 = page 2 of each band at its quota) (confirmed by Elvin 2026-12-29) |
| Free text | "Programs you'd love" and "ideal college" go only into the embedded interest paragraph (gte-small, in process), never a log row (confirmed by Elvin 2026-12-29) |
| CDS: anchors for 0-1 values | Fixed anchors, not percentiles across colleges: Greek life = mean of fraternity and sorority % / 40 (capped at 1), merit award / $40,000, class size = share of I-3 sections under 20, housing = undergrads in college housing / 100 (phase 4, `CDS_ANCHORS`) |
| CDS: `financial_aid` | Equal-weight mean of whichever of % need met, merit share and merit award / anchor are printed |
| CDS: GPA mid | C12 average GPA (a CDS has no GPA 25th/75th); value = GPA / 5 for the feature row, raw GPA for odds |
| CDS: when it feeds the odds | Admit rate, SAT mid and GPA mid from the CDS replace the official ones only when the CDS fall is newer than the official row's year (2023 when the row has none, `OFFICIAL_ODDS_FALL`), or when the official value is missing |
| CDS: which year derives features | Only each college's newest imported year; an older import never replaces a newer year's `cds` rows |
| CDS: AI budget | The PDF read reuses the existing "college-features" job/module and budget (Haiku), so no ai_runs constraint change |
| CDS: review | Every field of every college is a review row (pending / ok / drop / missing); the import refuses a file with any pending row. Ambiguous two-column Excel rows are left for the reviewer, never guessed |
| CDS: effect on v1 | Accepted (review of #277): the import's `cds` rows for `small_classes`, `greek_life` and `residential` outrank scraped values and counselor notes in v1's own read too, so v1 match scores change for the imported colleges once the import runs. **Confirmed by Elvin 2026-12-29: yes, CDS data improves v1 too** (v1 odds still never read the CDS admit rate / SAT / GPA) |
| Crawl v2: pages extracted per college | 60 by default (`--max-pages`, up to 200) |
| Crawl v2: relevance floor | gte-small cosine >= 0.8 to "an academic program or opportunity students can join" (unfitted; tune on dry runs) |
| Crawl v2: pages fetched per college | 300 (`--max-fetches`), links up to 3 steps from the home page |
| Crawl v2: headless tier | Not built (no browser in the repo); thin pages are counted and a `render` hook is left |
| Crawl v2: refresh | By-hand workflow; weekly (Mar-Aug) / monthly cron written but commented out until a person turns it on; a college is due after 6 days (Mar-Aug) or 27 |
| Crawl v2: queue for counselor-added colleges | Computed at run time: listed colleges never crawled go first (no database trigger) |
| Crawl v2: major-name corrections | Any approved counselor, applied at once and kept; history in `college_major_alias_corrections`; a catalog editor can undo the latest correction (`revert_major_alias`); no review step before it applies. **Confirmed by Elvin 2026-12-29: keep (applies immediately, with undo)** |
| Crawl v2 and v1 crawl rows | Separate: v2 has its own page log (`college_crawl_pages`), feature source (`scraped_v2`, ranked just above v1's `scraped`) and program tag (`crawler = 'v2'`); neither crawler touches the other's rows |
| Who sees crawl v2 data | Only counselors with list builder v2 (`profiles.list_match_v2`); v1 lists read exactly what they read before. **Confirmed by Elvin 2026-12-29: keep crawl v2 data hidden from v1** |
| Crawl v2: when a program counts a miss | Only when its page was re-read and the model didn't find it, or the page answered 404/410; not reached, 304 or past the cap is "still there" |
| Learned weights on form runs | Card-learned weights apply only on the card-sort path (`v2-cards-…`); a form run (`v2-form-…`) ignores them and never gains `+learned` (the route doesn't even read them for one). The weights are fitted on card runs and card features mean something else than the 17 parameters. Form-run learning, with its own fit, stays a later step (decided by Elvin 2026-12-29) |
| "Add to my list" tag and CDS odds | For a v2 student (their counselor's `list_match_v2`), the Reach / Target / Safety tag written on `/colleges/list-builder/add` uses the same reviewed CDS odds overrides the v2 list used (`loadCdsOddsOverrides` + `applyCdsOdds`), so the tag matches the band shown; v1 unchanged (decided by Elvin 2026-12-29). To make that true, the v2 tag is also worked out with v2's odds and bands (`oddsV2` + `fitV2`: odds ratio capped at 90, under 25% admitted is a reach) rather than v1's `studentOdds` + `fitFor` (under 15%), with or without a CDS row; always with scores, so a test-optional v2 run can still differ (confirmed by Elvin 2026-12-29) |
| Evals and CDS odds | `evals/list/pipeline.ts` applies the fixture's optional CDS odds (`cds` on a school) with `applyCdsOdds`, as the route does; check `cds-odds` and persona `cds-newer-odds` show a newer CDS moving a school from likely (v1) to reach (v2) (decided by Elvin 2026-12-29) |
| `listMatchV2` on `GET /auth/me` | A boolean so the app can show v2-only screens: a student gets their own (primary) counselor's switch, exactly what their lists use (`listMatchV2For`); a counselor gets their own switch (`list_match_v2`, approved, `LIST_MATCH_ENABLED` on), which is what their students' lists follow; a parent false. Only on `GET /auth/me` (not PATCH or other user answers). A collaborator counselor's runs for another counselor's student follow that student's counselor, which the flag doesn't show (confirmed by Elvin 2026-12-29) |

### Build order (replaces the original order)

1. Privacy, storage and logging (plan: `docs/superpowers/plans/2026-12-21-list-builder-v2-phase1-privacy-storage.md`).
2. Odds and scoring on data we already have (`college_stats`, `college_fields_of_study`): the odds fixes, thin-data shrink, same-scale blend, 4-digit majors, out-of-state net price, code-picked list.
3. The student form (with home state, the private answers table's routes, counselor notes routes and UI).
4. CDS data for 50–100 colleges.
5. Crawl v2, last (60 pages per college first pass).
6. Testing with personas, then learning once its gate is met.


## Overview

V2 matches each student to colleges on 17 parameters the student weights, using verified college data instead of college marketing, and surfaces niche programs counselors would otherwise dig for by hand.

The system has three parts:
- **Offline data pipeline.** Builds college knowledge once per college and refreshes it on a schedule: official data, the Common Data Set (CDS), and a deep but filtered crawl of each college's site.
- **Per-request matching.** When a counselor clicks Build, the student's form answers become targets and weights. Odds pick each school's band (reach, target, likely). A match score ranks schools inside each band. Sonnet picks 12 to 15 and writes cited reasons.
- **Learning.** Every keep, remove and add is logged. Weights move slowly toward what counselors actually choose, with strong guards against small samples.

**Principles**
- Slow, costly work happens offline. Per-request work is SQL plus one model call.
- Every fact has a source and, for scraped facts, a verbatim quote. No quote, no fact.
- Unknown is never treated as zero.
- Odds decide the band only. No school is removed for low odds; only the student's own dealbreakers remove schools.
- Official data beats counselor notes, which beat licensed reviews, which beat college websites. Websites are trusted for what exists, not for how good it is.

## Parameters and attributes

Students weight 17 parameters; each parameter is scored from at most 2 measurable attributes, and most attributes come from official data.

**Three levels**
- **Parameter:** what the student weights ("Campus culture"). Its value for a school is the average of its attributes.
- **Attribute:** a measurable trait under a parameter (greek_life), 0 to 1, stored with its source.
- **Preference:** the student's target and weight for a parameter, from the form.

**Rules for an attribute.** It must be measurable, have an honest source, vary across colleges, be something a student can prefer, and not overlap another attribute. Maximum 2 per parameter.

**Attribute types**

| Type | Scoring | Examples |
|---|---|---|
| More is better | Higher value scores higher | Grad rate, % need met |
| Lower is better | Lower value scores higher | Net price, crime rate |
| Closer to target | Score falls with distance from the student's target; multi-select = distance to nearest selected option | Size, setting, class size |
| Existence + strength | No = 0 (hard filter if dealbreaker), unknown = skipped, yes = strength (neutral 0.5 if strength unknown) | Co-op, research, honors, Greek life |

**The 17 parameters**

| # | Parameter | Attributes | Type | Source |
|---|---|---|---|---|
| 1 | Net cost | Avg net price for the student's income range | Lower | Scorecard |
| 2 | Financial aid | % need met; % receiving merit; avg merit award (composite) | More | CDS H2, H2A |
| 3 | Program availability | Offers one of the student's majors | Hard filter | IPEDS + aliases |
| 4 | Program quality | Degrees awarded in the major; earnings for the major (composite) | More | IPEDS, Scorecard |
| 5 | Academic environment | % classes under 20; student-faculty ratio | Closer | CDS I-3, IPEDS |
| 6 | Academic flexibility | Size of required core; major-switch limits | Closer | Scraped |
| 7 | Experiential learning | Research (composite); study abroad | Existence + strength | Scraped, catalog |
| 8 | Internships and co-op | % participating; co-op required or optional; paid share (composite) | Existence + strength | Career reports, scraped |
| 9 | Career outcomes and networking | Earnings for the major; employment rate | More | Scorecard, career reports |
| 10 | Graduation and success | 4-year grad rate; retention | More | IPEDS |
| 11 | Location and transportation | Region; distance from home | Closer | Catalog, computed |
| 12 | Setting | City, suburb, college town, rural | Closer | IPEDS |
| 13 | Size | Undergrad enrollment | Closer | IPEDS |
| 14 | Culture | % in Greek life; athletics division | Closer, existence + strength | CDS F1, IPEDS |
| 15 | Safety | Crimes per 1,000 students | Lower | Clery Act data |
| 16 | Housing and dining | % living on campus; housing guarantee years | Closer | CDS F1, scraped |
| 17 | Support services | First-gen, disability, tutoring, mental health programs | Existence + strength | Scraped, counselor notes |

Extracurriculars are not a fixed parameter. They are matched through the opportunity catalog (embeddings).

**Composites.** An attribute with several strength factors blends at most 3, each normalized to 0 to 1 by percentile rank across colleges, with fixed internal weights set by the team in the contract file. Unknown factors are skipped and the rest rescaled. Each factor is stored separately so weights can change without re-scraping. Example: research = 0.6 × % participating + 0.25 × programs per 1,000 undergrads (log scale) + 0.15 × first-year access.

**Known limits**
- Program quality and career outcomes use the student's major, so they are computed at request time.
- Culture is only partly measurable; vibe comes from free-text embeddings and, later, counselor notes.
- Clery counts reported crimes, so good reporting can look less safe. Low confidence, low default weight.
- Universal parameters (safety, support, graduation) get lower default weights than taste parameters, so lists stay personal instead of drifting toward a hidden prestige score.

## Majors

Majors match on federal CIP codes, display each college's own name, and send one-of-a-kind programs to the opportunity catalog.

**CIP hierarchy.** The Classification of Instructional Programs (NCES) lists every program in 3 levels: family (26, Biological Sciences), group (26.13), specific major (26.1302, Marine Biology and Biological Oceanography). The form's major search covers the full 6-digit list.

| Match level | Credit |
|---|---|
| Same 6-digit code | 1.0 |
| Same 4-digit group | 0.7 |
| Same 2-digit family | 0.4 |

**Three layers**

| Layer | What | Source | Used for |
|---|---|---|---|
| 1. Standard majors | CIP codes a college offers | IPEDS completions (degrees awarded per 6-digit CIP) | Availability, quality |
| 2. College's own names | Local name mapped to a CIP code, e.g. a renamed computing major | Crawled majors list; Haiku maps to nearest CIP with a quote | Display the college's name on the list |
| 3. Unique programs | Tracks, interdisciplinary and one-of-a-kind programs with no good CIP fit | Opportunity catalog | Opportunity score, plus the form's optional "programs you'd love" question |

**Ranked majors.** Students give up to 3 ranked majors (#2 and #3 optional). Availability passes if the school offers any of them. Quality = best of the three, weighted #1 × 1.0, #2 × 0.7, #3 × 0.4. Career outcomes use #1. "Undecided" asks for broad interest areas instead and raises the flexibility weight.

**Gaps and safeguards**
- IPEDS lists only majors with graduates; brand-new majors come from the crawl.
- Search needs a synonym list ("CS", "bio", "poli sci"). Pre-med and pre-law are tracks, not majors: they map to Layer 3 plus related majors, and the UI says so.
- Layer 2 mappings will have errors. Counselors fix a mapping in one click, and the correction is kept, following the catalog change proposal pattern.

## Data pipeline

The pipeline crawls wide, filters for free, and pays for AI only on pages that look like programs; official data and the CDS fill the numbers.

**Sources, in priority order.** Official data (IPEDS, Scorecard, CDS, Clery) → counselor notes → licensed reviews → college websites (for what exists only). Review and ranking sites (Niche, RateMyProfessors, rankings) are used only under a license or partnership; most forbid scraping.

**Crawl: three stages**
- **Crawl wide (no AI).** Collect every page URL and title from sitemaps and internal links. Own domain only, respects robots.txt, 1 request per second per host.
- **Filter (free, local).** Keep URLs like /programs/, /centers/, /institutes/, /research/, /fellowships/, /scholars/; drop /news/, /events/, scores, directories. Then compare each page's title and first paragraph to "an academic program or opportunity students can join" with gte-small.
- **Extract (Haiku).** Up to 200 surviving pages per college. Grounded: every item needs a verbatim quote from its page or it is dropped. Duplicates across pages are merged. Fetch is tiered: plain fetch first, headless browser only for pages that return little text.

**Common Data Set**
- Scope: 50 to 100 colleges first, chosen by counselor use (rosterColleges), then top-ranked schools.
- CDS links collected by hand into a CSV keyed by IPEDS unitid (never by name).
- Excel files read directly; PDFs go through text extraction and a fixed Haiku template where every number must appear in the text.
- Sections: C1 (applicants, admits), C9 (SAT/ACT 25th to 75th), C11 to C12 (GPA), C21 to C22 (ED/EA), F1 (housing, Greek life), H2 and H2A (aid), I-3 (class sizes).
- Output goes to a review file first; a person checks it; an idempotent import script upserts it.

**Storage**

| Table | Holds |
|---|---|
| college_cds | Raw CDS numbers by college and year |
| college_core_features | Attribute values (0 to 1) with source_type (ipeds, cds, scraped, counselor), source_year, quote, source_url |
| college_opportunities | Programs: name, category, short description, quote, URL, embedding (384), first_seen_at, last_seen_at, active |
| college_major_aliases | college_id, local name, CIP code, quote |
| college_source_pages | URL, content hash, text size, fetched_at |

Raw numbers stay separate from 0 to 1 values, so scoring anchors can change by recomputing instead of re-extracting.

**Refresh**
- Weekly in spring and summer, monthly otherwise.
- Check Last-Modified or ETag first, then a hash of the clean text; re-extract only changed pages.
- New programs are added, seen ones updated, programs missing two runs in a row marked inactive, never deleted.
- A college a counselor adds with no data joins the queue automatically.
- Each run reports yield per college (pages, programs, features found) and flags low-yield sites.

## Student form

One optional 5 to 8 minute form replaces the 26-card sort and turns each parameter into a target and a weight.

**Importance (single-select, every parameter)**

| Answer | Becomes |
|---|---|
| Dealbreaker | Hard filter (only where allowed below) |
| Very important | Weight 1.0 |
| Somewhat | Weight 0.5 |
| Don't care | Weight 0; follow-up skipped |

Follow-ups use concrete options, mostly multi-select. A school matching any selected option scores 1.0; otherwise credit falls with distance to the nearest selected option. Selecting every option counts as Don't care.

**Questions**

| Section | Parameter | Follow-up | Options | Dealbreaker |
|---|---|---|---|---|
| Academics | Majors (3, 4) | Up to 3 ranked majors | Searchable CIP list with nicknames; Undecided → interest areas | Yes |
| Academics | Academic environment | Class size | Mostly under 20 · 20 to 50 · Mix · Big lectures fine | No |
| Academics | Flexibility | Structure | Set core · Some requirements · Open curriculum · Easy to switch majors | No |
| Academics | Experiential learning | What you want | Research in year 1 · Research later · Study abroad · Hands-on/lab projects · Capstone/thesis | No |
| Money | Net cost | Household income range | 5 ranges + Prefer not to say (single) | Yes (max budget) |
| Money | Financial aid | Aid types | Need-based · Merit · Athletic · Work-study | No |
| Career | Internships and co-op | Work experience | Required co-op · Optional co-op · Summer internships · Not needed | No |
| Career | Career outcomes | Importance only (uses major #1) |  | No |
| Career | Graduation and success | Importance only |  | No |
| Place | Location | Where | Regions/states map + max distance from home | Yes |
| Place | Setting | Surroundings | Big city · Small city · Suburb · College town · Rural | Yes |
| Place | Size | Undergrads | Under 2k · 2 to 5k · 5 to 15k · 15 to 30k · 30k+ | No |
| Campus life | Culture | Greek life, big sports, arts scene, outdoors | Want · Neutral · Avoid (single per row) | No |
| Campus life | Safety | Importance only |  | No |
| Campus life | Housing and dining | Housing | 4-year guarantee · First year only · Off-campus fine · Apartment-style | No |
| Campus life | Support services | Which | First-gen · Disability · Tutoring · Mental health · Career coaching | No |

**Finish section (all optional)**
- **Pick your top 3 priorities** from everything above. Those 3 get a weight boost, which breaks ties when a student marks everything Very important.
- **Are there any programs, majors or opportunities not listed that you'd love to be part of?** Free text ("marine mammal research", "music tech", "semester at sea"). Embedded and matched directly against the opportunity catalog (Layer 3).
- **Describe your ideal college in a sentence.** Free text for vibe ("artsy, quirky, near the ocean"), embedded into the interest vector.

**Rules**
- No form → neutral defaults: universal parameters at equal weight, taste parameters at 0.
- Answers are used as given, with 25% slack toward the student's average. Uniform answers (nearly everything the same) are flagged to the counselor, not auto-corrected.
- Income is optional and can be filled privately by the counselor; ranges only, never an exact figure.
- Counselors can fill or edit the form with the student.
- When dealbreakers empty the list, the existing relax order applies and the counselor sees which dealbreaker was relaxed.

## Scoring and ranking

Odds place each school in a band; a match score of 50% parameters and 50% opportunities orders schools inside each band.

**1. Odds and band.** Odds use the odds ratio so they never pass 100%:

```
ratio = a / (1 - a) × e^(0.35·s + 0.35·g)        odds = ratio / (1 + ratio)
```

Here a is the admit rate, s = (student SAT − school SAT middle) ÷ 80, and g = (student GPA − school GPA middle) ÷ 0.2. GPA middles come from CDS C11 to C12. Odds are capped at 90%.
- Admit rate under 25%, or odds under 35% → reach. 35 to 70% → target. Over 70% → likely.
- Labels are estimates, shown to counselors; student-facing wording is softer.
- The 0.35, 80 and 0.2 constants are hand-set and get fitted later from the outcomes table.

**2. Parameter score.** For each parameter: its value for the school (average of its attributes, by type), times the student's weight. Sum over known parameters, divide by the sum of weights over those parameters. Unknown parameters are skipped, never scored as 0.

**3. Opportunity score.** Cosine similarity between the student's interest vector (majors, "programs you'd love", ideal-college sentence) and the school's active programs, times category weight (academic program 1.0, research 0.9, career 0.8, global 0.6, community and arts/athletics 0.4). Average of the top 3 only, so big websites don't win by volume. Converted to a percentile rank across candidates.

**4. Final score and ranking.** Final = 0.5 × parameter score + 0.5 × opportunity score; if one is missing, the other is used alone. Schools are sorted by final score inside each band. Schools with no data yet keep odds order after scored schools.

**5. Sonnet writes.** The top 40 schools go to Sonnet with their best programs and quotes. It picks 12 to 15 and writes one reason each. Code checks that every cited program is in the payload; anything else is dropped.

Matching runs behind a per-counselor flag (review fix 5), on for our test counselor first.

## Learning

Weights start neutral and move only slowly toward what counselors choose; global learning waits for 10 counselors.

**Logging (live since slice a).** Every list shown is logged with each school's position, band and scores. Every add and remove is logged with its source (list builder, manual, AxIS) and linked to the list that showed it within 30 days. Team, demo and test firms (exclude_from_learning) are not logged.

**Levels**

| Level | Starts when | Affects |
|---|---|---|
| Prior (hand-set) | Now | Everyone |
| Per-counselor | Enough of that counselor's own choices | Only their lists |
| Global learned | At least 10 counselors, each with at least 50 choices | Everyone, gradually |

**Guards**
- **Shrinkage.** Learned share = n ÷ (n + k), k = 50: 17% at 10 counselors, 50% at 50, 67% at 100.
- **One counselor, one vote.** Each counselor's data counts equally, whatever their volume.
- **Per-feature evidence.** A weight moves only on its own evidence; rarely seen features stay near the prior.
- **Cap.** Early on, no learned weight moves more than ±0.2 from the prior.
- **Time decay.** Older choices count less, so early habits fade.
- **Position bias.** Position is logged so keeps at the top of a list can be discounted.
- **Student first.** Learned counselor habits never override a student's own stated preferences.

The model is logistic regression on kept versus removed, with each school's attribute values as inputs. All thresholds live in one config file.

## Open decisions and build order

Build the cheap-to-change-later pieces last: schema and odds first, then data, then the form and matching.

**Build order**
- Schema: source_type and source_year on college_core_features; college_cds and college_major_aliases tables.
- Odds fix: odds-ratio formula, under-25% rule, 90% cap.
- Contract update: 17 parameters, attribute types, composite weights, CIP match credits.
- CDS: hand-collected links for 50 to 100 colleges → extract → review file → import.
- Crawl v2: wide crawl, free filter, up to 200 extracted pages per college, major aliases.
- Student form, replacing the card sort.
- Matching v2 on the new parameters, behind the per-counselor flag; test counselor first.
- Testing: test firm with 5 to 10 fake students, a golden set of 10 to 15 personas, blind old-versus-new comparisons with a counselor.
- Learning, once the gate is met.

**Open decisions**
- Composite internal weights for research, internships, program quality, aid and career outcomes
- Default weights for universal versus taste parameters
- Licensing or partnership for review data (Niche or similar)
- Counselor school notes: format and where counselors enter them
- ~~Whether students see reach, target, likely labels~~ Decided 2026-12-22: the counselor chooses (phase 3 switch)
- Per-counselor learning threshold (number of choices)
- Embedding model upgrade, decided by golden-set results
