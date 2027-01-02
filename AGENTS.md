# Meridies Backend — Agent Guide

> **Repo:** `MeridiesAI/meridies-backend` · **Deploy:** Railway API
>
> Read the monorepo onboarding doc at `MeridiesAI/context` (`README.md`) for cross-repo conventions.

## What this repo is

**The API for Meridies.** Fastify 5, Node ≥20, ESM, TypeScript strict.

Auth, profiles, invites, student records, deadlines, financial aid,
accountability, the opportunity concierge, and all Anthropic AI routes for the
production app (`meridies-app`). Since the v10 sync it also serves what the
Demo v10 product shows: My Work Queue, pins, admission outcomes and alumni,
referrals, Mass invite, the student page's four sections (College list,
Application, Financial aid, Communication), Colleges search and Build College
Lists, Events Hub, Contact Pipeline with its Payment Tracker, Management, email
templates and the Calendar feed. SV Demo v2 adds the signed-in student's own
view: overview and preferences, a read-only strength profile, their To-Do,
My documents and Profile Update (see "The student view" below). `meridies-demo` is the source of truth for
what these look like and do; this repo makes them real.

## Architecture — this is now the shipped state, not a target

The auth seam is closed. There is one database: the Supabase project
`kerstlpuvpmstiavxblv`. Prisma and `@fastify/jwt` are gone, along with the
separate Postgres they pointed at.

```
src/
├── index.ts, app.ts, env.ts
├── plugins/
│   ├── supabaseAuth.ts    # verifies Supabase JWTs against the project JWKS
│   └── rateLimit.ts       # @fastify/rate-limit, per-user then per-IP
├── lib/
│   ├── supabase.ts        # userClient (RLS applies) / serviceClient (bypasses)
│   ├── keepAlive.ts       # connections to Supabase stay open 60 s between requests (Node's fetch closes them after 4)
│   ├── bearer.ts          # the one place a token's signature is checked; a good token's claims are reused for up to a minute
│   ├── access.ts          # counselor approval: the one definition (request gate + jobs)
│   ├── mfaGate.ts         # two-step login enforced: an aal1 token of a user with a verified factor is 401 mfa_required (the database agrees, 20261215000002)
│   ├── accessReview.ts    # the emailed one-time review link, its page and email
│   ├── guards.ts          # requireRole, assertCanView/EditStudent, resolveStudentId
│   ├── studentReads.ts    # one student's data in one trip, the view check in the same answer. See below
│   ├── collection.ts      # generates the student-scoped CRUD routes
│   ├── classRank.ts       # weighted GPA -> percentile, or null. See below
│   ├── polygonHistory.ts  # buckets the recorded axis history; never invents one
│   ├── preferences.ts     # the card-sort read-out
│   ├── invites.ts         # invite tokens (shared by /invites and /roster), intake fields
│   ├── limits.ts          # DB-backed rate limits + spend quotas
│   ├── accountability.ts  # stall detection, escalation sweep, anti-spam throttle
│   ├── sweepSchedule.ts   # scheduled sweep: every counselor, under a Postgres lease
│   ├── anthropic.ts       # model wrapper, ai_runs audit, essay guardrails
│   ├── proseGuard.ts      # the essay gate on streamed answers and AxIS cards: narrative and first-person caps
│   ├── proxyTrust.ts      # how many proxy hops request.ip trusts (TRUST_PROXY_HOPS, else by deployment)
│   ├── anthropicKeyCheck.ts # /health's key check: only a 401/403 marks the key bad, cached
│   ├── email.ts           # Resend email + Twilio SMS, message_deliveries audit
│   ├── links.ts           # the ONLY user-supplied-URL fetch — see below
│   ├── linkText.ts        # a read link's page text for AxIS: stored with the digest, served under the AI switches
│   ├── oauth.ts           # Google/Microsoft/Zoom OAuth (code + PKCE), token refresh/revoke
│   ├── tokenCrypto.ts     # AES-256-GCM for tokens at rest (INTEGRATION_TOKEN_KEY)
│   ├── suiteApi.ts        # Drive/OneDrive files, Calendar events with Meet/Teams, Zoom meetings
│   ├── liveDocuments.ts   # live edit times of linked files, for the task tracker
│   ├── documentGuess.ts   # the type guess (imports and every upload): printed phrases, text shape, filename, Google type; no model
│   ├── documentSort.ts    # Files auto-sort: the guess for bytes (POST /files/documents/guess) or a stored object (an upload with no kind)
│   ├── documentExtraction.ts # confirmed files to text: durable queue, 2-minute leases, recovery, retry
│   ├── pdfText.ts         # PDF text in a capped worker thread (+ pdfText.extract / .options / .worker); unpdf 1.8.1. Line breaks are kept (`pageTextFromItems`: PDF.js `hasEOL`, else a changed baseline), so a resume reads as its lines, not one blob
│   ├── serialize.ts       # rows -> the DTOs meridies-app declares
│   ├── parentAlertDelivery.ts # carries a queued parent alert; records what happened
│   ├── parentAlertDispatch.ts # the dispatch cron's sender for queued / due scheduled parent alerts; never one over 48 hours old
│   ├── massInvite.ts      # Mass invite: deterministic parse first, AxIS sorts second
│   ├── outcomes.ts        # admission outcomes read per high school; CDS flags only with data
│   ├── pastStudents.ts    # GET /alumni/analysis: alumni + GPA/scale, scores, activities, schools and results (pure)
│   ├── stories.ts         # application stories: the profile shape Match sends, filter values, fixed answer fields (pure)
│   ├── studentPage.ts     # info card, derived polygon scores, recorded-growth scrubber
│   ├── studentApplication.ts # College list board + Application DTOs and rules
│   ├── supplementDocs.ts  # supplement Google Docs under drive.file
│   ├── documentText.ts    # .txt/.md/.docx text on the server, for word counts (bounded work, linear scans)
│   ├── storageDownload.ts # a Storage object read up to a byte cap while streaming; never trusts size_bytes
│   ├── linearText.ts      # tag/block stripping and line trims in linear time, for text a user supplied
│   ├── studentAid.ts      # Financial aid page: FAFSA status + due date only, matching
│   ├── inviteDelivery.ts  # an invitation's (or a composer attempt's) delivery status, as the webhooks left it
│   ├── deliveryInsert.ts  # the delivery row insert, degrading while invitation_id or meeting_id is missing
│   ├── ics.ts             # RFC 5545 meeting invite files: stable UID, SEQUENCE, escaping, 75-octet folding
│   ├── meetingInvites.ts  # emailed meeting invites: who gets what, fail-closed recipients, sent after the response
│   ├── meetingCalendar.ts # a meeting's calendar event: only its owner's, only with the caller's own token
│   ├── calendarLink.ts    # the Google event's page (htmlLink) computed from the stored id + the connected address
│   ├── bookingSlots.ts    # student booking: free slots from weekly hours, busy time, buffer, notice (pure, DST-safe)
│   ├── booking.ts         # student booking: settings/types DTOs, the student's counselor, slots with busy time
│   ├── bookingWrite.ts    # student booking: book / reschedule / cancel rules and write order (injected I/O)
│   ├── bookingCalendar.ts # student booking: the ONE provider call with the counselor's token (see below)
│   ├── publicBooking.ts   # the public booking link: slug, which links answer, book (honeypot, caps, rollback), the follow-ups' words
│   ├── publicBookingStore.ts # the public booking link's migration probe and the busy time its bookings add
│   ├── publicBookingCancel.ts # a counselor cancels a public-link booking: rules, write order, the CANCEL email (injected I/O)
│   ├── studentMessages.ts # Communication composer: frozen recipients, gated delivery
│   ├── parentCopy.ts      # what a parent is told (email + text wording), who is reachable, safeFirstName; pure
│   ├── replyRouting.ts    # the r-<token>@REPLY_DOMAIN Reply-To for a (counselor, family member); never throws
│   ├── inboundEmail.ts    # a family's emailed reply: decode, strip the quote, place it, copy the counselor
│   ├── inboundSms.ts      # a family's text reply: keywords (STOP/START), whose number, place it
│   ├── languages.ts       # the closed list of 16 languages a family can be written to; the demo's and the app's file, copied
│   ├── smsSegments.ts    # a text's cost in segments (GSM-7 160/153, UCS-2 70/67) and the translated-text cap; the same file in the demo and app
│   ├── translate.ts       # Translate: the prompts, the checks on the model's answer (links and addresses kept exactly), looksEnglish, TRANSLATE_FAKE
│   ├── inboundTranslate.ts # a family's reply in English, written on its row by the webhooks; the retry sweep on the dispatch cron
│   ├── twilioNumbers.ts   # search/buy/release a consultant's own Twilio number
│   ├── collegeMatch.ts    # which catalog school a research link/file is about: host, admissions domains, path, page title
│   ├── collegeCatalog.ts  # the catalog in memory: search_colleges and match_college_names ported rule for rule (pure)
│   ├── collegeCatalogStore.ts # this process's copy of it: load, the once-a-minute version check, per-school records, eviction
│   ├── collegesV10.ts     # Colleges search query/cards, official stats + freshness, decision rounds, list builder
│   ├── scorecardCodes.ts  # labels for the coded Scorecard fields (Carnegie, predominant degree, completion windows)
│   ├── ingest/            # scorecard.ts (catalog), ipeds.ts (admission factors), curated.ts (team CSVs), events.ts (Events Hub CSV), collegePhotos.ts + wikimedia.ts (campus photos), linkCheck.ts, run.ts,
│   │                      #   collegeFeatures.ts + collegeFeaturesRun.ts + siteCrawl.ts (core features and opportunities from colleges' own pages)
│   ├── collegePhotos.ts   # a college's campus photo as every college surface serves it; null without the migration
│   ├── collegeLookup.ts   # Look up info & photo, the picture half: Commons by name, then the site's share images (up to 3)
│   ├── collegeSiteInfo.ts # Look up info & photo, the facts half: pages picked, one Haiku read, every fact kept only with a quote the pages contain
│   ├── collegeLookupRun.ts # the lookup's order and rules: 30-day cache, refresh, facts + picture at once, 45 s deadline; no db, no model client
│   ├── imageConvert.ts    # PNG/WebP/JPEG to a 1280 px and a 500 px JPEG with sharp 0.35.5 (loaded lazily; JPEG-only without it)
│   ├── eventsHub.ts       # Events Hub feed, recommendations, calendar saves
│   ├── eventReads.ts      # a listing read with its college, photo, logo and the caller's save in one select
│   ├── ifAvailable.ts     # a faster read or null: not in this database yet (remembered a minute) or out of time
│   ├── eventsDiscovery.ts # colleges' own upcoming events and visit pages, found and checked weekly
│   ├── rosterColleges.ts  # which colleges a roster's lists point at, most-listed first (topRosterColleges: across every roster)
│   ├── crm.ts             # the practice workspace (firm or solo) for pipeline/management
│   ├── branding.ts        # logo/banner/accent: scope, the branding bucket's URL and path rules, image sniffing
│   ├── studentAvatar.ts   # a student's photo: object path, the `storage:` reference, batch-signed read URLs, cleanup
│   ├── pipelineExtras.ts  # pipeline history/follow-ups: is the migration in, serializers, follow-up summaries
│   ├── polygonVisibility.ts # who hid the student's strength profile (the student, their counselor)
│   ├── polygonEstimate.ts # Estimate with AI: the scoring prompt (anchored to the admitted-student polygon's scale), the schema, cleanEstimate (pure)
│   ├── resume.ts          # resume builder: the older bullet drafting prompt and the checks on its answer
│   ├── collegeAccessibility.ts # Accessibility & Support: the shared record, a practice's override on top, the 180-day stale rule, the research job (every field quote-checked, sourced; never the IPEDS percent)
│   ├── ingest/ipedsCompletions.ts # IPEDS Completions (C<year>_A): bachelor's degrees per 6-digit CIP into college_completions (list builder v2)
│   ├── ingest/ipedsAccessibility.ts # the IPEDS percent registered with disability services: CSV, row reading, the insert/update plan (the variable name is an argument, never guessed)
│   ├── resumeImport.ts    # resume import: an existing resume's lines sorted into the builder's document; every value must be a piece of the resume's own text, lines left out come back as unplaced
│   ├── resumeDoc.ts       # resume builder v2: the 8-format document schema (strict, 60000 bytes) and Polish (prompt, schema, the number guard)
│   ├── activityAlignment.ts # Coherence: research / service / competitions and the declared major, no model
│   ├── activityListImport.ts # an activity list in Files -> proposed Activities rows (a sheet's columns without a model; else AxIS); stores nothing
│   ├── pipelineSequences.ts # pipeline email sequences: is the migration in, send times, the dispatcher
│   ├── blasts.ts          # email blasts: filters to people, delivery, the scheduled-blast dispatcher
│   ├── guardianRoster.ts  # the parents directory: query, join to students, order, cursor paging, formula-safe CSV; pure
│   ├── myGuardians.ts     # a student's own parents (/me/guardians): validation, who may change what, the store
│   ├── parentNotice.ts    # the email a parent gets when a student adds them: once per address, RESEND_PARENTS_FROM, the account link
│   ├── parentAccounts.ts  # parent accounts, pure: tokens, the invitation's words, the chip's states, the Parent view's shape
│   ├── parentInvites.ts   # parent accounts, I/O: mint a link (caller's client), Invite / Resend, chip status, redeem (service role)
│   ├── parentToCounselor.ts # a parent's "Message {counselor}" (Reply-To the parent, "From the family"); the parent's export
│   ├── stageTemplates.ts  # seasonal stage emails: the migration probes, the month-and-day rule, class years of a queued blast
│   ├── taskSets.ts        # saved task sets: item schema, relative due dates (offset or next month/day), class-year match
│   ├── caseloadTransfer.ts # caseload transfer: bodies, DTOs without addresses, emails, removal fallback
│   ├── payments.ts        # Payment Tracker arithmetic; nothing stored
│   ├── invoiceDocument.ts # the invoice layout: email (HTML + text), text message and pay page; formats, never computes
│   ├── invoiceSend.ts     # the invoice document/email builder and the draft's plan, shared by the routes and the crons
│   ├── invoiceSettings.ts # the practice's methods and look as an invoice reads them (degrades to defaults)
│   ├── invoiceSchedule.ts, invoiceComposer.ts, invoiceStyle.ts, paymentMethods.ts, packageTemplates.ts, invoiceCardFee.ts, contracts.ts, invoiceDrafts.ts # the composer's pure parts
│   ├── invoiceDispatch.ts # the scheduled-invoice and reminder crons
│   ├── contractDraft.ts   # drafted contracts, pure: outline, merge fields, render to text (byte-identical copy in meridies-demo and meridies-app)
│   ├── contractDraftApi.ts # drafted contracts: request bodies, signature PNG check, DTOs, the 503 mapper
│   ├── forumPosts.ts      # Student Forums, pure: the post rules (kinds, link policy, status machine); import-free; byte-identical copy in meridies-demo and meridies-app as lib/forumPosts.ts
│   ├── forums.ts          # Student Forums: row and DTO types, FORUM_COLUMNS, the author's name snapshot, the 503 mapper
│   ├── forumNotice.ts     # Student Forums: the notice to the author's assigned counselor (rate limited; never throws)
│   ├── stripeConnect.ts   # card payments: Stripe events -> actions, the card payment row, pay link rules (pure)
│   ├── stripePractice.ts  # card payments: Stripe client, migration probe, the practice's account, pay link tokens
│   ├── practiceFolders.ts # the two practice system folders, created lazily
│   ├── calendarFeed.ts    # the Calendar's one feed of everything dated
│   ├── recurrence.ts      # repeating series date maths: presets, count/until, the limits, wall-clock instants across DST (pure)
│   ├── seriesSchema.ts    # seriesReady: is series_id there (20261129000003); the feed and the series routes ask first
│   ├── seriesInvites.ts   # ONE invite round for a whole series change: one email per recipient listing the dates
│   ├── calendarIcal.ts    # the subscribed feed: token hashing, the counselor's .ics under the service role
│   ├── practiceSettings.ts # Data & privacy switches, enforced (AI summaries, document reading, report sharing, students' AI tools)
│   ├── studentListFit.ts   # the Reach / Target / Safety tag on a school a student added from Build College Lists (server-computed)
│   ├── listLearning.ts    # list-builder learning: what Build College Lists showed and what was added/removed/recommended (service role, never awaited)
│   ├── listContract.ts    # the list-match contract: core features, opportunity categories, card -> feature map, match and learning numbers (definitions only)
│   ├── listLearnedWeights.ts # list builder v2 learning: samples, logistic fit, guards, the offline job's store, the read path (LIST_LEARNED_WEIGHTS)
│   ├── listMatch.ts       # list matching (LIST_MATCH_ENABLED): student weights, core/opportunity/final scores, order inside a band, the explain check (pure)
│   ├── listMatchLoad.ts   # list matching's reads: the student's record, the cached interest vector, core features, the opportunities RPC; the per-counselor v2 switch
│   ├── featurePrecedence.ts # list builder v2: which source's value a college attribute takes (official > counselor note > licensed > scraped) (pure)
│   ├── ingest/officialFeatures.ts # list builder v2: athletics division (EADA), campus safety (Clery), airport access (computed) into college_feature_values
│   ├── listPrivacy.ts     # list builder v2: keeps the income range and support services out of log rows, prompts and written reasons (pure)
│   ├── listV2Odds.ts      # list builder v2: odds from the admit rate and the student's distance from the school's mids; bands (pure)
│   ├── cipCodes.ts, cipMatch.ts # list builder v2: NCES CIP 2020 4-digit groups (generated) and a typed major to groups (pure)
│   ├── listV2Score.ts     # list builder v2: official parameters, the thin-data-safe score, percentile blend, what is logged (pure)
│   ├── listV2.ts          # list builder v2: dealbreakers with unknown kept, relax order with Region, bands, quotas (pure)
│   ├── listV2Load.ts      # list builder v2: its reads (answers + form as the caller, stats, programs in one list_v2_programs call, attributes with counselor notes) on top of v1's loader
│   ├── listV2Params.ts    # list builder v2: the 17 parameters, attributes, types, defaults, CIP credit, attribute-type scoring (pure)
│   ├── listV2Form.ts      # list builder v2: the form answers' type and formAnswersToPreferences (weights, targets, slack, top 3, uniform) (pure)
│   ├── listV2Plan.ts      # list builder v2: the scoring wiring the route and the evals share (form path / card path, what is logged, the version)
│   ├── listV2Labels.ts    # list builder v2: may this student see reach/target/likely (their counselor's switch); one unlabelled list when not
│   ├── fitColumns.ts      # list builder v2: the band columns no client reads (20261230100001); the client column lists and the service-role put-back
│   ├── majorSearch.ts     # list builder v2: major search (tracks, synonyms, CIP families and groups) for the form (pure)
│   ├── cip6Titles.ts, cip6.ts # list builder v2: every 6-digit CIP 2020 program (generated) and its lookup/search (pure)
│   ├── listV2Completions.ts # list builder v2: 6-digit bachelor's programs per school (IPEDS Completions) in one list_v2_completions call; not wired in yet

│   ├── listV2Load.ts      # list builder v2: its reads (answers as the caller, stats, programs in one list_v2_programs call) on top of v1's loader
│   ├── cds/               # list builder v2: Common Data Set fields, Excel read, PDF verbatim check, review CSV, derive, import plan, odds overrides, links file
│   ├── embeddings.ts      # in-process text embeddings (Supabase/gte-small, 384, fp32) for college_opportunities; model downloaded on first use
│   ├── studentToolPrompts.ts # the student-addressed system prompts and filters for the AI tools a student may run (the counselor's are asserted unchanged)
│   ├── heartbeat.ts       # job_heartbeats: each cron's last clean run, for /internal/status
│   ├── accountDeletion.ts # DELETE /account's preconditions (deletionBlocker) and its one deletion path (deleteAccount)
│   ├── accountClosure.ts  # Leave Meridies: 30-day grace dates, the closure DTO and emails, the purge (off by default)
│   ├── axisChatExport.ts  # AxIS chats in the data exports: the caller's own, four parts, file text budgeted
│   ├── collegeIntel.ts    # NL search filters, proposal rules, the per-student summary (no model)
│   ├── catalogProposals.ts # cited proposals from a school's own pages: page picking, quote grounding, fact keys (+ Run, Fake)
│   ├── studentView.ts     # the student's own preferences (banner, theme, reminder channels)
│   ├── profileUpdates.ts  # Profile Update: draft validation, completeness, filing into the sheets
│   ├── intakeFills.ts     # what the onboarding questionnaire filled, for the info card and sheet marks
│   ├── gpa.ts             # GPA scale: fourPointGpa, null for non-4/5-point scales
│   ├── imports/           # import pipeline: worker pool + role check, job runner, name rule, textShapes (linear cell checks);
│   │                      #   step 2: parse (capped child process), profile + masking, plan + presets + AI mapping,
│   │                      #   rows + matching, staging, review, invitations, retention, rollout flag
│   ├── context/           # the AI context layer: allowlist, section loaders, packing, document rule
│   ├── research/          # research: brief + identity filter, prompts, citation keeper, run, accept, test double
│   ├── submissionReview.ts # AxIS checks a handed-in file against its task, moves the task, notifies
│   ├── meetingSummary.ts  # AI meeting-note summaries: body bounds, prompt, cleanSummary (drops unstated figures and invented action items), transcript map-reduce
│   ├── transcript.ts      # meeting transcripts: VTT/SRT/pasted text to speaker turns, neutral speaker labels, parts for the map-reduce
│   ├── studentReminders.ts # due-tomorrow reminders on the student's own text/email channels
│   ├── axis/              # AxIS v2 on Haiku 5.5: understanding in code, direct answers, planner, loop, grounding, memory, fail-safes
│   │   ├── drafts/        # activity drafts: normalizers, provenance, the draft's state (draft_rows), sorter, write path, status lines
│   │   ├── clock.ts       # AxIS's "now"; AXIS_EVAL_CLOCK moves it forward for the evals (local stack only)
│   │   └── ops/           # what AxIS can change: the operation catalog, run through this API as the counselor
│   └── errors.ts, chat.ts
├── routes/
│   ├── imports.ts         # import requests, held-data queue, status, sweep (thin)
│   ├── aiContext.ts       # /students/:id/ai-context   what AxIS sees for a student (counselor)
│   ├── research.ts        # /students/:id/research/:feature, /recommendations   research and its results (counselor)
│   ├── health.ts, auth.ts, invites.ts, students.ts, deadlines.ts
│   ├── records.ts, intake.ts, aid.ts, accountability.ts
│   ├── tasks.ts, files.ts, blasts.ts, firms.ts, colleges.ts
│   ├── branding.ts        # /branding     logo, banner, accent colour (firm or solo); signed image uploads
│   ├── studentAvatar.ts   # /students/:id/avatar   a student's profile picture: signed upload, save, remove
│   ├── preferences.ts, meetings.ts, notifications.ts
│   ├── integrations.ts, reports.ts, roster.ts
│   ├── opportunities.ts, ai.ts, chat.ts
│   ├── axis.ts            # /axis         AxIS v2 turn (SSE), cache pre-warm, proposals (counselor)
│   ├── workItems.ts       # /work-items   My Work Queue
│   ├── pins.ts            # /pins         pinned students, per consultant
│   ├── outcomes.ts        # /outcomes, /alumni   outcomes, Close cycle, alumni
│   ├── referrals.ts       # /referrals    post-application referrals
│   ├── overviewSummaries.ts # /overview   Overview card summaries, one request
│   ├── application.ts     # /application  College list + Application sections
│   ├── applicationAi.ts   # /application  their AxIS calls (lists, coherence, activities)
│   ├── studentPage.ts     # /student-page info card, polygon, private note
│   ├── studentAid.ts      # /student-aid  Financial aid page, scholarship matching
│   ├── schoolScholarships.ts # /scholarships/internal, /colleges/:id/scholarships   a school's own awards (counselor)
│   ├── communication.ts   # /communication composer; /communication/internal/dispatch (cron)
│   ├── messaging.ts       # /messaging    a consultant's own texting number: find, buy
│   ├── collegesV10.ts     # /colleges     search (from memory, else the search_colleges RPC), filters, profile extras, list builder
│   ├── collegeAi.ts       # /ai           college research, Build College Lists bar
│   ├── meetingSummary.ts  # /ai/meeting-summary   a counselor's pasted notes -> a draft summary + action items (stores nothing)
│   ├── events.ts          # /events       Events Hub
│   ├── myEvents.ts        # /me/events    the student's Events tab
│   ├── myGuardians.ts     # /me/guardians the student's parents: list, add, edit, remove (their own additions)
│   ├── parent.ts          # /parent       the read-only Parent view (parent accounts only): children, a child's view, message the counselor
│   ├── parentInvites.ts   # /parent-invites  counselor Invite / Resend; public preview and accept (token in the body)
│   ├── pipeline.ts        # /pipeline     Contact Pipeline + Payment Tracker
│   ├── pipelineActivity.ts # /pipeline    contact timeline + follow-ups
│   ├── collegeAccessibility.ts # /colleges/:id/accessibility (+ /research, /override)   disability services and learning support for a college
│   ├── listForm.ts        # /students/:id/list-form (+ /private), /colleges/majors/search, /colleges/list-builder/settings, /colleges/:id/counselor-note   list builder v2's form and counselor pieces
│   ├── learningSupport.ts # /students/:id/learning-support   a student's PRIVATE learning-support note: the student's own Consultant only
│   ├── resume.ts          # /resume       the resume the student and their Consultant share: save, read, Polish, Import, draft bullets
│   ├── pipelineSequences.ts # /pipeline   email sequences and enrollments
│   ├── pipelineUnsubscribe.ts # /pipeline/unsubscribe/:token   public one-click opt-out
│   ├── pipelineStripe.ts  # /pipeline/stripe   card payments: status, Connect (Stripe onboarding)
│   ├── pay.ts             # /pay/:token   public: an invoice's pay link, opens Stripe Checkout
│   ├── agreements.ts      # /agreements (counselor) + /agree/:token (public): typed-name acceptance, OFF unless AGREEMENTS_ENABLED=true
│   ├── contractHub.ts     # /contract-hub  Contract Hub: PDFs, signers, fields; public /contract-hub/sign/:token
│   ├── contractDrafts.ts  # /pipeline/contract-drafts + /pipeline/signature   drafted contracts and the consultant's saved signature
│   ├── forums.ts          # /me/forums, /forums/review   Student Forums: students post about a college, the author's assigned counselor approves
│   ├── stripeWebhook.ts   # /webhooks/stripe   Connect webhook: card payments, refunds, account status
│   ├── management.ts      # /management   consultants, consultant tasks, staff blast, caseload transfer
│   ├── emailTemplates.ts  # /email-templates per-consultant templates, AxIS drafts
│   ├── taskSets.ts        # /task-sets   saved task sets: CRUD, apply to students or a class year
│   ├── search.ts          # /search       top-bar search: students, invited students, colleges, work items
│   ├── resources.ts       # /resources    resource library, pins, resource -> deadline, cited Q&A
│   ├── collegeIntel.ts    # /colleges     AI search, cited research, catalog proposals, student summary
│   ├── settings.ts        # /settings     Data & privacy (practice_settings)
│   ├── account.ts         # /account      data export (self, a student, batches of 25, a roster Sheet), account deletion
│   ├── guardians.ts       # /guardians    the parents directory (read-only list + CSV), counselor
│   ├── accessReview.ts    # /access-review/:token   Meridies approves a pending counselor
│   ├── webhooks.ts        # /webhooks     Resend + Twilio delivery status, and families' replies (signed)
│   ├── calendar.ts        # /calendar     feed, event types, practice events (and repeating ones: /events/series)
│   ├── calendarIcal.ts    # /calendar/ical  the subscribed feed: public .ics by token, make/rotate/revoke the URL
│   ├── booking.ts         # /booking      a counselor's booking settings and meeting types; read/cancel a public-link booking
│   ├── studentBooking.ts  # /me/booking   a student's types, free slots; book, move, cancel their own meetings
│   ├── publicBooking.ts   # /public/book/:slug   public: a counselor's share link, its slots, book one (no account)
│   ├── me.ts              # /me           the student view: overview, preferences, settings, polygon (read-only)
│   ├── profileUpdates.ts  # /profile-updates  Profile Update (AxIS); /students/:id/profile-updates
│   └── internal.ts        # CRON_SECRET machine routes (sweep, catalog, link check, events, photos, imports, catalog proposals)
└── supabase/migrations/   # the schema — this repo owns it
```

### The two Supabase clients — pick deliberately

- **`request.db`** (anon key + the caller's JWT) — nearly everything. Queries run
  as that user, so RLS is the backstop under the handler's own checks.
- **`serviceClient()`** (service role, bypasses RLS) — only for work a user may
  not do as themselves: the rate limiter, spend quotas, `ai_runs` / `audit_log`
  writes, outbound message delivery. **Never** hand it a client-supplied id
  without checking the relationship first.

**`request.profile` has no `profile` jsonb.** `authenticate` loads the
caller's row without the onboarding blob (up to 300 KB); a route that needs it
reads it with `loadProfileBlob` (`lib/ownProfile.ts`). A cheap point write may
start its limiter with `startLimit` (`lib/limits.ts`) so the limiter's round
trip overlaps the first reads; it must be awaited before anything is written.

Authorize in code *and* let RLS enforce it. A route that skips its check leaks
the shape of the answer (404 vs 403 vs empty list) even when RLS blocks the row.

**Don't lean on RLS to find a counselor's rows.** A list over all of a
counselor's students with no student filter makes Postgres read every
practice's rows and run the RLS helpers on each one, so the page slows down as
other practices grow (the speed test below caught the calendar feed and
`GET /tasks` doing this). Name the students: `caseloadStudentIds(request)`
(`lib/guards.ts`) returns exactly what `private.can_view_student` allows (the
roster, archived included, the students shared with them, and the caller), or
null past 250 ids, when the query runs unscoped as before. RLS still applies on top.
On the tables read for many students at once the policy itself now compares against the caller's list
(`student_id = any ((select private.viewable_student_ids())::uuid[])`, `20261223600002`: asked once per query, and
Postgres can find the rows by it), so an unfiltered list there reads its own rows only. Every other student table still
asks `can_view_student` per row. **When a table starts being listed across students, move its read policy to the list**,
with the row counts of `test/integration/rls-once-per-query.sql` as proof.
**The helpers are `language plpgsql` on purpose** (`20261223600001`): Postgres keeps their plans, while a nested
`language sql` SECURITY DEFINER function is planned again for every row (0.1 ms and up each). Keep them that way, keep
`is_counselor` the only definition of an approved counselor, write parameters as `function_name.parameter`, and run
`test/integration/rls-helpers-equivalence.sql` after changing one. Both proofs roll back; they need a local database, and
the policy one locks the tables while it runs, so give it a copy (`createdb` + `pg_dump`) when others share the database.
Better still, one trip: a SECURITY INVOKER function that names the students itself (`private.list_caseload_ids()`, no
cap) and answers the page's rows as one JSON value, which PostgREST's `max_rows` can't cut. `lib/listReads.ts`
(`listRead`) calls one and answers undefined while its migration isn't in, and the route then reads the older way;
`guardedRead` runs a student check beside the read instead of before it. In use (`20261223300001` to `03`): `GET /tasks`,
`/files/folders`, `/files/documents`, `/guardians/roster`, `/blasts/audiences` and every blast's audience, `/pipeline`,
`/pipeline/payments`, `/management`, `/management/firm-roster`. Inside such a function filter with `= any (an array)`,
never a join or `in (select ...)`: a join runs the RLS helper on the whole table first. An `.in(...)` filter over about
200 ids is a second trap: the local gateway answers 414 past an 8 KB address, and a reader that ignores the error shows
an empty list.
The calendar feed does not take that fallback, because it also runs on the service client for the subscribed feed,
where no RLS would hold it to the counselor's students. It reads `public.calendar_feed_rows` (`20261223200001`,
SECURITY INVOKER), which works the whole caseload out from the owner's id and names it in every student-spanning query:
**a table added there must be filtered by `v_ids` or the owner's own id.** Without the function (or when it runs past the
statement timeout: `lib/ifAvailable.ts`) `buildCalendarFeed({ db, ownerId, role, caseload }, q)` reads the tables itself:
it needs the caseload (`fullCaseloadStudentIds(db, counselorId)`, read page by page, never null; an array or a function
that loads it), throws without it, and reads in batches of `FEED_ID_CHUNK` (200) ids (at most `FEED_BATCH_CONCURRENCY`, 4,
in flight per build). Both ways feed one builder, so a change to what is read has to be made in both.

**Reading a page in one step.** `my_events_rows` (`GET /me/events`, `20261223200002`) and `work_queue_rows`
(`GET /work-items?includeDerived=true`, `20261223200003`) are the same idea: SECURITY INVOKER, "me" is `auth.uid()` and
never an argument, the route builds the answer, and `ifAvailable` falls back to the older reads until the migration is in.
In such a function, collect ids into arrays and compare with `= any(...)`: Postgres may run that before the RLS helpers,
while a join can make it check every row of the other table.
**Read a table once for everyone, not once per student.** The read policies on the tables in `20261223600002` compare
`student_id` with a list of everyone the caller may see. Named beside your own `student_id = any(ids)`, both lists meet in
the index once; in a subquery per student (`where x.student_id = r.id`) Postgres sorts that list again for every student
(about 45 microseconds each at 400 students, per table). So group by student and key the answer by id, or test
`id in (select ...)`. Per student is still right for "the first one only" on a table whose policy isn't that one list
(`meetings`, or one that asks about each row).

**A page's rows in one call** (`lib/oneCallRead.ts`, `20261223100001`). A roster-wide read names its students in the
URL, which PostgREST refuses past a few hundred, and stops at `max_rows` without saying so. The Overview's reads each
have a SQL function that returns the raw rows as one `json` value: `overview_student_summaries()` (one object per table, keyed by
student; axes and colleges come as arrays, in the order `lib/studentSummaries.ts` names),
`counselor_roster(archived)`, `counselor_invitations()`, `building_invitations()`, `past_student_sources(limit)`. They
are SECURITY INVOKER and start from `auth.uid()`'s own rows, so RLS decides exactly what it did; the rules about what a
row means stay in TypeScript (`lib/studentSummaries.ts`, `lib/counselorRoster.ts`, `lib/counselorInvitations.ts`,
`lib/pastStudents.ts`). `oneCallRead` answers null when the function is missing (remembered a minute) or fails (logged),
and the route reads the tables instead with `readByStudent` / `readPages` (100 ids a slice, every page). **Both roads
must return the same rows:** a column added to one of these answers goes in the function (a new migration) and in the
table read. Deploy order: either; not in `REQUIRED_SCHEMA`.

**One student's page is one trip (`lib/studentReads.ts`).** Every round trip a read waits on costs the student page a
network hop, so a GET about one student reads their `profiles` row with the tables that hang off it embedded (one
PostgREST query on `request.db`, RLS on every table) instead of check, wait, read, wait. `readViewableStudent(request,
studentInQuestion(request, id), read)` returns that row **only when the row itself settles the view check** (the student,
or their primary counselor: `settlesViewAccess` in `lib/guards.ts`). `null` never means "refused": it means run the
separate path below it, which starts with `assertCanViewStudent` / `resolveStudentId` as ever and words the 403 or 404.
So keep both paths when you add to one: the separate one also answers a collaborator, a failed query and a database
without a newer table or column (remembered for 60 seconds). Embed by constraint (`ofStudent(alias, table)`, that is
`table!table_student_id_fkey`): most of these tables reference `profiles` twice. The counselor is
`counselor:counselor_id(...)`; `profiles!counselor_id` would be the other direction, the roster. Writes keep checking
first (`"edit"`). Don't embed a list whose order between equal `sort_order`s matters and wasn't the list's own: the essay
prompts are a second query for that reason (`promptRows` in `routes/application.ts`).

### Schema

`supabase/migrations/*.sql`, applied to the Supabase project. Every migration
ships its own RLS policies so no table is ever created unprotected.

**How migrations reach production.** `.github/workflows/migrations.yml`
("Apply migrations"): on a merge to `main` that touches `supabase/migrations/**`,
or a manual run, the plan job (no approval) dry-runs `supabase db push` and
writes the pending files, their header lines and any destructive statements
(`scripts/migrations/plan.mjs`) to the run summary. The apply job waits for the
`production-db` environment; a push applies only when
`vars.MIGRATIONS_REVIEWERS_CONFIGURED` says reviewers exist, otherwise an
approver in `vars.MIGRATION_APPROVERS` runs it by hand with apply on and confirm
set to the newest version. It re-checks the list (refusing if it changed),
pushes, and fails on any table it left without RLS or the approval gate
(`scripts/migrations/problems.sql`, run only when its sha256 matches
`PROBLEMS_SQL_SHA256` in the workflow: change both together). The plan holds
the same write-capable credentials as the apply with no approval, so in the
plan every secret-holding step runs before any of our code; the runbook says
what is left and how to close it (a read-only credential for
`production-db-plan`, CODEOWNERS). Without `SUPABASE_ACCESS_TOKEN` /
`SUPABASE_DB_PASSWORD` it skips green with a notice. The code and its migration
land minutes apart in no guaranteed order (with Railway's "Wait for CI" the
migration's own commit deploys after it, a later merge that touches no
migration does not wait), so every migration still states its deploy order: what
happens if the code runs first, and whether it belongs in `REQUIRED_SCHEMA`.
The other direction too: a migration applies while the previous build still
serves, so it must be safe for that build; drops and renames go in a later PR,
after the code that reads the old shape has shipped. Never `--include-all` on
production: a file older than production's newest version gets a new
timestamp. The CLI version is pinned in both workflows (a unit test checks they
match). Runbook, setup and recovery: `DATABASE_MIGRATION_INSTRUCTIONS.md`.

**Where production stands (2026-10-29).** Every file through
`20261028000007` is applied (the questionnaire sync, import step 2, caseload
transfer, campus photos, the Scorecard columns, meeting invites, every
`202610240000xx` security file, the KPI files and the 10/28 files). **Not yet
applied:** Payment Tracker credits (`20261029000001`: without it an
overpayment and Mark refunded answer 409 `payment_credits_unavailable` and
invoices apply no credit, `paymentCreditsReady`), the GPA-within-scale check
on existing rows (`20261104000001` VALIDATEs the constraint `20261029000002`
added NOT VALID; it fails if any row breaks the rule, so run
`scripts/migrations/gpa-scale-violations.sql` first; the routes apply the same
rule in code either way),
CSV import extras on invitations (`20261029000003`), card payments
(`20261102000001`: without it `GET /pipeline/stripe` answers `configured:
false` and the other Stripe routes 503 `stripe_unavailable`, `stripeReady`),
failed card payments and disputes (`20261118000002`: without it the Stripe
webhook notes them in `audit_log` and the tracker shows no failure line,
`cardIssuesReady`)
and the 2026-11-05 audit's database guards (`20261115000001`: SVG/HTML kept
out of the documents bucket by stored type, a pipeline contact's owner
changed only by its owner or a firm admin, no client INSERT on `profiles`;
the API enforces each already), and caseload transfer's Storage owner and
pipeline hand-over (`20261116000001`: without it the old counselor keeps
Storage access to moved files, see "Caseload transfer").
None is in `REQUIRED_SCHEMA`; each feature degrades without its file, never
500s (`DATABASE_MIGRATION_INSTRUCTIONS.md`, "Where production stands"). Keep
writing new features that way: a migration lands minutes from its code in
no fixed order.

**The v10 sync added 24 migrations (`20261005*`)**, applied by hand on
2026-10-06 before the workflow existed. `DATABASE_MIGRATION_INSTRUCTIONS.md`
keeps that runbook as history (backup first: `20261005030002` deletes FAFSA data
on purpose; the order; what each file changes in place; the two settings
outside the database, Google's `drive.file` scope and the dispatch cron).
`node --env-file=.env scripts/verify-v10.mjs` checks, read-only, that every
table the 24 files create exists. `LAUNCH_CHECKLIST.md` is everything else
left before going live (Railway, crons, Supabase Auth, Resend, OAuth, smoke test).
`private.attach_student_policies()` stamps the standard student-scoped shape;
use it rather than hand-writing four policies and getting one wrong.

**The catalog seed** is `20260923000001_seed_catalog.sql`, generated by
`scripts/seed/generate-catalog.ts` from the meridies-demo fixtures (edit the
script, then `MERIDIES_DEMO_DIR=../meridies-demo npx tsx
scripts/seed/generate-catalog.ts > supabase/migrations/20260923000001_seed_catalog.sql`).
Apply it like any migration (the Apply migrations workflow; by hand,
`supabase db push`). It is idempotent (ON CONFLICT / WHERE NOT EXISTS)
and never updates a row that already exists, so re-running it will not overwrite
hand corrections. It fills only what a fixture states: no scattergram points (the
demo's are PRNG output), no admission stats (no cohort year), and
`source_verified_at` is null everywhere until someone verifies the rows.
`20261005040004_seed_college_v10.sql` comes from the same script with
`--v10` (profile facts, curated admitted polygons, CDS editions, programs and
the Build College Lists catalog), under the same rules.

Two things the database enforces that the API must not be trusted to:

- **`profiles.role` is not writable by `authenticated`.** The table-level UPDATE
  grant was dropped and re-issued per column. Role changes go through
  `confirm_user_role()`, which succeeds exactly once. Same for `counselor_id`,
  which only `accept_invitation()` writes. **Only a student has a counselor** (bug sweep 2026-11-28, D6,
  `20261216000003`): `confirm_user_role` refuses `counselor` for an account with a `counselor_id` or an accepted
  invitation (the API answers 403 `role_locked_student`), `accept_invitation` sets `role_confirmed`, and the trigger
  `profiles_guard_counselor_link` refuses any write, service role included, that leaves a non-student with a
  `counselor_id`. Otherwise a rostered student turned counselor passed every "hide from students" policy on their
  own record (those test the role). Test: `test/integration/student-role-lock.test.mjs`. **And the "hide from
  students" rules no longer trust the role alone** (`20261219000001`): the viewer counts as the student when the row
  is theirs (`student_id = auth.uid()`) OR their role is student, in every restrictive `*_student_visible*`,
  `*_student_restricted_select`, `*_student_scope_*` and `folders_student_no_create` policy and in
  `documents_guard_student_restricted`. A new rule that hides something from a student must test both. Test:
  `test/integration/student-rules-relationship.test.mjs`.
- **Only `accept_invitation()` marks an invitation accepted**
  (`20261024000023`). The client UPDATE grant on `invitations` covers what
  the app edits (status, the New student card's fields, intake requests,
  `dismissed_at`, `confirmed_at`, `submitted_at`, and `info`, bounded by a 40000-byte check), and
  `private.invitations_guard_client` lets a client move status only
  pending -> revoked, set `confirmed_at` only once accepted and
  `submitted_at` only back to null, and insert only a pending row. The API
  doesn't trust an accepted state either: `PATCH /invites/:id` acts on an
  acceptance (receive, send back, confirm) only when the accepted profile is
  a student on the caller's roster (`acceptedStudentOnRoster`), so it holds
  on a database without the migration. A task's
  `intake_invitation_id` / `intake_request_id` are written only by
  `sync_intake_tasks`, and the sync back touches only an invitation the
  task's own student accepted.
- **Invitation tokens can't be enumerated.** Counselors invite students by email
  (`routes/invites.ts` → Resend via `lib/email.ts`); the emailed link carries an
  unguessable token. There is no SELECT policy that exposes a pending invite to
  the invitee — `invitation_preview()` and `accept_invitation()` are SECURITY
  DEFINER, so an invite has to be *received*, not discovered.
- **A counselor is pending until Meridies approves them** (`20261017000001`,
  spec `docs/superpowers/specs/2026-10-10-counselor-approval-gate-design.md`).
  `profiles.counselor_approved_at` is not writable by `authenticated`.
  `private.is_counselor` means "an approved counselor", so policies and
  functions that ask it refuse a pending or revoked one, and
  `accept_invitation` refuses a student joining one. Approval is permanent:
  nothing expires it, and only a revoke removes it. The API gate is in
  `app.authenticate` (the row it loads per request, never a token claim): a
  pending counselor gets `403 { code: "account_pending" }` on every route that
  does not set `config: { allowPending: true }`. New routes are closed by
  default; open one only for the caller's own account. Jobs on the service
  client or the import pool skip RLS, so they call `isCounselorApproved` /
  `approvedCounselorIds` (`lib/access.ts`) when they run, failing closed;
  `test/unit/service-callsites.test.ts` fails when a new elevated call site
  has not been reviewed. Approve: the emailed link (`/access-review/:token`,
  single-use, 7 days; opening it changes nothing, the button approves), or by
  hand `update profiles set counselor_approved_at = now(),
  counselor_approved_via = 'team' where id = '<profile id>'`. Revoke, as
  `postgres`: `select private.revoke_counselor_access('<profile id>');` (also
  revokes their pending student and firm invitations; members they approved
  through a firm stay approved, and a revoked account is never auto-approved
  by a firm invitation). A counselor who accepts a firm invitation is approved
  only when the inviter is, at that moment, an approved owner or admin.
  The roster helpers (`is_counselor_of`, `can_edit_student`, and through them
  `can_view_student`) ask about approval too, and every public table plus
  `storage.objects` carries a restrictive `approval_gate` policy: an
  unapproved counselor's database is their own `profiles` row and nothing
  else. **A migration that creates a table must call
  `private.attach_approval_gate('public.<table>')`**; `approval-db.test.mjs`
  fails when a table is missing it. What the gate does not cover: a SECURITY
  DEFINER function that returns data without going through those helpers.
  The review link's token is stored only as a hash: the delivery record keeps
  the email without its link (`sendEmail`'s `recordText`), and request logs
  drop the token (`lib/requestLog.ts`).

- **Two-step login is enforced in the API and the database** (bug sweep 2026-11-28, P1; `lib/mfaGate.ts`,
  `20261215000002`). A password or Google sign-in is an `aal1` token; once a user has a VERIFIED factor, only an
  `aal2` token (the 6-digit code checked) opens anything. The API answers 401 `mfa_required` in `authenticate`,
  whatever the profile read says (the two are asked together, and this verdict is looked at first; the app sends it to
  `/login/two-step`). The database has the same rule,
  `private.mfa_satisfied(viewer)`, in two places: `private.account_open` (so every table's and `storage.objects`'
  restrictive `approval_gate` hides everything from that token, like a pending counselor) and PostgREST's
  pre-request check `request_guard.check` (`authenticator`'s `pgrst.db_pre_request`), which answers HTTP 401
  `mfa_required` (SQLSTATE PT401) before any table or function runs, because SECURITY DEFINER functions skip table
  policies. It lives in its own schema because anon must be able to run it and has no USAGE on `private`. Anon, the
  service role, users without a verified factor and aal2 tokens are unaffected. **A migration that sets another
  `pgrst.db_pre_request` must call `request_guard.check()` from it**; `20261215000002` refuses to overwrite one it
  didn't set. Tests: `test/unit/mfa-gate.test.ts`, `test/integration/mfa-required.test.mjs`.

### Three rules the schema encodes, and why they are not the obvious shape

- **`student_alert_prefs` and `student_status_overrides` are not
  `attach_student_policies` tables.** The standard student-scoped shape lets the
  student write, and here that is exactly wrong: it would let a student switch
  off the accountability alerts their counselor sends about them. Alert prefs
  are counselor-written and student-readable; a status override ("at risk") is a
  private professional assessment and is counselor-only in both directions, the
  same reasoning that keeps `parent_alerts` away from the student they concern.
- **`polygon_axis_history` is append-only and trigger-written.** Clients hold
  SELECT only (no insert policy or write grant since `20261216000006`, bug sweep
  D5: a counselor could POST a backdated row attributed to anyone); it is filled
  only by `private.polygon_axes_record_history()` (SECURITY DEFINER) on the
  axes themselves, so no route can forget to record a change and no counselor
  can tidy or invent the past. Test: `test/integration/polygon-history-guard.test.mjs`. The demo models growth backwards from today's scores;
  `lib/polygonHistory.ts` deliberately does not — a student with two weeks of
  history gets two weeks of chart.
- **Class rank returns null rather than a guess.** Roughly one high school in
  six publishes no profile, so `lib/classRank.ts` interpolates only *between*
  two published bands and never past the strongest one. `GET
  /high-schools/:id/rank` carries an `unavailableReason` instead of a number. A
  national assumption wearing a specific school's name is worse than no answer,
  because a counselor would repeat it to a family.

### What the v10 sync's schema enforces, and why

Each of these is decided in the database, so a route written later can't
forget it.

- **FAFSA: status and due date, nothing else (v5, narrowed by v8).**
  `fafsa_status` is `not-started | in-progress | submitted`, beside
  `fafsa_due_date`; `fafsa_submitted_at` and `efc_estimate` are dropped, the
  per-school `fafsa` checklist item is deleted and refused by the CHECK, and
  there is no SSN anywhere. Where a student needs an aid form outstanding,
  that form is the CSS Profile. A school's published aid *policy* ("FAFSA
  only") is catalog data and stays. Don't add a FAFSA field back because v4
  asked for one.
- **The Communication composer is counselor-only, and what it wrote stays
  written.** `student_messages` is readable and writable only by the
  student's counselor (`is_counselor_of`), never by the student. The client
  UPDATE grant covers status and delivery columns only, so the body and the
  recipients can't change after the fact, and there is no delete. Recipients
  are frozen on the row when it is written, so a scheduled message reaches
  the people the counselor saw in the To line — but whether they *may* still
  receive it is re-decided at dispatch (`sendBlockedReason` in
  `lib/studentMessages.ts`): the student still on this counselor's roster and
  not archived, parents still switched on, each guardian still on file with
  alerts on and the same address, an email to the student still addressed to
  their sign-in email, an alert still clear of the throttle. The student is
  written to at their sign-in email (`profiles.email`), never the
  student-writable `student_personal_details.contact_email` (the info card's
  email is a recorded detail, not a destination), the same rule as meeting
  invites and the due-tomorrow reminders.
  Anything unreadable holds the send; a refusal cancels it with the reason.
  A row is not proof the route wrote it, so dispatch keeps only recipients
  the composer would have resolved itself (`allowedRecipients`): the student
  by id at their sign-in email or phone on file, or a guardian of this
  student still receiving messages at the same address; it sends to the
  addresses on file, never the row's. A text to the student goes to their
  phone on file at send time. An email goes to their sign-in email, and one
  frozen with another address (scheduled when the contact email was
  followed, or before a sign-in email change) is cancelled; changing the
  contact email neither redirects nor cancels a message. A guardian must
  still have the address the row froze. The cron also
  sends at most `DISPATCH_DAILY_CAP` (100) messages a day per counselor,
  whoever wrote the rows: over it a row waits an hour and is tried again
  (`hold_reason` says so), nothing is dropped. In the database
  (`20261024000024`) a client insert must name exactly such recipients and
  start `queued` or `scheduled`, and a counselor's client inserts are
  capped at 200 a day (`consume_rate_limit`, errcode 54000, which the route
  answers as 429); the check answers only for the caller's own student, so
  a foreign insert always fails at RLS the same way and the guard can't be
  used to test guesses at someone's address. A client update moves status
  only scheduled -> cancelled or queued -> sent | failed | cancelled, and
  `scheduled_for` is the dispatch cron's alone. Addresses on file are
  counselor-writable (guardians, contact email, phone), so what bounds a
  counselor's sending is the volume: the route's 30 an hour and 100 a day,
  and the two caps above for rows written any other way. Follow-up, in a
  later PR once this build is live: insert on the service client and
  revoke INSERT from `authenticated` (doing it now would break the serving
  build's composer the moment the migration applies).
  A composer alert counts toward the parent-alert throttle, so the sweep can't
  send a second alert right behind a hand-written one.
- **`student_private_notes` is counselor-only both ways**, the same reasoning
  as status overrides: the "Add notes" box is a professional's private read.
- **The Contact Pipeline is the practice's workspace, never the student's.**
  A counselor in a firm shares the firm's pipeline; a solo counselor has their
  own (`crm_my_workspace()`, `private.crm_can_access`; `lib/crm.ts` reads the
  answer). Insert policies pin new rows to the caller's workspace, a guard
  trigger keeps a contact's stage and owner inside it, and the linkage columns
  (`student_id`, filled by a trigger when the invitation is accepted, and
  `stage_entered_at`, reset by a trigger on every stage change) are withheld
  from the client UPDATE grant so days-in-stage can't be backdated. A
  stage's lifecycle group (Prospect, Lead, Client, Current) lives on the stage,
  never on the contact. No student reads any of it.
- **A drag on the pipeline moves one card.** `PUT /pipeline/layout` takes the changed columns plus `moved`, the card
  that was dragged (`move_pipeline_card`, `20261229700001`): only that card may change stage, and the others are
  reordered only while they are still in the stage they are listed under, so a board opened before a teammate's move
  can't undo it. Without `moved` (an older app, AxIS) or before the migration, `apply_pipeline_layout` writes every
  listed card as before.
- **Payment Tracker balances are derived, never stored.** `pipeline_packages`,
  `pipeline_invoices` and `pipeline_payments` hold integer cents and nothing
  else; there is deliberately no balance or status column. `lib/payments.ts`
  settles payments against the oldest invoice first and calls an invoice
  overdue from its due date, every read. Invoices are voided, not deleted, and
  invoices and payments RESTRICT their package, so a contact with billing
  history can't be deleted. Billing rights: a solo counselor, or in a firm its
  owners/admins and the contact's owner (`private.crm_can_bill`). The tables
  are `pipeline_*` because `public.invoices` is subscription billing.
  **Credits and invoices** (`20261029000001`, bug hunt 2026-10-28): a payment
  above what is left on the package (total minus paid) answers 409
  `overpayment` with the amounts, and is recorded only with `overpayment:
  "credit"`, the extra held on the payment (`credit_cents`). An invoice bills
  part of the package: held credit comes off it first and is stored
  (`credit_applied_cents`, "Credit applied"), then money paid ahead ("Already
  paid", which settles it like any payment), so it asks for the package total
  minus what's paid. It is refused (409) when the package is paid in full
  (`nothing_to_invoice`), past what's left to bill (`over_billable`), or when
  payments already cover it (`already_covered`). `POST
  /contacts/:id/invoices/preview` returns what Send would email. Nothing is
  refunded automatically: `POST /contacts/:id/credit/refund` ("Mark
  refunded") records all held credit as a `pipeline_credit_refunds` row. A
  voided invoice gives its credit back; a payment whose credit is in use can't
  be deleted (`credit_in_use`). `private.pipeline_credit_guard` refuses
  applying or refunding more credit than the family holds, even through
  PostgREST, under a lock on the package. `balanceCents` stays billed minus
  paid and Outstanding stays what open invoices ask for.
- **Card payments are Stripe Connect, and the practice is paid directly**
  (`20261102000001`; `lib/stripeConnect.ts`, `lib/stripePractice.ts`,
  `routes/pipelineStripe.ts`, `routes/pay.ts`, `routes/stripeWebhook.ts`).
  Each practice (a firm, or a solo counselor; the practice id is
  `coalesce(firm_id, counselor_id)`, the same as an invoice's `number_scope`)
  connects its own **Standard** Stripe account, and a family pays on a Checkout
  Session created *on that account* (a direct charge): the money never passes
  through Meridies, the practice pays Stripe's fee, and it refunds in its own
  Stripe dashboard. `GET /pipeline/stripe` answers `{ configured, connected,
  chargesEnabled, payoutsEnabled, canManage }` to anyone in the practice;
  `POST /pipeline/stripe/connect` (a firm owner/admin or solo counselor only,
  `canManage`) creates the account on first use (idempotency key per practice)
  and returns Stripe's onboarding link, which comes back to the app's
  `/dashboard/counselor/contact-pipeline?stripe=return`. The status read asks
  Stripe again while `chargesEnabled` is false, so the return doesn't wait on
  the webhook. `practice_stripe_accounts` has no client write grant: the API
  writes it with the service role after the caller's own client showed they run
  the practice, and the webhook keeps its flags. **Pay links**: `GET
  /pipeline/invoices/:id/pay-link` answers `{ url, reason: null }` or `{ url:
  null, reason: "void" | "paid" | "not-connected" }`; the url is the API's own
  `<PUBLIC_API_URL>/pay/<token>` (32 random bytes, stored as sha256 in
  `pipeline_pay_tokens`, recorded by `mint_pay_token_as` on the service client
  for the caller's own id, which checks `crm_can_bill`; clients have no INSERT,
  `20261217000001`). Every mint is a new token and every token keeps working.
  **Only the family's link opens the agreement** (bug sweep 2026-11-28, A7
  follow-up): a token minted for the invoice email or text to the family (a new
  invoice sent, Send again, the scheduled dispatch) has `sent_to_family`; Copy
  pay link's token and every older token don't. The pay page offers "Review and
  accept" only on a family token; on any other it shows a note ("use the link in
  the invoice email or text that was sent to the family"), and `POST
  /pay/:token/contract` answers a 403 page with `X-Error-Code:
  agreement_review_family_link_only` and mints nothing. Paying works on every
  token. Before the migration the API records tokens the old way and offers no
  Review. Test: `test/integration/pay-token-family-review.test.mjs`.
  **An agreement invoice goes only to the family's address on file** (A7 second half, `20261218000003`): with an
  agreement attached, a To other than the card's family address (parent email, else student email) or any Cc is 400
  `agreement_family_address_only` on send, preview, a saved draft and the scheduled dispatch (`checkAgreementRecipients`
  in `lib/invoiceAgreement.ts`); Send again leaves a stored Cc off when the invoice carries one. A token is minted as the
  family's only when the message goes to the card's address and nobody else, or a text to a phone on the card
  (`goesOnlyToFamily`; reminders read the client-writable `sent_to`). Only the API links `agreement_id` (the client
  grant is gone), and re-linking takes Review from earlier tokens. Changing the card's family address (any writer,
  trigger `pipeline_contacts_family_address_changed`) expires the live /agree links of the family's open agreements and
  takes Review from every family token of its invoices (paying works); a fresh send reaches the new address. Without an
  agreement, To and Cc work as before. Test: `test/integration/agreement-invoice-recipients.test.mjs`.
  **The old address is told** (`20261218000004`, `lib/familyAddressNotice.ts`): when that change actually cancelled
  something (a live /agree link expired or a family token lost Review), the same trigger queues a
  `family_address_notices` row (service role only) with the old address and `auth.uid()`; the API emails it right after
  `PATCH /pipeline/contacts/:id` and the message dispatch cron sends the rest (a direct PostgREST edit, a failed send;
  claimed first, 5 tries, 7 days, Resend idempotency key per row). The email names who changed it and the student, says
  the old links stopped, asks the family to reach the counselor through details they already have, and never names the
  new address. A change that cancelled nothing emails nobody. Test: `test/integration/family-address-notice.test.mjs`.
  `GET /pay/:token` shows the invoice and what it owes now with a button (so a
  mail scanner's prefetch starts nothing); `POST` creates a fresh Checkout for
  exactly what is owed and redirects, so a link never expires and never asks
  for more than is owed. It refuses a voided or paid invoice, a practice that
  doesn't take charges, and a practice whose counselor isn't approved. New
  invoice emails and `POST /pipeline/invoices/:id/send` (Send again, works
  without Stripe too: `{ sentTo, emailSent, hasPayLink }`) carry a "Pay by
  card" button when there is a link. **The webhook** (`POST /webhooks/stripe`,
  a Connect endpoint, signature over the raw body) records
  `checkout.session.completed` / `async_payment_succeeded` as a
  `pipeline_payments` row (`via_stripe`, method `card`, the invoice, the Stripe
  ids, `created_by` null) only when the session carries Meridies metadata and
  was paid on the account of the practice that issued the invoice. The unique
  PaymentIntent makes it idempotent. Money above what the package has left is
  held as credit (the counselor's "record the extra as credit", made for them
  because the money has moved). `charge.refunded` (and the refund update
  events) re-read the charge from Stripe and set `refunded_cents` to its running
  total, never an increment and never the payload's copy (Stripe doesn't promise
  event order, so a late first-partial-refund event can't lower it); a refund of
  a Meridies charge whose payment isn't recorded yet answers 503 so Stripe
  retries. `account.updated` re-reads the account (a stale event can't flip
  `charges_enabled`; an account Stripe won't read any more is off) and
  `account.application.deauthorized` turns the flags off. **An event of the
  other mode than the platform key is ignored** (`keyLivemode`: a live Connect
  endpoint also receives connected accounts' test-mode events, and a test
  payment must never count). **Failed payments and disputes**
  (`lib/cardIssues.ts`): `payment_intent.payment_failed` (a card declined on
  Checkout; the session stays open and the family can try another card) and
  `checkout.session.async_payment_failed` are noted against the invoice with
  Stripe's reason (`last_payment_error.message`, `decline_code`/`code`), after
  the same account check as a payment, and are never a payment. `charge.dispute.*`
  flags the card payment with the dispute's status and reason; it is not a
  refund and changes nothing that counts (a lost dispute is the counselor's to
  record). `checkout.session.expired` does nothing (an abandoned Checkout; the
  pay link still works). Both are kept one row per Stripe event in
  `pipeline_card_issues` (event id unique; migration `20261118000002`, select
  via `crm_can_bill`, service-role writes only): until it is applied
  (`cardIssuesReady`) the webhook writes an `audit_log` row instead
  (`pipeline.card_payment_failed` / `pipeline.card_dispute`, entity the invoice)
  and answers 200, and the tracker shows nothing new. Derived on every read
  (`withCardIssues`): an invoice still owed carries `cardFailure: { reason,
  code, amountCents, failedAt }` (its latest failure, unless a card payment on
  it was recorded since), a card payment carries `dispute: { status, reason,
  amountCents, openedAt, updatedAt }`, both null otherwise; the pay page says
  "Your last card payment didn't go through (reason), and nothing was charged".
  A read error on the table never fails the tracker. Handled event ids go in
  `stripe_webhook_events`. **A refunded amount stops counting** (`netOfRefund`
  in `lib/payments.ts`): it comes off the payment's held credit first, then off
  what it paid, so the invoice reads as owed again; `pipeline_credit_available`
  counts the same way. **A card payment can't be removed**: `DELETE
  /pipeline/payments/:id` answers 409 `stripe_payment`, the delete policy skips
  `via_stripe` rows, and a client can't insert one. Payment DTOs carry
  `viaStripe` and `refundedCents` always (false / 0 before the migration).
  Card payments are on only with `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`,
  the service role key, `PUBLIC_API_URL` and the migration (`hasStripe` +
  `stripeReady`); otherwise status says `configured: false`, the other routes
  and the pay page answer 503, and the tracker is what it was. Not in
  `REQUIRED_SCHEMA`.
- **One invoice layout** (`lib/invoiceDocument.ts`): the invoice email (table-based, inline styles, `color-scheme:
  light only`, plain-text twin) and the pay page draw the same document as the app's `InvoiceDocument`: the
  practice's logo (else its name in the brand serif), a status pill (Paid / Due / Overdue / Void; "Due" is
  `open`), bill-to (the family, parent, address), invoice number and issue/due dates, one line item (the package,
  with the invoice's label), Subtotal, Credit applied, Already paid, Amount due, Pay by card while something is
  owed and there is a link, and a footer. **It does no arithmetic**: a draft passes `planInvoice`'s split, a saved
  invoice `deriveAccount`'s figures and `invoiceOwed`. The practice is `readPractice`: a firm's `name`, `logo_url`,
  `accent_color`; a solo counselor's name and `counselor_branding`; a failed read gives the name alone. The accent
  is darkened until white text on it reads 4.5:1 (`readableAccent`). Only an https (or loopback http) logo is
  loaded, and the pay page's CSP allows exactly that logo's origin (`payCsp`). `POST
  /contacts/:id/invoices/preview` also answers `practice`, `issuedOn`, `packageName`, `plan`, `payByCard` (no
  token minted), and `GET /pipeline/payments` answers `practice` (both additive). Tests:
  `test/unit/invoice-document.test.ts`.
- **Contract Hub: upload a PDF, place fields, collect signatures** (`20261130000001`; `lib/contractHub.ts`,
  `routes/contractHub.ts`). A bare-minimum port of SignuDoc (github.com/NYLLON-SOFTWARE/signudoc, MIT): a counselor
  uploads a PDF (private `contract-hub` bucket, `<counselor id>/<uuid>.pdf`, 10 MB, read back and refused unless its
  bytes start `%PDF-`), adds 1 to 4 signers, places signature / initials / date / name / text fields (page fractions,
  `PUT .../fields` replaces a draft's whole list), and sends: each signer is emailed their own link,
  `<APP_URL>/sign/<token>` (32 random bytes, sha256 only in `contract_hub_signers.token_hash`, 30 days; Remind mints a
  new one and the old stops; the delivery record keeps no link). **Clients write nothing** to the four tables (select
  only, own rows via `private.contract_hub_owns`; the link hash and signature images aren't client-readable); every
  counselor write is the service role after the caller's own RLS read returned the envelope, so a counselor can't mark
  their own contract signed. The public `/contract-hub/sign/:token` routes (60 reads, 10 writes a minute; the token is
  dropped from logs) answer only while the envelope is `sent`, the signer `waiting`, the link unexpired and the
  counselor approved; signing (consent required; a typed signature 120 characters, initials 12, or a drawn PNG of at
  most 60 KB sent once per signer and drawn on every field of its kind; every name/text field filled; date fields take
  the UTC date) and declining go through `contract_hub_sign` / `contract_hub_decline` (service role only), which lock
  the envelope, so the last signer completes it exactly once. IP and browser are kept on the signer. The counselor is
  emailed when everyone has signed or someone declines. A sent contract can be voided (every link stops), only a draft
  deleted. Typed or drawn acceptance, **not a certified e-signature**: no sealed PDF, no certificate, no signing order,
  reminders by hand only. **Deploy order:** either; without the migration every route answers 503
  `contract_hub_unavailable`. Not in `REQUIRED_SCHEMA`. Not done: unregistered uploads are never swept, an account
  deletion leaves its PDFs in the bucket, and the hub isn't in the data exports. Tests: `test/unit/contract-hub.test.ts`,
  `test/integration/contract-hub.test.mjs`.
- **Agreements: typed-name acceptance, NOT a certified e-signature, switched OFF** (`20261111000010`;
  `routes/agreements.ts`, `lib/agreements.ts`, `lib/agreementConsent.ts`). A counselor who may bill a Contact Pipeline
  contact (`private.crm_can_bill`) writes a plain-text agreement (`POST /agreements { contactId, title, bodyText }`;
  `GET /agreements?contactId=`, `GET /agreements/:id` with its acceptance, `POST /agreements/:id/void` for draft|sent).
  `POST /agreements/:id/send` mints a link with the service role for the caller's own id (`issue_agreement_link_as`,
  `20261216000011`, SECURITY DEFINER, EXECUTE to service_role only, checks `crm_can_bill` for `p_actor` =
  `request.auth.userId`, never a request value; **no client may record a token** (bug sweep 2026-11-28, A7: when the
  older `issue_agreement_link` was a client RPC taking the hash, a biller could mint a link with a token they chose and
  "accept" as the family; it has no client grant now and goes in a later PR); 32 random bytes, sha256 in `agreement_tokens`, service role only, 30 days; a resend
  expires every earlier link, so a superseded email stops working) and emails
  the card's parent (else student) address, 400 `contact_no_email` without one; the delivery record keeps no link.
  `GET /agree/:token` (public; CSP with no script, no-store, noindex, no-referrer) shows the text and a name field and a
  consent box, and **changes nothing**; `POST` takes exactly `signerName` + `consent=yes` and `accept_agreement`
  (service role only) records it in one transaction: one `agreement_acceptances` row (unique per agreement; typed name,
  UTC time, IP, user agent, the body's sha256, the consent version, and a plain-text certificate ending "Typed-name
  acceptance; not a certified electronic signature."), the agreement `accepted`, an `audit_log` row, and the contact
  moved to its workspace's "Contract signed" stage when that stage is ahead of it (open contacts only). A second submit
  shows "already accepted" (409), never a second row; expired and void links 410, unknown 404. Both parties get a copy
  (certificate + text). Once accepted, the public page (and the 409 page) shows only the name, the UTC time, the
  document SHA-256 and the "not a certified electronic signature" line: the IP and user agent stay in the stored
  certificate, the emails and the counselor's `GET /agreements/:id`. The consent version recorded is the server's
  (`AGREEMENT_CONSENT_VERSION`, passed only by `accept_agreement`'s service-role caller), never a client's. Limits: 30 a minute per address, 60 views and 10 accept tries an hour per link. **Immutable:**
  the body hash is computed by a trigger, title and body are fixed once sent, nothing changes once accepted or void, and
  an acceptance has no update/delete grant for anyone (service_role included) plus a trigger refusing update, delete and
  truncate even as postgres; an accepted agreement RESTRICTs deleting its contact. The guard trigger is SECURITY
  DEFINER, so it tells a client session apart by `current_setting('role')` (PostgREST's SET ROLE), never
  `current_user` (always the owner inside it): a client can only void a draft or sent agreement, never accept one.
  `DELETE /pipeline/contacts/:id` answers 409 `agreement_on_file` for a contact with a signed agreement, and
  `DELETE /account` 409 `signed_agreements_kept` when the account wrote one or created its contact ("ask Meridies to
  close the account"); a draft, sent or void agreement goes with its contact. **AxIS trash:** `agreements` and
  `agreement_tokens` are captured (rule `parent`), so an AxIS-deleted contact's unsigned agreements and their links
  come back on Restore exactly as they were (the guard keeps a restored row's status and times, recomputes the hash and
  refuses an accepted one); `agreement_acceptances` is not captured because its RESTRICT means it never reaches the
  trash. Text only (no PDF; `storage_path`
  stays null). **The switch:** every route answers 404 `agreements_off` (the public page a plain "not available" page)
  unless `AGREEMENTS_ENABLED=true`. The consent wording passed legal review on 2026-11-11 (`AGREEMENT_CONSENT_VERSION =
  'v1-2026-11-11'`); a changed sentence needs a new version. Open
  decisions: ESIGN/UETA consumer disclosures, retention versus deletion on request. **Deploy order:** either; without
  the file the routes answer 503 `agreements_unavailable`; not in `REQUIRED_SCHEMA`. Tests: `test/unit/agreements.test.ts`,
  `test/integration/agreements.test.mjs` (CI runs the API with the switch on).
- **An agreement can go with an invoice** (`lib/invoiceAgreement.ts`; no migration). `POST
  /pipeline/contacts/:id/invoices`, its `/preview`, and `POST /pipeline/invoices/:id/send` (Send again) take an
  optional `agreement`: `{ agreementId }` (one of **that contact's** agreements, draft or sent; another family's is 404,
  accepted or void 409 `agreement_closed`) or `{ title, bodyText }` (a new one, saved as a draft exactly as `POST
  /agreements` saves it, only when the invoice goes out). The family gets **one** email: the invoice document with an
  "Agreement to review" block **above** the bill-to and a "Review and accept the agreement" button to the usual
  `/agree/:token` page, then the invoice and its Pay by card button (agree first, then pay; paying never depends on
  accepting, and the block says "before you pay" only when there is a Pay button). The link is minted with
  `mintAgreementLink` (service role, for the caller's own id), the same as `POST /agreements/:id/send` (draft|sent -> sent, 30 days, a
  resend expires the earlier links). **The link between them is the email only**: the delivery record (template
  `pipeline-invoice-agreement`, the invoice's `message_delivery_id`) names the agreement and keeps its link out
  (`recordText`, "[private agreement link omitted]"); nothing is stored on the invoice or the agreement. The preview
  answers `agreement: { id | null, title }` and mints and saves nothing. Refusals come before the invoice is numbered
  (a bad agreement leaves no invoice); `send: false` with an agreement is 400 `agreement_needs_send`, no address 400
  `contact_no_email`. **Switch:** with `AGREEMENTS_ENABLED` off, asking for one is 404 `agreements_off` before anything
  is written, and a request without one is byte for byte the invoice email it always was; without the migration 503
  `agreements_unavailable`. Responses add `agreement: { id, title }` only when one went. Tests:
  `test/unit/invoice-agreement.test.ts`, `test/integration/invoice-agreement.test.mjs`.
- **The invoice composer** (`20261124000003`-`05`; design and every route's shape in
  `docs/superpowers/specs/2026-11-13-invoice-composer-design.md`). Practice settings: `practice_payment_methods`
  (built-ins card/ach/zelle/paypal/check seeded on an admin's first read, plus custom ones), `practice_invoice_style`
  (accent, one of six email-safe fonts, header, corners, button label, footer, logo), `pipeline_package_templates`
  (a family is set up by COPYING one into `pipeline_packages`; the deposit lives on the template), all written by a
  firm owner/admin or the solo counselor (`private.crm_can_admin`), read by the practice (`routes/invoiceSettings.ts`).
  `POST /contacts/:id/invoices` and `/preview` take optional `lines` (must sum to `amountCents`), `methods`, `passCardFee`,
  `note`, `cc`, `to`, `channel` (email|text), `reminders`; a payload without them is the invoice it always was and writes
  none of the new `pipeline_invoices` columns. A sent invoice keeps its look (`style_snapshot`). `pipeline_invoice_drafts`
  holds saved/scheduled invoices (`routes/invoiceDrafts.ts`); `POST /internal/invoice-drafts/dispatch` (every 10-15
  minutes) and `/internal/invoice-reminders/dispatch` (hourly) send them (`lib/invoiceDispatch.ts`: claimed first, the
  counselor still approved and able to bill, amounts planned again, 100 a day). Contracts (`routes/contracts.ts`): a
  private `contracts` bucket, `contract_files`, attached with `agreement: { contractId }`: the database writes the
  agreement's text from the file, SHA-256 included. Only the API inserts `contract_files` (service role, after hashing
  the stored bytes; clients have no INSERT and a trigger refuses one, `20261216000012`, bug sweep C3), so the hash a
  family accepts is always the file's. The card fee is dark behind `INVOICE_CARD_FEE_ENABLED`. Texting an
  invoice needs the counselor's own number (409 `texting_unavailable`). Not in `REQUIRED_SCHEMA`; each part degrades
  without its file. Tests: `test/unit/invoice-*.test.ts`, `contracts.test.ts`, `test/integration/invoice-composer`,
  `invoice-drafts`, `contracts`.
- **Drafted contracts** (`20261129000002`; design in `docs/superpowers/specs/2026-11-18-contract-drafting-design.md`,
  plan in `docs/superpowers/plans/2026-11-18-contract-drafting.md`). A consultant drafts a contract from a fixed outline
  (text, list, text, then clauses; <= 40 sections, <= 50,000 characters), saves **one** personal signature (typed, or a
  drawn PNG <= 60 KB and <= 1200 x 400), and attaches the draft to an invoice. At send it is rendered to plain text,
  signed with the sender's saved signature and frozen as an **ordinary agreement**, so the typed-name acceptance, hash and
  certificate above are reused unchanged. Still **not a certified e-signature**; text only, no PDF. Files:
  `lib/contractDraft.ts` (pure: sections, merge fields, `renderContractText`), `lib/contractDraftApi.ts` (zod bodies,
  PNG sniff, DTOs, the 503 mapper), `routes/contractDrafts.ts`, and the `{ draftId }` branch of `lib/invoiceAgreement.ts`.
  **`contractDraft.ts` is copied byte for byte to `meridies-demo` and `meridies-app` as `lib/contractDraft.ts`; change all
  three together.** Tables: `contract_drafts` (practice-shared like `contract_files`: any practice member reads, a firm
  owner/admin or the solo counselor writes; no delete, `DELETE` archives; 100 unarchived a practice), `counselor_signatures`
  (one row per consultant, owner only, no delete) and `agreement_signatures` (the snapshot a sent agreement was signed
  with). `agreement_signatures` is **insert-only and immutable** (no update/delete for anyone, a trigger refuses both even
  as postgres): it cascades from its agreement but never from an accepted one (the acceptance RESTRICTs), and is captured by
  AxIS trash. `image_png` is readable **only by the service role** (column-level grants: `authenticated` selects the other
  columns), and an insert must equal the caller's saved signature (name, kind, image and hash) on the caller's own
  `draft` agreement, so **never `select *` on it from a client**. Routes (all `/pipeline`, counselor):
  `GET/POST /contract-drafts`, `PUT/DELETE /contract-drafts/:id`, `POST /contract-drafts/:id/duplicate`,
  `GET/PUT /signature` (`PUT` hashes the decoded bytes itself; a client `imageSha256` is a 400); then `agreement: { draftId }`
  on `POST /contacts/:id/invoices` and its `/preview`. Public: `GET /agree/:token/signature`. **Merge fields**:
  `{{family_name}}` (the parent's name when the card has a parent email, else the student's), `{{student_name}}`,
  `{{counselor_name}}`, `{{date}}` (long UTC date); anything else is refused, and an empty value is refused. **Errors**:
  `contract_drafts_unavailable` 503 (no migration), `signature_needed` 409 (nothing saved, or it vanished mid-send),
  `signature_changed` 409 (changed between render and snapshot; the new agreement is voided, nothing went to the family,
  and on a new invoice the invoice is saved unsent with no agreement: attach the contract again and send), `contract_fields_missing`
  400 (a field unknown or empty), `contract_too_long` 400 (text > 60,000), `contract_draft_invalid` 400 (a stored draft
  that no longer passes the save rules, e.g. jsonb an admin wrote through PostgREST: send re-runs `contractDraftBody`),
  `draft_contract_send_now` 409, `contract_drafts_full` 409. A lone UTF-16 surrogate in a draft or signer name is a 400
  (Postgres would refuse it with a 500). A failed void after a failed send is logged with the agreement id. **Scheduled invoices refuse a drafted contract** (`routes/invoiceDrafts.ts` 409
  `draft_contract_send_now` on a scheduled save; an unscheduled save is fine; `invoiceDispatch` fails a forged row
  `Permanent`): it is signed when the consultant presses Send and the cron never signs. **Send again must use
  `{ agreementId }`, never `{ draftId }`**: a `draftId` renders and signs a NEW agreement. **The family's image:** the
  sign page shows `<img src=/agree/:token/signature>` (page CSP gains `img-src 'self'`, nothing else); the route serves
  the PNG only when its bytes hash to the snapshot's `image_sha256` **and** the agreement text names that hash (the line
  `Signature image SHA-256: <hash>`), else 503 and a log line with the agreement id only, never the bytes; a typed
  signature or an agreement with no snapshot is 404. **Preview writes nothing** (no invoice number, no agreement, no
  snapshot). **Switch:** behind `AGREEMENTS_ENABLED` (off is 404 `agreements_off` before anything is written). **Deploy
  order:** migration `20261129000002` after `20261129000001`, applied with the Apply migrations workflow; without it the
  draft and signature routes answer 503 `contract_drafts_unavailable` and the sign page renders without an image; not in
  `REQUIRED_SCHEMA`, so the app and demo may deploy before it. Tests: `test/unit/contract-draft.test.ts`,
  `contract-draft-api.test.ts`, `invoice-agreement.test.ts`, `agreements.test.ts`; `test/integration/contract-drafts.test.mjs`,
  `contract-draft-invoice.test.mjs` (CI runs the API with the switch on).
- **Student Forums: a student posts about a college, the author's assigned counselor approves it** (`20261201000001`;
  design in `docs/superpowers/specs/2026-11-23-student-forums-design.md`, plan in
  `docs/superpowers/plans/2026-11-23-student-forums-backend.md`; `lib/forumPosts.ts`, `lib/forums.ts`, `lib/forumNotice.ts`,
  `routes/forums.ts`). A student posts a `thought`, `video`, `creator` or `food` post about one college; every other
  student reads it only once the post's author's own counselor has approved it. **One table**, `forum_posts`: the author
  (`student_id`), the college, `kind`, `title`, `body`, `url`, `status` (`pending | approved | rejected | reported`), the
  counselor's `review_note` (<= 500) with `reviewed_by` / `reviewed_at`, `reported_by` / `reported_at`, and the author's
  `author_first` (<= 40) and `author_year` (four digits or null) **copied onto the row when it is written**, so a post
  never reads another student's profile: a first name and a class year, never a last name, and "A student" when the
  profile has no name. **Read rule (RLS):** the author reads their own posts in every state; any student reads an
  `approved` post, across practices; the author's ASSIGNED counselor reads all of their posts
  (`private.forum_is_assigned_counselor(student, viewer)`: `profiles.counselor_id` is the viewer **and** the viewer is an
  approved counselor). **Deliberately not `can_view_student` / `is_counselor_of`**: those admit collaborators (and the
  student), and a collaborator is not who approves a minor's post. Parents and pending counselors read nothing (the
  approval gate). **Clients read through a COLUMN grant** (exactly `FORUM_COLUMNS`' columns; `select=*` is refused):
  `reported_by`, `reviewed_by` and `reviewed_at` are service-role only on purpose, so a reported author can never learn
  through PostgREST who reported them; `student_id` is readable on approved posts (an opaque uuid, known and needed by the
  routes for `mine`). **Clients write nothing** (select grant only): every write is the service role after the caller's own
  read showed they may make it (their own RLS read of the post; for a create, their own profile), so a student can't
  approve their own post through PostgREST. A post the caller can't see is 404, never 403 (a pending counselor is
  stopped earlier, 403 `account_pending`). **Routes** (errors come back `{ error, code }`; bodies and queries are
  strict, an unknown key is a 400): student (`requireRole("student")`):
  `GET /me/forums ?view=feed|mine&collegeId&kind&limit` -> `{ posts }` (the feed is approved posts of every student, `mine`
  the caller's own in every state; newest first; `limit` 1-200, default 100; 120 a minute); `POST /me/forums { kind,
  collegeId, title, body?, link? }` -> 201, `pending` (10 an hour and 30 a day); `PATCH /me/forums/:id` (a partial of the
  same; 60 an hour); `DELETE /me/forums/:id` -> 204 (60 an hour); `POST /me/forums/:id/report` -> `{ reported: true }` (30
  an hour). Counselor (`requireRole("counselor")`): `GET /forums/review ?tab=review|approved&limit` -> `{ posts, counts: {
  review, approved } }` (`review` is pending + reported, oldest first; `approved` newest first; 120 a minute); `POST
  /forums/:id/review { decision: "approve" | "reject", note? (<= 500), updatedAt }` -> the post (120 a minute). A student
  with no counselor, or whose counselor isn't approved, can read but not post or edit: 409 `forums_no_counselor` /
  `forums_counselor_unavailable` (nobody could approve it). **The post rules** (`checkDraft`; the first problem wins, 400
  `forum_title | forum_college | forum_body | forum_link`, and `forum_college` also when the college doesn't exist): a
  title of 1-80 characters, a college, a body of at most 600 (a `thought` must have one), and a link that is **https
  only** (any other scheme is refused, a bare host gets `https://`, an address with a name or password is refused). A
  `video` or `creator` post needs a link and it must be on `youtube.com`, `youtu.be`, `tiktok.com` or `instagram.com`,
  **matched on the host** (the site or a subdomain of it, so `youtube.com.evil.example` fails); a `thought` or `food`
  post may carry any https link. The link is at most 2,000 characters, **rechecked after normalization** (percent-encoding
  can lengthen it; the route answers 400 `forum_link` itself, not the table's generic CHECK refusal). The request
  bodies cap the raw text first (title 200, body 2,000, link 4,000), and the migration holds the same limits as CHECKs.
  **`lib/forumPosts.ts` is copied byte for byte to `meridies-demo` and `meridies-app` as `lib/forumPosts.ts`; change all
  three together, never here alone.** **The status machine:** a new or edited post is `pending`; the counselor approves
  (`approved`, note cleared) or rejects (`rejected`, a note required: a blank one is 400 `forum_review_note`), and either
  decision clears `reported_at` (`reported_by` stays, the service-role-only record of who reported it); **Remove is a reject with a note** (no separate route; it pulls an approved post back); a
  post already `rejected` answers 409 `forum_post_rejected` to both decisions (the author edits it first). Another
  student's report moves an `approved` post to `reported` **at once**, so it leaves every feed and waits in the author's
  counselor's review tab; the write is conditional on still `approved`, so two reports, or a report racing a decision,
  write once (the loser is 404); reporting your own post is 409 `forum_own_post`, and `forum_not_live` is the defensive 409
  for a post that isn't approved (RLS already makes another student's such post a 404). An author's PATCH (any state)
  sends the post back to `pending`, clears the old note and refreshes the name snapshot, but **keeps the report**
  (`reported_at` / `reported_by`), so an author can't wipe a report by editing: only a counselor's decision answers it. An
  empty PATCH body `{}` is accepted and does the same to an approved post. **The review route's `updatedAt` is required**
  (an ISO timestamp with an offset, sent back exactly as the API returned it, microseconds included): the counselor's own
  RLS read of the post is the authorization check (404 for an approved counselor who isn't the author's assigned one,
  collaborators included; a pending counselor is 403 `account_pending` at the gate and a student 403 from the role
  guard), and the service-role write is `.eq("updated_at", ...)`,
  so a post edited or reported since the counselor loaded it, or decided by a second request at once, is 409
  `forum_post_changed` ("Reload to see the latest") and is never decided unseen. **The DTO** (`toDto`) carries no author,
  reviewer or reporter id (`FORUM_COLUMNS` never selects `reviewed_by` / `reported_by`): `mine` says whether the caller
  wrote it, and `reviewNote` / `reportedAt` are non-null only for the author and for the counselor's review routes. **Notices**
  (`lib/forumNotice.ts`, `noticeForumPost`): a `system` notification with the href `/dashboard/counselor/forums` to the
  AUTHOR's `profiles.counselor_id` (never a collaborator; a report reads it with the service role), only while that
  counselor is approved (`isCounselorApproved`, fail closed). "sent" (after a create or edit; `low`; "<first> sent a Forums
  post for review") at most once an hour and 20 a day per author; "reported" (`normal`; "A post by <first> was
  reported") once per post a day. An edit within the hour of a create sends no notice (the same hourly key). The post's
  text never goes into a notice or a log line. It never throws and never blocks the response (`void ...catch`). **When the
  migration isn't there** every route that reaches the table answers 503 `forums_unavailable` ("Forums isn't switched on
  yet"; a write also answers it without the service key); `forumErr` maps a missing table, column or embed (`42P01`, `42703`, `PGRST200`,
  `PGRST202`, `PGRST204`, `PGRST205`) to it. **Deploy order:** either; without the migration every route answers 503; not
  in `REQUIRED_SCHEMA`. **Not done:** video uploads (a link only), replies, likes, a dedicated notification kind (the
  notice is `system`), a feed cursor (the feed has `limit`, max 200, and no cursor: add a keyset cursor when a college passes
  that), and a redirector link on an allowed host (e.g. `l.instagram.com/?u=...`) is accepted, because the match is on the
  host, so the counselor's review is the guard. **Before go-live:** applying the migration to production is held for
  explicit approval, and the terms' guardian-consent question should be answered first (terms section 7 says counselors get
  a parent or guardian's permission for students under 18; whether that covers posting for other students to read hasn't
  been decided). Tests: `test/unit/forum-posts.test.ts`, `test/unit/forum-dto.test.ts`,
  `test/integration/forums-db.test.mjs` (RLS and the CHECKs straight through the database),
  `test/integration/forums.test.mjs` (needs the API); `test/unit/service-callsites.test.ts` lists `routes/forums.ts` and
  `lib/forumNotice.ts`.
- **A GPA can't be above its scale** (`lib/gpa.ts` `gpaOverScale`,
  `lib/gpaCheck.ts`, `20261029000002`, `20261029000004`): unweighted up to
  the number the scale names, weighted up to it plus one, or up to 110 on a
  100-point scale (honors and AP points); a scale with no number is checked
  by the older 0-10 / 0-110 range only. The counselor picks the scale on the
  Overview card (`gpaScale` on `PATCH /student-page/:id/info`: `4.0`, `5.0`,
  `10`, `100`), refused when the GPAs on file wouldn't fit it. A save that
  touches a GPA carries the scale on record into its upsert, because the
  database checks an upsert's insert row before it finds the existing one. `PATCH /student-page/:id/info` and `PUT
  /academics` answer 400 in words; the import marks an over-scale GPA
  "Needs a fix" (flag `gpa_over_scale`) against the file's scale, else the
  student's scale on record, and holds a typed fix to the same rule, because
  one refusal at commit would fail the whole save.
- **Email blasts** (`routes/blasts.ts`, `lib/blasts.ts`, `20261030000001`). An audience is four filters that
  combine (class year, a college on the students' lists, an application status; a college and a status are read
  from the same list row; and financial aid status, below), then the students left ticked (`studentIds`), then who it goes to: `recipientType`
  `students` (their sign-in email) or `parents` (guardians with an address and alerts on, one email per address,
  a student nobody can reach kept as a skipped row) or `both` (`20261130000002`, a CHECK change only: the students'
  addresses and the parents' in one send, one message to each; an address a student and a parent share is mailed once,
  as the student, and a student is a skipped row only when neither they nor a parent can be reached; **apply the migration
  before the app offers "Both"**: until then a `both` blast fails the old CHECK before anything is sent, and the stored
  value is read back as `students` by anything that predates it, so cancel queued `both` blasts before rolling back).
  `{first}`, `{student}` and `{me}` are filled per recipient (the
  guardian's first name for a parent; the student's first name, "Ana and Luis" when siblings share one parent address
  and so one email; "your student" from a sender that has none, so braces never reach a family); a body that doesn't
  already greet gets "Hi <first>,". `POST /blasts` sends now, or
  with `scheduledFor` (an instant, 1 minute to 5 years ahead) and optionally `repeatYearly` queues a `scheduled`
  row; `GET /blasts?status=scheduled` is the Queued list and `POST /blasts/:id/cancel` takes one out. Sending now is
  10 an hour and queueing 30 an hour (a season is nine in a row), under a coarse 60 an hour on every create.
  `PATCH /blasts/:id` `{ subject?, body?, scheduledFor? }` changes a queued blast until its cron claims it (the
  update is conditional on `scheduled` and an unset `claimed_at`, so a blast picked up a moment ago answers 409, never
  changed under the run): a queued blast holds a frozen copy of its text, so editing a template later changes nothing
  already queued, and this does; who it goes to can't change (cancel and requeue). **The cron**
  is `POST /internal/blasts/dispatch` (`CRON_SECRET`, every 10-15 minutes; heartbeat `email-blasts`): it claims a
  due row (`claimed_at`, reclaimed after 10 minutes), re-resolves recipients from the counselor's live roster at
  send time (the row stores filters and ticked ids, never who the people are), gives Resend a stable
  idempotency key (`blast:<id>[:<due time>]:<address>`), and a counselor gets at most 10 scheduled runs a day
  (`BLAST_DAILY_CAP`, an hour's wait when over). A yearly blast writes each run as its own `email_blasts` row
  and moves its own `scheduled_for` a year on in the counselor's time zone (Feb 29 becomes Feb 28); a year
  where nobody can be reached is skipped, a one-off that reaches nobody ends `failed`. **Deploy order:** either;
  not in `REQUIRED_SCHEMA`. `scheduleReady` (a zero-row probe) makes a scheduled blast answer `503
  blast_schedule_unavailable` and the cron answer nothing to do until it is applied; a blast sent now still
  works (stored as a `selection`). Then add the Railway cron service
  (`curl -fsS -X POST -H "Authorization: Bearer $CRON_SECRET" "$API_URL/internal/blasts/dispatch"`, every 10-15
  minutes). AxIS's `blasts.send` still names one audience; the op maps it to one filter. **Every family gets a
  message of its own** (`deliverBlast` calls `sendEmail` once per address: one `to`, no cc/bcc), so a family never sees
  who else the consultant works with; don't batch the sends. Tests:
  `test/unit/blast-schedule.test.ts`, `test/unit/blast-both.test.ts` (who "both" reaches, on a fake database),
  `test/integration/blasts.test.mjs`, `test/integration/blasts-both.test.mjs` (a send now and the cron, to both),
  `test/integration/blasts-separate.test.mjs` (checks the real To/Cc/Bcc in Mailpit, for a send now and the cron).
- **The blast's financial aid filter** (`aid` on the audience; no migration). `{ form: "fafsa" | "css", mode:
  "include" | "exclude", statuses: [...] }`: the FAFSA's or the CSS Profile's status, exactly the two statuses the
  Financial aid page shows (`student_aid_profiles.fafsa_status` / `css_status`), never anything from inside a form.
  `none` is a student with no `student_aid_profiles` row (the page reads that as "Not started", the filter keeps it
  apart, so "is none of Not started" doesn't silently keep or drop students nobody has looked at). A FAFSA filter
  refuses a CSS-only status. It is stored in `email_blasts.filters.aid` only when set, so a blast without it is
  stored as before, and the dispatcher re-reads it at send time like the other filters; a stored aid filter that no
  longer parses ends the run `failed` (fail closed: never widened to everyone). `GET /blasts/audiences` adds
  `aidStatuses: { fafsa, css }` with counts (`none` included); an app reads its absence as an older API and hides
  the filter. **Deploy the backend first:** the audience schema is strict, so an older API refuses `aid` with a 400,
  and the app must not resend without it (that would widen the audience). **Rollback caution:** an API older than
  this ignores `filters.aid` when the cron sends a queued blast, so cancel queued aid-filtered blasts before rolling
  back. Tests: `test/unit/blast-aid-filter.test.ts`, `test/integration/blasts-aid.test.mjs`.
- **A student manages the parents they added** (`20261122000001`; `routes/myGuardians.ts`, `lib/myGuardians.ts`,
  `lib/parentNotice.ts`). Onboarding's Parents step and the student's Settings › Parents call `GET/POST /me/guardians`
  and `PATCH/DELETE /me/guardians/:id` (student-only, no student id taken). **The rows are `guardians`**, the same ones
  the Communication page, Parent contacts, blasts and alerts read: nothing is copied, so a parent a student adds is on
  every counselor screen at once. The migration adds `guardians.added_by` (stamped by the insert trigger from
  `auth.uid()`, never from the client; null for older rows and service-role inserts; the update trigger never changes
  it) and two student policies. **The product call of `20261007000006` stands:** a student's addition starts with
  alerts off and only the counselor switches it on (`PATCH /accountability/guardians/:id {alerts_enabled}`; the app's
  composer has **Turn on** on the chip). What a student may do, enforced by RLS + `guardians_student_update_guard` and
  mirrored in the DTO's `editable` / `removable`: a parent they added and the counselor hasn't switched on, anything
  (name, relationship, email, phone; remove); one the counselor switched on, the name and relationship only (an email
  or phone change raises 42501, the API says 403 `guardian_contact_locked`; no delete); one the counselor added, or
  with no `added_by`, nothing (403 `guardian_locked`). A student never changes `alerts_enabled`, `receives_reports`,
  `preferred_channel`, `is_primary`, `student_id` or `added_by` (the trigger keeps the old values), so a student can
  never redirect or silence where their counselor's alerts go. Body: `{ name (1-120), relationship: Mother | Father |
  Guardian | Other, email (required, lowercased), phone? (7-15 digits) }`, strict. Up to 4 parents in all
  (`guardians_full`), one address once per student (`guardian_exists`). Limits per student: list 120/min, add 12/hour,
  edit 30/hour, remove 30/hour. 503 `guardians_unavailable` until the migration is applied (the app says "isn't
  switched on yet"). The composer's `family[]` and `/guardians/roster` rows carry `addedByStudent` (absent before the
  migration: both fall back to the old columns on 42703), which the app shows as "Added by {first}".
  **The parent notice** (`lib/parentNotice.ts`): when a student adds a parent or changes their email, that address gets
  one short email, subject "{first} added you as a parent on Meridies": "{counselor} is {first}'s counselor and may
  email you updates about {first}'s college applications", and, since parent accounts (`20261123000002`, "Parent accounts"
  below), a **Create your parent account** button to a tokenized `/join-parent/<token>` link the API mints for
  the student (`mintParentInvite` with the student's own id), or **Open your parent view** when the address already has a parent account. Before
  that migration, or for an address that already has a student or counselor account, it keeps the old words ("nothing
  to sign up for") and no link, because then they are true. The delivery record never holds the link (`recordText`).
  Reply-To is the counselor's routed address (`replyAddressFor`, party parent) or their own email; with no
  counselor yet the copy says one may write once the student connects, and there is no Reply-To. Same
  `RESEND_API_KEY`, its own sender `RESEND_PARENTS_FROM` (falls back to `INVITE_FROM_EMAIL`; must be on a domain
  verified in Resend), template `parent-added`, Resend tag `category=parent-added`, recorded in `message_deliveries`
  (`recipient_kind` guardian) so the delivery webhook tracks it. **Once per address per student:** any earlier
  `parent-added` row to that address for this student that reached the provider (queued, sent, delivered, bounced)
  means no new email, so remove-and-re-add or a name fix sends nothing; a send that failed before leaving may be
  retried. An address this student's messages bounced at or that marked one as spam gets none. **Nothing checks the
  address is really a parent's**, so the email is built not to be worth abusing (bug sweep 2026-11-28, R1-1: a
  self-signup student's display name put "ACTION REQUIRED: verify your Meridies account at ..." into the subject).
  **Names are a safe first name only**, in the subject and the body: `safeFirstName` (`lib/parentCopy.ts`) keeps the
  first word made only of letters (any script, accents and marks), hyphens and apostrophes, at most 30 characters, and
  skips any word with a dot, @, slash, colon, digit or other symbol, so no domain, link or address survives; with
  nothing left the student is "A student" ("the student" inside a sentence) and the parent's greeting is "Hello,". The
  counselor's Invite email (`parentInviteEmail`) names both the same way. **Caps:** at most 8 notices a student a day,
  and **at most 3 a day to one inbox across all students** (`PARENT_NOTICES_PER_ADDRESS_PER_DAY`, the DB-backed
  `consumeRateLimit` on `recipientCapKey`: a sha256 of the address with a +tag dropped and Gmail's dots ignored, so
  aliases share one count and the counter never holds the address; counted after the student's own cap). Over either:
  no email and `not_sent`, never an error. Resend's Idempotency-Key covers two adds racing. It never fails the add
  (`notice: sent | already_sent | not_sent` in the answer). Tests: `test/unit/my-guardians.test.ts` (rules, the email's
  words, the safe name, the per-address cap, the routes on a memory store: validation, ownership, no double email, the rate limit), `test/integration/my-guardians.test.mjs`
  (RLS and the trigger straight through PostgREST, the counselor's views, the email once), `hardening.test.mjs`.
- **Parent accounts: a read-only Parent view** (`20261123000002`; `lib/parentAccounts.ts`, `lib/parentInvites.ts`,
  `lib/parentToCounselor.ts`, `routes/parent.ts`, `routes/parentInvites.ts`). **This replaces the old rule "there is no
  parent portal and no parent login"** (founder, 2026-11-11): a parent or guardian may now have a Meridies account with
  role `parent`, which reads a Parent view of their child and can write to the counselor, and nothing else. Still no
  in-app inbox: the parent's message is an email to the counselor, the counselor's answer an email back.
  **How a parent gets in.** Only through an emailed link: the student's parent notice (above) or the counselor's
  **Invite to Meridies** / **Resend invite** (`POST /parent-invites { guardianId }`: counselor, edit access, 40 an
  hour, 3 a day per parent row; template `parent-invite`, Reply-To the counselor's routed address). The token is 32
  random bytes; `parent_invites` holds only its sha256, the student, the guardian row it was sent for, the address, who
  sent it, when it expires (30 days) and when it was used. `parent_invite_create_as` (`20261204000001`,
  EXECUTE to service_role only) lets the guardian's own student or a counselor who manages that student's parents
  (`can_manage_guardians`) mint one, judged for the CALLER's id from their verified token (`request.auth.userId`, never
  a request value). **No client may record a token** (bug sweep 2026-11-28, A3): when the older `parent_invite_create`
  was a client RPC taking the hash, a student could mint a link with a token they chose for a "parent" with any
  address, redeem it, and see every student whose switched-on guardian row has that address. That function has no
  client grant now and goes in a later PR. The function
  refuses an address that already has a parent account (`has_account`: the email then says "Open your parent
  view"), one that is a student's or counselor's sign-in (`other_account`, 409 `parent_email_taken`) and a parent the
  counselor added and switched off (`guardian_off`). A new link for the same student and address revokes the unused
  earlier ones. The join page posts the token in the BODY (`POST /parent-invites/preview`, `/accept`; 60 and 10 an hour
  per address), never the path, so no log line carries it. `accept` re-reads the preview, creates the auth user for
  exactly the invited address with `email_confirm: true` (the link reached only that inbox, so the address is proven
  and production's confirmation email isn't needed), then `parent_invite_redeem` (EXECUTE to `service_role` only)
  re-checks everything in one transaction (unused, unexpired, the guardian row still there for that student and
  address, the auth user's confirmed email equal to the invitation's, a fresh profile) and sets `role = 'parent'`,
  `role_confirmed`, `onboarding_complete` and `profiles.parent_email`; any refusal deletes the user it just made.
  Redeeming uses up every unused invitation to that address. `handle_new_user` and `confirm_user_role` still accept
  only student and counselor, so no client sign-up or OAuth role pick can make a parent.
  **Google** (no migration): the app keeps the token in an httpOnly cookie across the OAuth round trip (never a query
  string) and, back on its `/join-parent/google`, posts it to `POST /parent-invites/claim { token? }` as the signed-in
  user (open to every role and to a pending counselor, 20 an hour). `claimDecision` (`lib/parentAccounts.ts`, pure):
  a parent goes to their view (also how a parent signs in later with Google, no token); otherwise the auth user's
  provider-verified address (read with the service role, `email_confirmed_at`) must equal the invited one,
  case-insensitive, and then `parent_invite_redeem` makes the role-less first-sign-in account a parent. A different
  Google account is 409 `invite_email_mismatch` with `maskedEmail` ("This invite was sent to m***@gmail.com. Sign in
  with that Google account, or use email and password."); a student's or counselor's account with the invited address
  gets the password path's 409 `email_taken`; a used, expired or bad link its own code; no invitation 404
  `no_parent_account`. Every refusal leaves the invitation unused. The account a refused Google sign-in just made
  (`isFreshAccount`: student role unconfirmed, no counselor or firm, onboarding not started, under 15 minutes old) is
  deleted (`signedOut: true`), so it can never be onboarded as a student; an established account is never touched.
  Tests: `test/unit/parent-accounts.test.ts`, `test/integration/parent-google.test.mjs`.
  **The link is live, by address.** A parent sees a student while a `guardians` row of that student has
  `lower(btrim(email)) = parent_email` and either `alerts_enabled` or `added_by = student_id` (a student's own
  addition still waiting for the counselor's Turn on: **viewing isn't messaging**, and the student chose to share their
  own record; a parent the COUNSELOR added and switched off sees nothing, since off there may be deliberate)
  (`private.parent_links`, `private.guardian_grants_view`). Nothing is copied, so: removing the guardian row (the
  counselor, or the student for their own not-yet-switched-on addition), changing its email, or switching a
  counselor-added parent off ends access on the next request; a caseload transfer changes nothing (the rows are the
  student's; the view names the new counselor); a second child whose guardian row has the same address appears at once
  (the app's kid switcher), whoever their counselor is. `parent_email` has no client grant and a unique index.
  **What a parent reads.** Their database is their own `profiles` row and nothing else: `private.account_open` (the
  restrictive `approval_gate` on every table and `storage.objects`) answers false for role `parent`, as for a pending
  counselor. The API refuses a parent on every route that doesn't set `config: { allowParent: true }` (403
  `parent_account`, `blockedAsParent` in `plugins/supabaseAuth.ts`; open: `GET /auth/me`, `/parent/*`, `GET
  /account/export`, `DELETE /account`). Everything else comes from two SECURITY DEFINER functions on the parent's own
  client: `parent_children()` (the students, their counselor while approved, whether the parent may write) and
  `parent_student_view(student)` (42501, the API's 404 `not_linked`, unless linked right now). Its sections follow the
  counselor's family-visibility switches (`parents_get_tasks | colleges | essays`; no prefs row = all on), so a switch
  off removes the section in the database's answer: **tasks** the student can see (`visible_to_student`: title,
  status, due date; open ones and the last 14 days' finished; the API marks overdue in the student's time zone),
  **colleges** (name, round, status, deadline, decision date, binding; never notes, fit or fees), **essays** as kind,
  school, status, word count and limit (never a title, prompt or text), and **meetings** ahead (no switch; time and
  mode, and the title, place and link only when the counselor invited the parents). While the student's counselor is
  not approved (pending, revoked, none yet) there are no sections at all. Never: notes, AI output or research, files,
  financial aid, messages, other students, anything counselor-only. `GET /parent/children`, `GET
  /parent/children/:id` (both `Cache-Control: no-store`).
  **Message {counselor}** (`POST /parent/children/:id/message { body }`, 4,000 characters, 10 an hour and 30 a day;
  `GET .../messages` lists what this parent sent): emailed to the student's approved counselor's sign-in address
  with Reply-To the parent's `parent_email` (template `parent-to-counselor`), and kept as an `inbound_messages` row
  (party `parent`, the guardian row, `provider_message_id` `app-parent:<parent id>:<uuid>`), so it lists on the
  counselor's `GET /communication/:id/replies` ("From the family"). Only once the counselor has switched that parent
  on (`alerts_enabled`): before that, 409 `parent_not_switched_on` (a parent the counselor hasn't accepted doesn't put
  words in front of them as "the family").
  **The counselor's side.** The composer's `family[]` and `/guardians/roster` rows carry `parentAccount { state:
  none | invited | expired | joined | off, invitedAt, expiresAt, delivery }` (`parent_invite_status`: the newest
  unrevoked invitation and its email's `message_deliveries` status; absent before the migration, which the app reads
  as "not switched on": no Invite). **Data rights:** a parent's `GET /account/export` is `{ kind: "parent", profile,
  children, messagesSent }` and nothing of the student's record; `DELETE /account` works as for anyone (the guardian
  rows are the student's and stay; their messages stay on the counselor's page). **Deploy order:** either; not in
  `REQUIRED_SCHEMA` (only the parent routes need it). Before the migration the parent routes and `/parent-invites`
  answer 503 `parent_accounts_unavailable` and the notice keeps its old words. Tests: `test/unit/parent-accounts.test.ts`,
  `test/integration/parent-accounts.test.mjs` (the whole flow through Mailpit, and every PostgREST path as the parent).
- **The parents directory is a view, not a mailing list** (`routes/guardians.ts`, `lib/guardianRoster.ts`; no migration).
  `GET /guardians/roster` and `GET /guardians/roster.csv`, approved counselors only (a student 403, a pending
  counselor 403 `account_pending`). It lists the `guardians` rows of the caller's caseload beside the student each
  belongs to, so a consultant can see every parent in one place and download it. **It stores, sends and changes
  nothing and must not become any of those** (one exception, the founder's: a row's **Invite to Meridies**, the same
  one-parent invitation as the Communication page's chip, `POST /parent-invites`; never a bulk or selected send): blasts and the composer derive who they reach from the roster at send
  time on purpose (see Email blasts above), so a curated "parents list" would be a second source of truth that goes
  stale and emails people who opted out. Don't add a send, a tag, a saved selection or an edit here; those belong on the
  student page, where the guardian row lives. **Read as the caller** (`request.db`, no service client), scoped by
  the caller's caseload (`guardian_directory_read`, one trip; before `20261223300002`, `caseloadStudentIds`, and past
  250 ids the roster from `profiles` with its students named in chunks of 200),
  RLS underneath. Query: `q` (100 characters; matches a parent's name or email or the student's name, case and accents
  ignored, never an id or a phone), `classYear`, `includeArchived=true` (archived students are left out otherwise),
  `limit` (default 100, max 500), and `cursor` **or** `offset` (not both). Answers `{ guardians: [{ id, name,
  relationship, email, phone, studentId, studentName, classYear, receivesAlerts, receivesReports }], total, nextCursor,
  sharedNotShown }`: exactly those keys, so a student's own email, notes and scores never leave. Ordered by the
  student's surname (the last word of `full_name`, or the part before a comma; a Jr./III is ignored), first names, then
  the parent's name, ties by id; `nextCursor` is the last row's sort key (an opaque base64url string), so rows added
  or removed between pages move nothing already read. 60 a minute (`limit("guardians:roster", 60, 60)`, it fans out;
  `fanout-limits.test.ts` lists both). **A shared student's parents are not listed.** `guardians` RLS lets a
  collaborator read them, but `profiles` RLS does not let a collaborator read the student's row (the same reason the
  roster Sheet skips them), so the list can't name the student. They are left out and counted in `sharedNotShown`
  (0 when none; the CSV carries the same number in an `X-Shared-Not-Shown` response header, since a file has no
  room for a note and the app fetches it server-side) so the list never silently looks complete. **The count ignores
  `q`, `classYear` and `includeArchived`**: it is every parent of a student shared with the caller that this list
  can't show, not "hidden by the filters". App copy should read "N parents of students shared with you that this
  list can't show", never "N more matching". A firm colleague's unshared students are not in the caseload at all.
  `q` is only ever a plain substring matched in code (no PostgREST filter, LIKE pattern or regex is built from it), so
  `x,id.neq.0`, `%`, `*`, `\` and `(` are ordinary characters (tested). The CSV (`text/csv; charset=utf-8`, `Content-Disposition: attachment; filename="meridies-parents-
  YYYY-MM-DD.csv"` with the UTC date, `Cache-Control: no-store`, no byte-order mark, CRLF) uses the same filters, no
  paging, and is built with `lib/csv.ts`, so any cell starting with `=`, `+`, `-` or `@` gets a leading apostrophe
  (a phone number written `+1 555...` therefore shows with one). Over 5,000 rows it answers 413 `roster_too_large`
  ("more than 5,000 parents for one download", narrow with `classYear` or a search). Separately, a request reads at
  most 20,000 parents (one allowance across all its chunks, before `q` is applied): past it, the list and the CSV both
  answer 413 `roster_too_large` with different words ("too many parents to read at once", only `classYear` narrows
  what is read, since `classYear` and `includeArchived` filter students before their parents are read and `q` does not).
  10 an hour. Tests: `test/unit/guardian-roster.test.ts`, `test/integration/guardians-roster.test.mjs`.
- **Seasonal stage emails** (`20261110000003`; `lib/stageTemplates.ts`, `routes/emailTemplates.ts`, `routes/blasts.ts`).
  Nine rough drafts of the mass emails a practice sends through the year (starting the college search, essay ideas,
  a summer plan, essay planning, first drafts, revisions, regular deadlines, wrap-up and financial aid, decisions),
  written for families new to the process. **A stage is not a per-student field**: a draft is an `email_templates`
  row in the `families` set (edited, renamed and saved like any template) that also carries `stage`, a suggested
  `send_month` and `send_day` (a month and day that exist, Feb 29 allowed, checked by the table) and `class_offset`
  (0 seniors, 1 juniors, 2 sophomores, 3 freshmen: relative, so one draft means the right graduating class every year),
  plus `audience` (`parents` or `students`, which a blast of it defaults to). The five are written together or not at
  all, families set only (`email_templates_stage_complete`), by the counselor (the column grant). The API stores
  month, day and offset and nothing else: the app turns them into a date and a class year for the Class filter
  (`lib/stageSchedule.ts`, the demo's and the app's file: the cycle starts August 1 in the counselor's zone). **Seeding
  reaches existing accounts**: `ensure_email_templates` seeds only a counselor with no templates in a set, so the
  migration also backfills the drafts once for every counselor who already has family templates, and
  `POST /email-templates/stages/restore` (`restore_stage_templates()`) puts back whichever are missing by slug and
  never touches one that is there, edited or not; a draft the counselor deletes stays deleted until they ask. The copy
  is `private.stage_template_defaults()`, **generated** from meridies-demo's `lib/stageSeeds.ts` by `node
  --no-warnings scripts/stage-seeds-sql.mjs` (`check:stage` there holds every draft to this table's limits): change it
  there, regenerate, and ship new text in a later migration (this one never rewrites an edited draft).
  `PATCH /email-templates/:id` takes `sendMonth`, `sendDay`, `classOffset` and `audience` for a seasonal draft only; a
  month or day alone is checked against the other half already on the row (Jan 31 then April is refused). **Queueing**:
  `POST /blasts` takes `templateId` (the caller's own template, else 400), stored as
  `email_blasts.source_template_id`, and refuses the same draft for the same classes while one is queued (409
  `already_queued`; class years compared as a set, a cancelled or sent blast frees it; a blast sent now doesn't count).
  The blast DTO carries `templateId` and `classYears` (from its filters). Stage blasts are one-off: a yearly repeat
  would keep the same class year after that class had graduated. **Deploy order:** either; not in `REQUIRED_SCHEMA`.
  `stageColumnsReady` and `blastSourceReady` (zero-row probes, kept when present, 30 s when missing, any other error a
  real fault) mean that without the file the template list reads the older columns and every picker works, the stage
  routes answer 503 `stage_templates_unavailable`, a `templateId` is accepted and not remembered, and the DTO's new
  fields read null. Tests: `test/unit/stage-templates.test.ts`, `test/integration/stage-templates.test.mjs`.
- **Saved task sets** (`20261111000005`; `lib/taskSets.ts`, `routes/taskSets.ts`, `createTaskForStudent` in `routes/tasks.ts`).
  A set is a counselor's named list of 1-30 items (title, kind, instructions, target words, stages), each due RELATIVELY:
  `dueOffsetDays` (0-730 days after the apply date in the counselor's time zone) or `dueMonth`/`dueDay` (the next
  occurrence, today included; Feb 29 is Feb 28 in a year without one), never both. `task_sets` is owner-written
  (`task_sets_owner`, the email-templates model); `shared: true` stores the owner's current firm in `firm_id` and every
  approved counselor of that firm reads it (and may apply it to their own students) while the owner is still in that firm;
  only the owner changes or deletes it. Every item has a stable `key` (the server assigns a uuid; PATCH keeps a key the
  client sends back, gives a keyless item a new one, refuses duplicates), and a task is marked with the item's KEY, never
  its position, so reordering, inserting or removing items never makes a re-apply skip or repeat one.
  `POST /task-sets/:id/apply` `{ studentIds (1-100) | classYear "YYYY", notifyEmail? }` (60 an hour): a class year is
  resolved on the server from the caller's ACTIVE roster (`profiles.grad_year`, archived left out, collaborators' students
  not included); every student goes through `resolveStudentId(..., "edit")` and a refusal is that student's `error`, never
  the batch's. Each item becomes one ordinary counselor task through the Create task button's own code
  (`createTaskForStudent`, which `POST /tasks` also calls), marked `deliverables.task_set_id` / `task_set_item_key`; a
  UNIQUE partial index (`deliverables_task_set_item_key_uidx`) on (student, set, key) makes a second apply a no-op (read
  first; a 23505 on that index only also reads as `already-assigned`); a CHECK keeps the marker on counselor tasks only;
  deleting a set keeps its tasks (task_set_id cleared). One apply makes at most 300 NEW tasks (what exists isn't
  counted, so a retry after a timeout gets through): past it, 400 `apply_too_large` with `limit`, `perStudent`,
  `maxStudents` and, for a class year, the resolved `studentIds`, so the app splits the batch.
  The answer is `{ created, alreadyAssigned, failed, refused, emailThrottled, results: { [studentId]: StudentResult +
  items[] } }`. Email: one assignment email per student per apply (the first task made; every task still gets its in-app
  notice and stores `notify_email` as asked, so "send again" works), and at most `TASK_SET_EMAIL_DAILY_CAP` (200) a day per counselor (`task-set-email:<id>`); past it the task is
  made and the email skipped. No texts. **Firm roster:** `GET /management/firm-roster` (owner/admin only, 403 otherwise)
  reads `firm_roster()` (SECURITY DEFINER, refuses anyone but an approved owner/admin of their current firm with 42501):
  every active student of the firm's approved consultants as `{ id, name, gradYear, counselorId }`, plus `consultants` from
  `firm_consultants()` for the filter. Names only: it does not widen `can_view_student`. **Deploy order:** either; not in
  `REQUIRED_SCHEMA`. Without the file the set routes answer 503 `task_sets_unavailable` and the roster 503
  `firm_roster_unavailable`; `POST /tasks` never names the new columns. Tests: `test/unit/task-sets.test.ts`,
  `test/integration/task-sets.test.mjs`.
- **The Contact Pipeline's timeline is written by the database, never tidied**
  (`20261028000003`, `routes/pipelineActivity.ts`, `lib/pipelineExtras.ts`).
  `pipeline_activities` has no UPDATE or DELETE. A counselor adds only
  `note`, `call`, `meeting` and `email` (insert grant on `contact_id, kind,
  body`; the guard trigger pins `firm_id`, `counselor_id` and `actor_id`, so a
  forged workspace or actor is refused). Everything the system can see itself
  is a trigger: `created`, `stage_change` (only when the stage really changes,
  so a layout redraw logs nothing), `status`, `invite`, `converted`, `task`
  (follow-up added/done), and `invoice` / `payment`. Those last two are shown
  only to whoever may bill the contact (`private.crm_can_bill` in the select
  policy), so the timeline never tells a colleague what the Payment Tracker
  wouldn't. `last_contacted_at` is set by trigger on a call, meeting or email,
  not a note, and isn't client-writable. Follow-ups are their own table
  (`pipeline_followups`), readable like the contact, not `consultant_tasks`
  (whose rows are the assignee's, assigner's and admins' only); the assignee
  must be a consultant in the workspace. A contact's `status` is open, won or
  lost: lost leaves the board (`GET /pipeline/lost` lists them; `PATCH` status
  `open` reopens) and keeps its history, and a reason is kept only while lost
  (a trigger clears it). Accepting the contact's invitation now also marks it
  won and moves it to the first stage of the Current group in its workspace
  (the bottom of that column), or leaves it where it is when the practice has
  no such stage. `POST /pipeline/contacts` refuses a student or parent email
  already on the workspace's board (lost contacts count) with 409
  `duplicate_contact`, and so does a `PATCH` that changes an address into
  one another card has (re-saving a card's own address never asks);
  `allowDuplicate: true` goes ahead anyway.
  **Deploy order:** either; not in `REQUIRED_SCHEMA`. `pipelineExtrasReady`
  (a zero-row probe, ready kept for the process, missing for 30 s) makes the
  board fall back to the older columns with `historyEnabled: false`, and the
  history, follow-up, lost and status/source routes answer `503
  pipeline_extras_unavailable`. My Work Queue (`GET /work-items?includeDerived=true`) carries a
  derived `pipeline-followup` row (with `pipelineContactId`) for each of the
  caller's open follow-ups that is overdue or due within seven days, never one
  that is undated, finished or further off, and none on a student's own queue
  (a family isn't a student). The counselor's data export carries
  `contactActivities` and `contactFollowups` beside `contacts`. Not done: the
  contact's info and parents are not copied onto the student at conversion
  (an invitation also carries the counselor's draft `info`, which accept copies into the student's blank fields, but
  conversion does not fill it from the card), and
  follow-ups aren't in the Calendar feed (its kinds are a fixed set with
  seeded types) or on a cron-driven notification. An invitation always goes to
  the student's own address: a parent-only lead is not invitable. Tests:
  `test/unit/pipeline-extras.test.ts`, `test/integration/pipeline-history.test.mjs`.
- **Pipeline email sequences are pre-scheduled drips** (`20261028000004`,
  `routes/pipelineSequences.ts`, `lib/pipelineSequences.ts`,
  `routes/pipelineUnsubscribe.ts`). A sequence is up to 20 emails, each a number
  of days after the one before (at least 1; the first is days after the start
  date), sent at an hour of the day (`send_hour`) in the counselor's own time
  zone. Subject and body are copied into the step when written, so editing a
  saved template never changes a sequence already running. Enrolling takes an
  optional `startOn` (today to a year ahead), which is how peak season is lined
  up in advance. Workspace rules are the contact's own (`crm_can_access`); a
  student reads none of it. The client writes sequences, steps and the
  enrollment itself (`contact_id`, `sequence_id`, `next_send_at`) and can pause,
  resume or stop; **progress is the cron's alone** (`next_position`,
  `last_sent_at`, `claimed_at`, `failures` are not client-writable).
  **The cron** is `POST /internal/pipeline-sequences/dispatch` (`CRON_SECRET`,
  every 10-15 minutes; heartbeat `pipeline-sequences`). Like
  `dispatchDueMessages` it claims an enrollment (`claimed_at`, reclaimed after
  10 minutes) before sending and gives Resend a stable idempotency key
  (`pseq:<enrollment>:<step>:<who>`), so overlapping runs and a crash between
  the send and the bookkeeping send nothing twice. **Who may be emailed is
  decided again at send time from the contact's card**, never from the
  enrollment: the contact must still be open, not converted, not unsubscribed,
  and have an address (student, parent or both, as the step says); the
  counselor must still be approved (`approvedCounselorIds`); a counselor sends
  at most 100 sequence emails a day (`SEQUENCE_DAILY_CAP`, an hour's wait when
  over). Each send is a `message_deliveries` row (template `pipeline-sequence`)
  and an `email` entry on the contact's timeline. Three failed attempts stop the
  enrollment (`send-failed`). **Stopping:** a trigger ends a contact's running
  enrollments when it becomes won (or is converted), lost, or opts out, and the
  dispatcher checks again; a card with no address ends with `no-address`.
  A sequence made shorter than a contact's place in it finishes them without a send.
  **Unsubscribe:** every email carries a link (and `List-Unsubscribe` one-click
  headers) with a fresh random token whose sha256 is stored in
  `pipeline_unsubscribe_tokens` (service role only), the KPI emails' pattern;
  GET shows a button, POST stamps `pipeline_contacts.email_opted_out_at`, which
  no client can write, and no sequence emails them again. A family's reply
  (email or text, see "Two-way family messaging") stops the contact's running
  enrollment with the reason `replied`. Not built: a per-address rather than
  per-contact opt-out.
  **Deploy order:** after `20261028000003`; not in `REQUIRED_SCHEMA`.
  `sequencesReady` (a zero-row probe) makes the routes answer `503
  pipeline_sequences_unavailable`, and the cron answers `ran: false` instead of
  failing, until it is applied. Then add the Railway cron service
  (`curl -fsS -X POST -H "Authorization: Bearer $CRON_SECRET"
  "$API_URL/internal/pipeline-sequences/dispatch"`, every 10-15 minutes).
  Test: `test/integration/pipeline-sequences.test.mjs`.
- **Two-way family messaging** (`20261103000001`, `20261103000002`; `lib/parentCopy.ts`, `lib/replyRouting.ts`,
  `lib/inboundEmail.ts`, `lib/inboundSms.ts`, `lib/twilioNumbers.ts`, `routes/messaging.ts`, the webhooks). **What a parent
  reads:** the composer, parent alerts, the CRM one-off email, invoices and sequences say who wrote and that replying
  reaches them (`composerEmailTemplate`, `guardianFootnote`, `alertFootnote`); the student keeps "Reply to your counselor
  directly". Every counselor email shows `Name via Meridies <our address>` (`fromHeader`: only the cleaned display name is
  the caller's) and carries a Reply-To. **Email replies:** with `REPLY_DOMAIN` set (a domain whose MX is Resend's receiving
  service) the Reply-To is `r-<24 hex>@<domain>`, a token in `messaging_routes` per (counselor, party, contact | student |
  guardian), minted by `replyAddressFor` (service role; the CALLER must already have shown the counselor may write to that
  contact/student, and it never takes a client id). Resend calls `POST /webhooks/resend` with `email.received` (same svix
  signature as delivery status; metadata only), `fetchReceivedEmail` reads the message from
  `GET /emails/receiving/{id}`, and `handleInboundEmail` places it: unknown token, an unapproved counselor
  (`isCounselorApproved`, fail closed), an automated message (Auto-Submitted, Precedence bulk, mailer-daemon...), an
  empty one, a duplicate (`provider_message_id` unique) or 40 a day per address place nothing. Otherwise it writes
  `inbound_messages`, a `pipeline_activities` `email` row (meta `direction: "in"`, `senderKnown`, `authenticated`) on the
  contact's timeline under the follow-ups, stops the contact's running sequence, and mails the counselor a copy with
  Reply-To the family. The quoted history is dropped (`stripQuotedReply`, line-by-line, linear); a sender not on file is
  kept and shown as such, never trusted. Without `REPLY_DOMAIN`, the migration, or on any error, Reply-To is the
  counselor's own address and the email still goes. **Texts:** each counselor can have one Twilio number of their own
  (`consultant_phone_numbers`; `POST /messaging/number` buys the one they picked from `/number/search`, points its
  incoming-text webhook at `POST /webhooks/twilio/inbound`, adds it to `TWILIO_MESSAGING_SERVICE_SID` so it travels under
  the A2P campaign, and releases it if recording fails). `sendSms({ counselorId })` sends from that number, refuses a
  number that answered STOP to that counselor (`sms_opt_outs`, fail closed on an unreadable list), and puts "Reply STOP to
  opt out." on the first text to a number. The composer can text a parent (`student_messages_parent_is_email` is gone;
  the client guard `student_message_recipients_ok` verifies a guardian by phone for sms; dispatch drops a frozen phone that
  changed), and `POST /pipeline/contacts/:id/text` texts the card's parent and/or student and logs a `sms` timeline entry.
  An inbound text finds its counselor by the number dialled and its family member by the number it came from among that
  counselor's own guardians, students and workspace contacts; STOP/START are honoured and shown on the timeline; one that
  matches nothing is stored unplaced. `GET /communication/:id/replies` lists the family's replies for the student page.
  **Deploy order:** `…0001` and `…0002` either order with the code; not in `REQUIRED_SCHEMA`; the code degrades
  (`messaging_unavailable`, `texting_unavailable`, Reply-To falls back, a text goes from the shared sender or is queued).
  **Switching it on (not code):** a reply domain with Resend's MX and the `email.received` webhook to
  `/webhooks/resend`, `REPLY_DOMAIN`; a paid Twilio account with `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`,
  `TWILIO_MESSAGING_SERVICE_SID`, `PUBLIC_API_URL`, and A2P 10DLC brand + campaign registration (carriers filter
  unregistered US numbers; a text can be accepted by Twilio and still not arrive). Known limits: a student's due-tomorrow
  reminders still go from the shared sender; "first text to a number" is judged by number, not by counselor; matching an
  inbound text scans the counselor's own guardians/contacts in memory (fine at a practice's size). Tests:
  `test/unit/parent-comms.test.ts`, `inbound-email.test.ts`, `inbound-sms.test.ts`; `test/integration/parent-comms.test.mjs`,
  and `inbound-email.test.mjs` / `texting.test.mjs` which run only with `MESSAGING_SUITE=1` against an API started with the
  routing env and stand-in providers (`RESEND_API_BASE`, `TWILIO_API_BASE`, honoured outside production only; CI has a
  second API for them).
- **Writing to a family in their language** (`20261110000001`, `20261110000002`; `lib/translate.ts`, `lib/inboundTranslate.ts`,
  `lib/languages.ts`, `lib/smsSegments.ts`, `routes/communication.ts`). **Language** is per student, on `student_alert_prefs.family_language`
  (counselor-written like the rest of that table): a code from `lib/languages.ts`, `en` for English only, null for nobody has said.
  It is a closed list, never free text (`home_language` on Financial aid is student-writable and could carry an injection); the
  composer offers Financial aid's as a one-click `languageSuggestion`, never copies it. `PUT /communication/:id/prefs` takes
  `familyLanguage`; `GET /:id/composer` returns it with `translateAvailable` and `translatedSmsMaxSegments`. **Outbound:**
  `POST /communication/:id/translate` `{ to?, channel, subject?, body }` (counselor, edit access, 30 a minute, the AI budget gate, and
  the practice's "AI summaries" switch, so `message-translate` is in `SUMMARY_MODULES`) returns the translation and stores nothing. The
  composer puts it in the box with a "— English —" divider and the English under it, so what the counselor reads is what is sent
  (the app composes it, `lib/bilingual.ts`); `POST /:id/messages` takes `translatedTo`, stored on `student_messages.translated_to`, which
  tells delivery (`CopyContext.translated`) not to put an English "Dear X," or "Hi X, it's Y about Z:" above a body that already
  greets the family, scheduled sends included. A translated text is capped in **segments** (6, `smsOverLimit`), not characters: an accent
  beyond é/ù/ì/ò/è/à or any non-Latin letter makes a text UCS-2 at 70 characters a segment. The first text to a number still carries
  the English "Reply STOP to opt out." line, which can take a full six-segment text one over. The email HTML gives every paragraph
  `dir="auto"` (Arabic, Urdu and Persian read right to left above their English) and `white-space:pre-line`. **The model** is
  `TRANSLATE_MODEL` (default `DEEP_MODEL`, Claude Sonnet 5.5: Haiku is too risky for Vietnamese, Hindi and Arabic; an override needs
  its `private.ai_prices` row first, and a retired model there breaks translation). The prompt keeps names, dates, numbers, links and
  paragraph breaks, keeps the English term in brackets the first time an admissions word appears, and wraps the message as data
  (`<` swapped for a look-alike so it can't close its block). **The answer is checked in code** (`cleanTranslation`): non-empty, a sane
  length for its source, an echoed English divider dropped, and every link and email address the source had present **exactly**
  (whole tokens, ASCII-only URLs so Chinese up against a link is not "changed"); anything else is a 503 in words and the counselor
  presses Translate again. **Inbound:** the Resend and Twilio webhooks store the reply, then `translateStoredReply` writes `body_en`,
  `detected_language` and `translation_state` on its row (insert first, so a retried webhook never pays for a second model call).
  It asks only for a reply tied to a student, when the practice's AI switch is on (`studentPracticeSettings`, failing closed, and
  nothing for an unapproved counselor), and unless the text is plainly English from a family whose language is English or unset
  (`looksEnglish`); a keyword (STOP, START, HELP) is never translated, and one text on file for several places is translated once.
  It never throws and waits at most 5 s (`TRANSLATE_DEADLINE_MS`); a reply that couldn't be translated is `failed` and
  `POST /communication/internal/dispatch` tries it again (10 a run, 3 attempts, oldest first; the answer's `translations`). It runs
  as the counselor (`runStructuredUnattended`: the same AI budget and `ai_runs` row as `runStructured`, but no request, so the caller
  checks the practice switch first). The counselor's emailed copy and `GET /communication/:id/replies` (`bodyEn`, `detectedLanguage`,
  `suggestedFamilyLanguage`) show the English under the original. The CRM contact timeline is untouched: a contact has no language.
  **Deploy order:** either; not in `REQUIRED_SCHEMA`. Without `20261110000001`: saving a language answers 503
  `family_language_unavailable`, sending a translated message 503 `translation_unavailable`, the replies list reads `select *` and shows no
  English, and inbound translation asks nothing (`translationReady`). Without `…0002` only the audit row is skipped. **Tests:**
  `TRANSLATE_FAKE=fixture` (refused outside `NODE_ENV` development and test, like `RESEARCH_FAKE`) returns `[es] <text>` for an outbound
  message and reads an inbound `[xx] <text>` as language xx with the rest as its English, so no model is called; CI sets it on both
  APIs. `test/unit/translate.test.ts`, `inbound-translate.test.ts`; `test/integration/translate.test.mjs`, and sections of
  `inbound-email.test.mjs` and `texting.test.mjs` (a Spanish reply, an English one, STOP, AI summaries off). Known limits: the model's
  Vietnamese, Hindi and Arabic have not been read by a speaker (the composer says "Translated by AI. Read it over before sending.");
  a reply whose webhook crashes between the insert and the update is never retried; numbers aren't checked, only links and addresses.
- **`consultant_tasks` (Management) are visible to the assignee, the assigner
  and the firm's owners/admins, and nobody else.** Anyone may assign
  themselves a task; only an owner or admin assigns to another firm member,
  and a task about a student requires that student on the *assignee's*
  caseload. The assignee ticks it off; only the assigner or an admin deletes
  it. Firm owners count as admins without a `firm_members` row.
  `firm_consultants()` is SECURITY DEFINER and returns counts only; the alert
  figures (overdue, no activity, progress) are null unless the caller is an
  admin or the row is their own. The staff blast is owner/admin only.
- **`meeting_attendees`.** `meetings.student_id` stays the primary attendee so
  every per-student read keeps working; a trigger writes the primary here too.
  Only the meeting's counselor adds or removes attendees, and only students
  they can edit; an invited student may read the meeting (`meetings_select_attendee`)
  but not move it. The helpers are SECURITY DEFINER to avoid policy recursion
  between the two tables.
- **A meeting's calendar event is its owner's** (`20261024000011`,
  `lib/meetingCalendar.ts`). `calendar_provider` / `calendar_event_id` name an
  event on the calendar of `meetings.counselor_id`, and the API moves or
  deletes it with stored OAuth tokens, so a forged owner would hand one
  counselor another's calendar. In code: a provider is called only when the
  caller owns the meeting, always with `request.auth.userId` (never the stored
  `counselor_id` read on its own); a write collaborator's change to someone
  else's meeting is saved in Meridies only, the sync skipped with a logged
  reason and the pointer kept for its owner, and `createConference` on it is
  403. In the database: `meetings_owner_guard` (keyed off `current_user`, like
  `admission_outcomes_lock_guard`, so `transfer_caseload` and the service role
  pass) makes a user session book only as itself, never change
  `counselor_id`, and set, change or clear the pointer only on its own
  meeting; insert, update and delete need `private.counselor_can_edit_student`
  (read-only collaborators read meetings, never write them); `20261024000012`
  clears the pointer on rows forged before the guard (owner neither the
  student's counselor nor a collaborator). A forged owner also can't be made
  to pay: an invite round is resolved before `meeting-invites:<owner>` is
  charged, and a meeting whose own student isn't on its owner's caseload
  sends nothing and charges nothing. A new route that calls a provider about
  a stored row, or charges a limit keyed by a stored owner, checks ownership
  the same way. **The event's link** (`lib/calendarLink.ts`, no migration): `/meetings` answers carry `htmlLink`,
  Google's event page `https://www.google.com/calendar/event?eid=<base64url("<eventId> <calendarId>")>`, computed
  because nothing stores Google's own `htmlLink`. Every event is made on `calendars/primary`, whose id is the
  connected account's address (`integration_tokens.account_email`; "primary" means nothing inside an eid), so the
  link is only given to the meeting's owner (the eid spells out their address; a collaborator or student gets null and
  the app opens that day), only for `calendar_provider` google, and null with no stored address. Outlook's `webLink`
  isn't stored, so Outlook meetings have none. Tests: `test/unit/calendar-link.test.ts`.
  **The one exception is student booking** (`lib/bookingCalendar.ts`, part 2 below): a student's
  own book / move / cancel acts on their counselor's calendar with the counselor's token.
- **Student self-booking, part 1** (`20261111000001`; `lib/bookingSlots.ts`, `lib/booking.ts`, `routes/booking.ts`,
  `routes/studentBooking.ts`, `listBusy` in `lib/suiteApi.ts`). `booking_settings` (one row per counselor: `enabled`,
  IANA `time_zone`, `weekly_hours` jsonb `{"0".."6": [{start, end}]}` in "HH:MM" with "24:00" allowed as an end, notice,
  max days ahead, buffer, cancel cutoff, `students_can_reschedule`) and `booking_meeting_types` (15-180 minutes; modes
  google-meet, teams, in-person, phone) are owner-only like `calendar_event_types`; a student reads them only through
  `/me/booking`, where the counselor is the caller's own `profiles.counselor_id`, approved (fail closed) with booking
  on. `GET /me/booking/types` says why not (`available: false`, `reason`): `counselor_unavailable` (no counselor,
  or not approved: nothing else is said), `not_set_up` (no settings row), `paused` (`enabled` off), `no_types` (on,
  no active type); and, whenever an approved counselor has a settings row (paused or not), their two change rules
  `cutoffHours` and `studentsCanChange`, so the app can say why Reschedule / Cancel are off before a try. Nothing
  else about the counselor (no hours, notice, buffer, days ahead or calendar state; the zone only when available;
  `bookingTypesAnswer`). These replaced the earlier `no_counselor` / `not_available`, which no client branched on.
  The other routes answer 404 `booking_not_available`. Slots are the weekly hours in the counselor's zone minus their scheduled meetings (no end
  = an hour) and their connected calendar's busy time, each widened by the buffer; at most 14 days a request, clamped to
  max days ahead; only free times are returned. **Busy time** uses only scopes already granted: Google `events.list` on
  `primary` (skips transparent and cancelled; all-day = the counselor's whole local day), Graph `GET /me/calendarView`
  (`Prefer: outlook.timezone="UTC"`, skips free and cancelled); never `freebusy.query` or `getSchedule`. The calendar
  is asked about whole local days (`busyWindow`), so requests seconds apart hit its 60 s cache and charge
  `busy:<counselor>` (30 a minute) once. No calendar connected (no grant, or a grant without Calendar) is no busy time;
  a connected calendar that can't be read stops the slots (never offer them over unknown busy time): a grant that no
  longer works (the refresh refused, or a 401/403) is 409 `calendar_reconnect_needed`, an outage, a provider 429 or
  more than 5 pages is 503 `calendar_busy_unavailable`. Tests stub it with `__busy` (unit) or `BOOKING_BUSY_FIXTURE`
  (a JSON file the API reads instead; index.ts refuses to start with it unless the raw NODE_ENV is development or
  test, the `RESEARCH_FAKE` rule). **`public.book_meeting_slot(p_student, p_counselor,
  p_starts_at, p_ends_at, p_mode, p_title, p_agenda)`** (SECURITY DEFINER, EXECUTE to service_role only) books under
  `pg_advisory_xact_lock(hashtext('booking:' || counselor))` after re-checking the relationship, approval, `enabled`
  and overlap with the buffer; errors `slot_taken` (23P01), `booking_disabled`, `not_your_counselor`, `invalid_slot`
  (also a start not in the future).
  `meetings.booked_by_student` is set only there (a guard trigger refuses a user session's write). **Deploy order:**
  either; not in `REQUIRED_SCHEMA`; without it the routes answer 503 `booking_unavailable` (`bookingReady`). Tests:
  `test/unit/booking-slots.test.ts`, `booking-busy.test.ts`, `booking-service.test.ts`,
  `test/integration/booking-settings.test.mjs`.
- **Student booking: the busy view** (no migration; `busyFor` in `lib/booking.ts`, `mergeBusy` / `openRanges` in
  `lib/bookingSlots.ts`, `GET /me/booking/busy?from&to` in `routes/studentBooking.ts`). The student's Calendar greys out
  the counselor's busy time, like Google Calendar's "Busy". Same gate and window rule as `/slots` (own approved
  counselor, booking on, clamped to now..max days ahead, 14 days a request); answers `{ timeZone, from, to, open, busy }`:
  `busy` is the counselor's scheduled Meridies meetings (any student's, public-link bookings included) and connected
  calendar events merged into plain `{start, end}` ranges, **no buffer, and nothing that says what made them** (no
  title, id, attendee or provider: another student's meeting reads the same as a dentist's appointment); `open` is the
  weekly hours as instants (DST-safe), so the app shades the rest and never reads wall-clock hours itself. A calendar that can't
  be read is the slots' 409 `calendar_reconnect_needed` / 503 `calendar_busy_unavailable`, never an empty `busy` that
  reads as "all free". Tests: `test/unit/booking-busy-view.test.ts`.
- **Every approved counselor starts with one meeting type** (`20261125000001`; no code). "Book a time" needs booking on AND an
  active type, and a type was only ever made by hand, so a counselor who switched booking on still showed students
  nothing. `private.seed_default_booking_type(uuid)` (SECURITY DEFINER, no client EXECUTE) inserts `Meeting`, 30 minutes,
  `google-meet`, active, first, for an approved counselor with NO type rows (`on conflict do nothing` on the unique name
  index, under an advisory lock); the migration backfills every such counselor once, and a trigger on `profiles` seeds one
  at approval (null to set, or an approved row inserted; a failure there is a WARNING, never an error that blocks approval).
  Seeded once, never again: the trigger fires only at approval, so a counselor who deletes or renames it keeps their choice
  (only revoke-then-approve again re-seeds). Booking itself stays off until the counselor switches it on. The integration
  harness (`user()`) deletes the seeded row after approving a test counselor so the booking suites still start from none;
  `test/integration/booking-default-type.test.mjs` tests the seed. Not in `REQUIRED_SCHEMA`.
- **Student self-booking, part 2: book, move, cancel** (`20261111000012`; `lib/bookingWrite.ts`,
  `lib/bookingCalendar.ts`, `routes/studentBooking.ts`). **This reverses "the counselor owns the calendar: a student
  cannot move their meetings"** (routes/meetings.ts's header now says so): a student may move or cancel their own
  meetings, through `/me/booking` only; `/meetings` stays counselor-write. Same gate as the reads (own counselor,
  approved, booking set up and on; else 404 `booking_not_available`), **except a cancel**, which needs the counselor
  approved and booking set up (a settings row) but not `enabled`: pausing booking never strands a student with a
  meeting they can't call off (`bookingGate`, `requireEnabled: false`); the cutoff and `students_can_reschedule`
  still apply to it. A counselor who never saved booking settings keeps the old rule (students change nothing). `POST /me/booking { typeId, startsAt }` (strict, an
  offset required): the start must be exactly one of the starts `GET /me/booking/slots` offers for that active type
  right now (`slotOpen`: the same `slotsFor`, calendar busy time included, over a one-minute window; duration and
  mode come from the type, never the client), else 409 `slot_unavailable`; 404 `type_not_found`. Reserved with
  `book_meeting_slot` (409 `slot_taken` when two race; the RPC's `booking_disabled` / `not_your_counselor` read as
  404 `booking_not_available`), titled `<Type> - <first name>`, `send_invites` on. **The counselor's calendar:** for
  a Meet/Teams type, when the counselor has that provider connected with Calendar (`counselorCalendarConnected`:
  the grant row's scopes), the conference event is created and `join_url` / `calendar_provider` /
  `calendar_event_id` stored; not connected books without a link (`joinUrl: null`, `conference: "not-connected"`;
  in person / phone: `"not-needed"`); a provider failure after reserving deletes the reservation and answers 503
  `calendar_write_failed`, nothing left behind. `lib/bookingCalendar.ts` is the **only** code that calls a provider
  with someone else's token, on purpose: a student's action has to land on the counselor's calendar. It is narrow:
  the token owner is the student's own `profiles.counselor_id` (never client input), the row (read with the service
  role) must name that counselor and that student as primary, create only on a meeting the student just reserved
  (`booked_by_student`, no event yet), move/delete only the event the row points at, through the same suiteApi
  calls (`sendUpdates=none`, no attendees). **Invites** are the counselor routes' round (`prepareInviteRound` /
  `startInviteDelivery`, SEQUENCE through `private.meetings_ics_sequence`) run on the service client with the
  booked student as the only attendee, so it reaches the student and the counselor's own copy and nobody else;
  they spend their own bucket, `meeting-invites:booking:<owner>` 60/h (`prepareInviteRound`'s `bucket: "booking"`),
  never the counselor's own `meeting-invites:<owner>` allowance. **The counselor is told** (`kind 'system'`
  notification + `student-booking-counselor` email, 20 a day per student, `booking-notice:<student>`): "Ana booked
  Check-in on Wed, Nov 11, 9:00 AM EST" in the counselor's booking zone, "moved a meeting to", "cancelled the
  meeting on", and a body saying who set the meeting up; never more than the first name, type and time.
  **`PATCH /me/booking/:id { startsAt }` / `DELETE /me/booking/:id`:** any scheduled meeting where the caller is the
  PRIMARY student (`meetings.student_id`; an attendee-only student gets 404 `meeting_not_found`, like a meeting that
  doesn't exist), whoever booked it; refused with 409 `already_cancelled`, 409 `not_scheduled` (held, no-show or
  already started), 409 `ask_your_counselor` (another counselor's meeting, another attendee on it, or guardians
  invited: the round would reach people the student can't see, so the student is sent to the counselor), 403
  `student_changes_off` (`students_can_reschedule` off), 409 `inside_cutoff` (less than `cancel_cutoff_hours`
  real hours away). A move keeps the meeting's length (an open-ended one becomes an hour), is checked on the grid
  ignoring itself (its own row by id, and the calendar busy interval with exactly its times), then
  `reschedule_meeting_slot` (`20261111000012`, service role, same advisory lock, overlap excluding itself; errors as
  `book_meeting_slot` plus `meeting_not_found`), then the event moved (a failure puts the old times back, 503
  `calendar_write_failed`), `meeting-update` round, notice. A cancel is a conditional `scheduled -> cancelled`
  (pointer cleared, the counselor routes' cancel), so a second is 409 `already_cancelled` and emails nobody; the
  event delete is best effort (`calendarRemoved: false` when it failed, true when nothing is left; the failure is
  logged with the meeting, provider and event ids only, and the counselor's notice adds "It is still on your
  Google|Outlook calendar; delete it there."), then the `meeting-cancel` round and the notice. **Caps:** 20 book/move/cancel calls an hour per student
  (`booking-actions:<student>`, 429) and at most 10 upcoming scheduled self-booked meetings (409
  `too_many_bookings`). No new path carries a token (`lib/requestLog.ts` unchanged). **Deploy order:** after
  `20261111000001`, either order with the code; without it only PATCH answers 503 `booking_unavailable`. **POST has
  no idempotency key**: after a lost response a retry gets 409 `slot_unavailable` (the student's own new meeting
  blocks the slot), so the app refetches the student's meetings before reporting a failure. Not in
  `REQUIRED_SCHEMA`. Tests: `test/unit/booking-write.test.ts`, `test/integration/booking-write.test.mjs` (needs the
  API and the run started with `BOOKING_BUSY_FIXTURE`; a counselor's grant row with no Google client configured is
  the failing provider).
- **Student booking, part 3: the calendar for every mode, and a linked Google booking page** (`lib/bookingPage.ts`,
  `createPlainCalendarEvent` in `lib/suiteApi.ts`, `createBookingPlainEvent` in `lib/bookingCalendar.ts`). An
  in-person or phone booking now goes on the counselor's connected calendar too, as a plain event (no conference, no
  attendees, `sendUpdates=none`; Google when connected with Calendar, else Outlook), stored in the same
  `calendar_provider` / `calendar_event_id` pointer so a move or cancel follows it, with the same rollback as a Meet
  type (a failed write releases the reservation, 503 `calendar_write_failed`); `POST /me/booking` answers
  `calendar: "added" | "not-connected"`. A Meet/Teams booking with no calendar connected still books without a link,
  and the counselor's notice now says so ("It has no Google Meet link yet: add one to the meeting..."). **The booking
  page** is the counselor's own Google Calendar appointment schedule: `PUT /booking/settings { bookingPageUrl,
  bookingPageMode }` (`""`/null removes it; `alongside` | `instead`), only `https://calendar.app.google/<id>` or
  `https://calendar.google.com/calendar/...`, no credentials or port (`parseBookingPageUrl`; a stored value that
  fails the rule is read as none). `GET /me/booking/types` adds `bookingPage: { url, counselorName }` whenever the
  student's approved counselor has a settings row with a page, whatever `reason` says. `instead` makes Meridies'
  own booking read as `paused` (`meridiesBookingOn`): no slots, books or moves, cancels still work. The columns are
  `booking_settings.booking_page_url` / `booking_page_mode` (`20261118000001`, with a CHECK holding the same host rule;
  either deploy order, not in `REQUIRED_SCHEMA`): until it is applied `bookingPageReady` (zero-row probe, ready kept, missing rechecked after 30 s) is false, no query names
  the columns, `GET /booking/settings` says `bookingPageReady: false`, a PUT naming them is 503
  `booking_page_unavailable`, and students see no link. Tests: `test/unit/booking-page.test.ts`, the plain-event
  cases in `test/unit/booking-write.test.ts`.
- **The public booking link** (`20261121000001`; `lib/publicBooking.ts`, `lib/publicBookingStore.ts`,
  `routes/publicBooking.ts`, the slug routes in `routes/booking.ts`). Every counselor has a Calendly-style share link,
  `/public/book/<slug>`, that anyone (a prospective family, no account) uses to book one of their active meeting
  types in the same free slots their students see. **The slug** (`booking_settings.public_slug`, unique) is the name
  slugified (accents folded, 40 characters, "counselor" when nothing is left) plus 5 characters from a 32-letter
  alphabet without l/o/0/1 ("jane-doe-4f7km"); the migration backfilled every existing settings row, and the API
  gives one to any row without it on its first `GET /booking/settings` (or PUT) with the service role
  (`writeSlug`): **a user session can't write it** (`private.booking_settings_slug_guard`, keyed off current_user),
  so a counselor can't pick "harvard-admissions". A counselor with no settings row reads `publicSlug: null` (making a
  row on a GET would flip "never set up", which decides whether students may cancel). `GET /booking/settings` adds
  `publicSlug` and `publicBookingEnabled` (default true); `PUT` takes `publicBookingEnabled`; `POST
  /booking/public-link/rotate` (10 an hour) answers `{ publicSlug }` with a new suffix and the old link 404s at once
  (409 `booking_not_set_up` with no settings row). **The public routes** (absolute paths, no auth, service role,
  everything keyed by the counselor the slug resolved to): `GET /public/book/:slug` -> `{ counselor: { name,
  practiceName (the firm's name, null when solo), logoUrl (https only), timezone }, types: [{ id, name,
  durationMinutes, mode }] }`, never the counselor's email; `GET /public/book/:slug/slots?typeId&from&to` -> exactly
  `GET /me/booking/slots`' answer (`slotsFor`); `POST /public/book/:slug { typeId, startsAt, name (1-120), email,
  phone? (40), note? (1000), website? }` (strict, no control characters) -> 201 `{ booking: { id, startsAt, endsAt,
  mode, joinUrl, typeName } }`. An unknown or malformed slug, `public_booking_enabled` off, booking paused or never set
  up, replaced by the Google booking page (`instead`), or an unapproved counselor are **the same 404
  `booking_link_not_found`** (`publicLinkOpen`), so a link says nothing about the account. **Booking** is the student
  path's rules: the start must be one the slots offer now (`slotOpen`), duration and mode from the type, at most 3
  upcoming bookings per address per counselor (409 `too_many_bookings`), reserved with
  `public.book_public_slot` (service role only) under **the same advisory lock** as `book_meeting_slot`, which
  re-checks approval, booking on, the link on, the type and its exact length, and overlap with meetings and public
  bookings; a race or a stale slot is 409 `slot_unavailable`. Then the counselor's connected calendar, like a
  student's booking (Meet/Teams conference event when that provider is connected, else a plain event on Google then
  Outlook; titled "<type> with <name>", the booker's email, phone and note in the description; a provider failure
  releases the row, 503 `calendar_write_failed`; `createPublicBookingEvent` in `lib/bookingCalendar.ts` is the second
  deliberate use of the counselor's token, for a row naming the slug's counselor, scheduled, with no event yet).
  **After the answer** (never fails the booking): the booker gets an email with an .ics REQUEST (UID
  `meeting-public-<id>@meridiesai.com`, organizer the counselor, Reply-To the counselor; template
  `public-booking-confirmation`), the counselor a bell notice and an email with an .ics PUBLISH copy ("Maria Lopez
  booked Intro call on Tue, Jan 5, 9:00 AM EST", the email, phone and note, Reply-To the booker; template
  `public-booking-counselor`), and `public.public_booking_to_pipeline` puts the booker on the Contact Pipeline: a
  contact of the counselor's workspace whose parent or student email matches (open first), else a new one in the
  first stage (name as the card's title, email and phone in the parent fields, owner the counselor, source "Booking
  link"), plus a `meeting` timeline entry "Booked <type> for <date>"; no stages yet (pipeline never opened) means no
  card. **The honeypot**: a non-empty `website` gets a 201 decoy booking and nothing is stored or sent (the link and
  type are still resolved). **Limits**: in process 60 reads / 10 books a minute per address; DB-backed 600 reads and
  10 books an hour per address, 5 books a day per booker address (hashed key, across counselors), 40 a day per
  counselor. **Busy everywhere**: `meetingBusy` (student slots and the link's) adds scheduled public bookings, and
  the migration re-creates `book_meeting_slot` / `reschedule_meeting_slot` with the same check, so a student can't
  take a family's slot. **Storage**: `public_bookings`, a table of its own rather than a nullable
  `meetings.student_id` (every per-student read, the owner guard, the attendee trigger, the invite rounds and caseload
  transfer key on it); owner-only RLS (select, and update of `status` only, scheduled -> cancelled, which stamps
  `cancelled_at`), no anon or student access, approval gate; `manage_token_hash` is reserved for a later "manage my
  booking" link and nothing writes it yet. **The calendar feed**: the counselor's whole calendar (not one student's)
  carries each as kind `meeting`, `id` `meeting:<booking id>`, title "<type> with <name>", `studentId: null`,
  `publicBooking: true` (not a `meetings` row: the app mustn't open it with `/meetings/:id`) and, in the app's feed,
  `htmlLink` (its Google event page, `lib/calendarLink.ts`; null on Outlook or with no event); the subscribed iCal
  feed says only "Meeting". **The counselor cancels one** (`lib/publicBookingCancel.ts`, routes in `routes/booking.ts`, no migration):
  `GET /booking/public/:id` -> `{ booking: { id, typeName, mode, name, email, phone, note, startsAt, endsAt, status,
  joinUrl, calendarProvider, contactId, cancelledAt, createdAt } }` (the caller's own row on their own client, else 404
  `booking_not_found`); `POST /booking/public/:id/cancel` (counselor only, 60 an hour) -> `{ booking, calendarRemoved }`:
  a conditional `scheduled -> cancelled` on the caller's session (the `status` grant; the guard stamps `cancelled_at`;
  a second or racing cancel is 409 `already_cancelled` and emails nobody), which frees the slot (everything counts
  scheduled bookings only); then the event on the counselor's own calendar is deleted with **their own** token
  (`deleteCalendarEvent`; best effort like a student's cancel: `calendarRemoved: false` when the provider failed, ids
  logged, the pointer kept since a session writes only `status`). After the answer: the booker gets
  `public-booking-cancellation` (Reply-To the counselor) with an .ics CANCEL for the original invite (same UID
  `meeting-public-<id>@meridiesai.com`, SEQUENCE 1; the invite was 0), and a booking with `contact_id` gets a
  `meeting` timeline entry "Cancelled <type> on <date>" in the counselor's booking zone (inserted on the caller's
  session). Both answer 503 `public_booking_unavailable` before the migration. Tests:
  `test/unit/public-booking-cancel.test.ts`, `test/integration/public-booking-cancel.test.mjs` (MAILPIT_URL for the
  .ics). **Not built**: the booker's own cancel/reschedule link, public bookings in the data export. **Deploy order:** either; not
  in `REQUIRED_SCHEMA`. Until applied (`publicBookingReady`, zero-row probes, ready kept, missing rechecked after 30 s)
  the public routes and rotate answer 503 `public_booking_unavailable` (also without the service key), settings leave
  the two fields out, a PUT naming `publicBookingEnabled` is 503, and slots and the feed read no public bookings.
  Tests: `test/unit/public-booking.test.ts`, `test/integration/public-booking.test.mjs`.
- **The practice system folders can't be deleted.** "Practice templates" and
  "Policy & research" are `is_system` folders keyed by `folders.system_key`,
  unique per owner. They can be renamed but not deleted or moved, because the
  Colleges tab files research into "Policy & research" by key. Counselors who
  existed at migration time were backfilled; newer ones get them on their
  first Files read (`lib/practiceFolders.ts`).
- **Estimate with AI scores the polygon, and a counselor's number still wins** (`20261125000002`; `lib/polygonEstimate.ts`,
  `POST /ai/polygon-estimate { studentId }`, counselor with edit access, 20 a minute, `ai_runs` module `polygon-estimate`,
  governed by the practice's "AI summaries" switch). It builds the `student-ai` context (which leaves the polygon itself
  out, so the model never anchors on the scores it replaces), asks DEEP_MODEL for one 0-100 integer and a reason of at
  most 240 characters per visible axis, and `cleanEstimate` keeps only the student's own axis keys, rounds and clamps the
  score and bounds the reason (nothing usable is a 503). A `null` score means no evidence at all for that axis: the axis
  keeps its formula score and the reason says what is missing. **The scale is the admitted-student polygon's**
  (`college_admitted_profiles`: MIT/Stanford 95-99, NYU/Michigan/Berkeley 85-94), so a counselor can lay the two shapes
  over each other; it is not "a solid student is 50". Results go in `student_polygon_axes.ai_score` / `ai_rationale` /
  `ai_scored_at`; `auto_score` is never touched, so the counselor's polygon read does not overwrite an estimate.
  **Precedence is `manual_score` > `ai_score` > `auto_score`**, in the generated `score` column (dropped and re-added by the
  migration, so the history trigger records an AI-driven move like any other) and in `toAxisDto`. `POST
  /:id/polygon/reset` clears AI estimates too (and still works before the migration: it retries without the AI
  columns). The reason (`aiRationale`) is the counselor's: `polygonResponse` blanks it for a student's read and the legacy
  `toPolygonAxis` (which reaches students) carries `aiScore` only. **Deploy order:** migration first; before it the route
  answers 503 "Estimate with AI isn't switched on yet" and everything else is unchanged. Not in `REQUIRED_SCHEMA`.
  **Recs and the six detail nodes are axes too** (`20261126000001`): Leadership, Awards, Service, Research, Arts and
  School fit (`EXTRA_NODE_GUIDE` in `lib/polygonEstimate.ts`) are default polygon axes that start **hidden**, and Recs
  (`recs`, derived: recommendation `deliverables` complete over assigned) is a default axis that starts shown, so the 2D
  chart and the 3D solid are one set of nodes and a node deleted in either is the same hide/delete. Estimate with AI scores
  every visible axis plus any of the six that is hidden (`loadPolygon`'s `hidden`); `student_stat_nodes`
  (`20261125000003`) is no longer read or written (its scores were copied onto the axes by the migration; the table is left
  in place). `loadPolygon` no longer returns `nodes`. Legacy readers of the axes (`GET /polygon`, `GET /students/:id`,
  `/overview/student-summaries`) skip hidden axes, so a hidden one is never drawn. `POST /:id/polygon/reset` puts the six
  back to hidden. **Deploy order:** migration, API, then app (an app first draws the five-axis solid). Tests:
  `test/unit/polygon-estimate.test.ts`. Known limit: activities carry no impact tier, so depth is inferred from
  text; on a thin record a repeat run moves a score by about 5 points, not more.
- **A polygon holds at most twelve visible axes.** A trigger refuses the
  thirteenth (errcode 23514; ten before `20261126000001`); a default axis the counselor removes is `hidden`,
  not deleted, so its history keeps its parent. `ensure_default_polygon_axes`
  seeds the five, Recs and the six hidden detail axes only for a student with no axes at all.
- **`ai_runs_module_check` is extended additively.** The migrations that add
  a module label (`mass-invite`, `college-research`, `email-template`,
  `profile-update`, `submission-review`, `import-mapping`, `import-cleanup`, `message-translate`, `catalog-proposals`, `college-features`) read
  the current CHECK back and add theirs, so they never drop another area's
  label and re-running one is harmless. Keep the `AiModule` union in
  `lib/anthropic.ts` in step; an unknown label fails the audit insert, not the
  request, so it would go unnoticed.
- **Essay word counts are the database's** (`essays_set_word_count`, also on
  `essay_versions`); routes don't accept a client's count.
- **A pasted Doc link has no count until its text is read** (`lib/essayText.ts`, `lib/coherenceDocs.ts`; no
  migration). An essay that only carries `external_url` has an empty body and `word_count` 0 until
  `POST /application/essays/sync` or a Narrative Coherence run reads the Doc in, so 0 there is "not read yet", not
  "empty": `essayTextState` calls a pasted link with no text and no `text_synced_at` `pending` (a first read stamps
  `text_synced_at` even for an empty Doc), and tells it from `read`, `unreadable` and `empty`. A linked Doc is read
  only with the grant of whoever linked it (`link_owner_id`, `linkedGoogleDoc`) through sync's own
  `exportDocTextResult` (`readLinkedEssay`, which both sync and Coherence call). The essay DTO's `readable` is false
  while `pending` (the app shows "—", not 0). `GET /application/coherence` counts a pending personal statement as on
  file (each doc carries `textState`; `pickStatement` still prefers one with text) and `POST /application/coherence`
  reads ticked pending Docs first (`readTicked`, at most 25, four at a time) and answers 409 `coherence_docs_unread`
  naming each ticked document it couldn't read and why (`unreadDocsMessage`), never a report that quietly left one
  out. Tests: `test/unit/essay-text.test.ts`.
- **A Doc's count is the essay's, kept current** (`lib/essayText.ts`; no migration; tests
  `test/unit/essay-word-count.test.ts`, `test/integration/essays-relink.test.mjs`).
  - Only the essay counts: a linked or Drive-picked Doc is cut down with `essayOnly` (AxIS quotes the start and end,
    code takes that slice; the essay's `prompt` is the hint when a Doc holds several), the rule uploads already use.
    `essay_kind` "other" (materials) is counted whole.
  - Read again only when Drive's `modifiedAt` is after `text_synced_at` (`stillCurrent`); every real read stamps
    `text_synced_at`. Rows read before `READ_RULE_SINCE` are read once more so whole-Doc text gets cut down; move that
    constant forward if the fix ships after it.
  - Essays sync also re-reads essays filed from a Drive pick (`readPickedEssay`): only by `documents.owner_id`, only a
    confirmed Google Doc, cut down under the document AI rules. A Coherence run re-reads ticked linked Docs that changed
    (a failure there keeps the text on file).
  - `PATCH /application/essays/:id` with a different `externalUrl` (and no `body`) clears the old text to `pending`,
    then reads the new Doc if the caller may. Removing the link keeps the text.

### The student view (SV Demo v2)

A signed-in student sees their own record, and "me" is always the JWT: the
`/me` routes take no student id, and everywhere else `resolveStudentId`
refuses another student's. The rules, each enforced in route code *and* in
the database (`20261010*`):

- **The strength profile is read-only for the student.** They read their
  polygon and its recorded history (`GET /me/polygon`, `/me/polygon/years`,
  or `/student-page/:id/polygon*` with their own id); every axis write is
  counselor-only (`requireRole("counselor")`, and RLS through
  `private.counselor_can_edit_student`). A student's read derives today's
  scores in memory (`loadPolygon(..., { persist: false })`) and writes
  nothing, so it never touches the history.
- **Counselor tasks are not the student's to edit.** On a task with
  `source = 'counselor'` the student records progress only (status, words,
  percent, ticking a step done); renaming, re-dating, re-scoping or deleting
  it is refused by the route and by `deliverables_guard_student_edits`. Stage
  inserts/deletes and task document links are counselor-only.
- **Self-added tasks are visible to the counselor.** `POST /tasks` from a
  student writes `source = 'student'`, `created_by` = the student; those rows
  are theirs to edit and delete, show on the counselor's `GET /tasks?studentId`
  (filter with `source`), and never count as stalled work in the
  accountability sweep.
- **Profile updates are filed into the sheets.** Profile Update (AxIS, Haiku,
  `ai_runs` module `profile-update`) asks one question at a time; the server,
  not the model, decides when a record is complete, re-validates every field
  (the description is capped at 150 characters) and files it as a row of
  `activities` or `awards` (`source = 'ai'`) plus a `profile_updates` log row
  the counselor reads at `GET /students/:id/profile-updates`. It never writes
  essay prose. AxIS coaches the entry before it is filed (QA round 10): it asks
  for scope, numbers, role and dates, may suggest how to frame it, and files
  only when the record is complete in code *and* the model says the student
  confirmed the read-back (`readyToFile`); luck or a purchase ("won the
  lottery") is never filed (`listable: false`, and `notAnAchievement` in code).
  `POST /profile-updates/from-document { documentId }` reads one of the
  student's own files (PDF, image, .docx/.txt, .xlsx/.csv in the capped parse
  process; the hand-in's document rules and byte cap) and returns proposed
  rows, storing nothing; `POST /profile-updates/file { draft }` files one the
  student confirmed, under the same checks. **Only the API writes the log** (bug sweep 2026-11-28, R2-1 follow-up,
  `20261218000002`): clients may only SELECT `profile_updates`; `fileDraft` writes the sheet row on the student's own
  client and the log row with the service role, for the caller's own id only, so a student can't put a "filed update"
  in front of their counselor through PostgREST. Test: `test/integration/profile-updates-server-only.test.mjs`.
  **`POST /application/activities/from-document { studentId?,
  documentId }`** (the student, or a counselor who can edit them; 20 a minute) proposes Activities rows from an
  activity list in the student's Files for the Application page (`lib/activityListImport.ts`): a .xlsx/.csv whose
  header row names the Common App's columns ("Activity type", "Position", "Organization", "Description", "Grades",
  "Hours per week", "Weeks per year" and the usual variants; a title row above it is skipped) is read in the capped
  parse process **without a model**, each row checked by `parseDraft` (description capped at 150, grades and
  numbers validated, an activity type matched to the Common App list or left missing); any other file goes to
  `proposalsFromDocument` (now taking the student id; AxIS, Haiku, its usual gates), 503
  `activity_import_unavailable` without a model key. Answers `{ filename, read: "sheet" | "ai", proposals: [{ draft,
  missing, onSheet }] }` (`onSheet`: the sheet already has that organization and position). Sensitive kinds are
  refused. **Nothing is written**: the counselor adds each row they confirm through the sheet's own routes.
  Tests: `test/unit/activity-list-import.test.ts`.
  **An activity list can also fill the sheet by itself** (`POST /application/activities/import-from-document { studentId?,
  documentId }`, same people, 20 an hour; `lib/activityImport.ts`): it takes those proposals and **writes** the
  activities that aren't `onSheet` as `source = 'ai'` rows (never changing or removing a row, stopping at the 30-row
  cap, a full sheet answers before any read), and answers `{ added, skippedDuplicates, full }`. The app calls it right
  after an upload filed as `activity-list`. Honors are not written; no `profile_updates` log row (only a Profile Update
  filing writes one). Test: `test/unit/activity-import.test.ts`.
- **The roster's Last login** (no migration). `GET /students` rows carry `lastActiveAt` (`profiles.last_active_at`, stamped hourly by `touchLastActive`; `rosterLastActive` in `lib/inactivity.ts`: an ISO instant, null when never or unreadable); the school practice type is `profile.practiceType`, no column. Counselor-only: `GET /students/:id` and `/me` don't carry it. Test: `test/unit/rosterActivity.test.ts`.
- **The questionnaire fills the record** (`20261023010001`-`04`). The
  onboarding questionnaire saves `profiles.profile.intakeAnswers` (`PATCH
  /auth/me`, the profile bounded at 300,000 bytes measured after the merge,
  on that route and the counselor's `PATCH /students/:id`
  (`lib/profileSize.ts`; a profile already over may shrink, never grow), and
  in the database for PostgREST writes too, in the same measure (the UTF-8
  bytes of the jsonb text, which `profileBytes` reproduces, so the two agree
  on what fits): `profiles_column_bounds` (`20261024000081`) also bounds
  every other client-writable profiles column (name, school, hometown and
  title 200, headline 300, avatar link 2048, phone 40, time zone 80, class
  year 10; clipped at signup, refused past the bound on update unless the
  value shrinks). `GET /students` reads named columns, not `*`), and a trigger on
  that column (`private.sync_intake_answers`) copies every answer that has a
  real field into it, through the import pipeline's own functions
  (`import_value_ok`, `import_current_value`, the compare-and-set
  `import_set_field`, `import_insert_row` with `source = 'intake'`): high
  school (linked to the catalog on a unique name match), hometown, class
  year, the GPA with its scale (never converted; 'Something else' fills
  nothing) and its range as text ("3.7–3.99 unweighted", "4.5+ weighted (5.0
  scale)"; none on a 100-point scale), class rank, test status, SAT sections
  and total (the sum when only sections are given), ACT, AP/IB scores (an IB
  exam's option reads on the IB scale), advanced courses (not the grade
  level: `courses.grade` is the mark), activities (the type mapped onto
  `ACTIVITY_TYPES`, anything else "Other Club/Activity"; text cut to the
  sheet's limits), honors (keyed on name and year), first-gen, intended
  majors and the **optional date of birth** (`20261111000007`:
  `intakeAnswers.birthday`, `YYYY-MM-DD`, into
  `student_personal_details.birthday`). `private.intake_birthday` keeps only
  a real calendar date, not in the future, of a student aged 10 to 25 that
  day. A non-empty string that fails it is skipped as `invalid` and changes
  nothing; an empty or non-string answer counts as no answer, so it takes
  back a birthday the questionnaire wrote that is still unchanged. It is a
  minor's, so it is the only date of birth copied, never logged or named by
  value in a report, and `birthday` is not on the AI allowlist, so no model
  reads it. "Cleared" is not "gone": the raw answer stays in
  `profiles.profile.intakeAnswers.birthday` and `intake_fills` keeps an
  unsalted hash of it; a true removal would need an explicit delete path
  (not built). Once copied it takes part in roster-import matching
  (`lib/imports/match.ts`: name plus birthday, and a different birthday is a
  contradiction), the same as one a counselor entered. The info card marks it
  `fromQuestionnaire: "birthday"`; no backfill.
  Rules: **fill only what is empty**; a re-saved questionnaire may
  change a value (or take back a row, or a field whose answer is gone) only
  while it is still exactly what the questionnaire wrote, compared by hash
  in `intake_fills` the way import provenance compares; anything the
  counselor, an import or the student edited elsewhere is never touched
  again, and a cleared value or deleted row stays gone. Grouped fields move
  together or not at all (GPA, scale and the other GPA column; the three
  SAT figures; class rank and its value), and a student's GPA is never
  written under a counselor's scale that doesn't match. Citizenship, aid
  need, aid types, FAFSA status, country, English test and the background
  note are copied nowhere: they stay in `profiles.profile.intakeAnswers`,
  which no AI feature reads (`student_personal_details.citizenship` is on
  the AI allowlist, so the questionnaire never fills it). Each group runs in
  its own subtransaction and the save never fails because of the sync; a
  `progress_events` row (`intake` / `edited`) names the fields changed and
  why others were skipped, never a value. Held import data still wins: the
  Ready to apply queue defaults a field the questionnaire filled (unchanged)
  to accept and says `currentSource: "intake"`. The counselor sees what came
  from the questionnaire: `fromQuestionnaire` on `GET /student-page/:id/info`
  and `/me/overview` (info card keys still as the questionnaire left them)
  and `source` plus `fromQuestionnaire` on each `GET /application/sheets`
  row, read through `intake_filled_fields(p_student)` (`can_view_student`),
  degrading to no marks without the migration. `20261023010004` backfills
  everyone who has answered when it is applied (not yet in production);
  `select private.backfill_intake_answers();` (or `('<student id>')`) re-runs
  it safely and skips archived students. Before `20261023010002` a save
  stores the answers as it always did and copies nothing. Data
  the student reports clears the matching setup steps (`lib/studentSetup.ts`)
  like any other data, before the counselor has checked it.
- **Files is "My documents".** A student lists, uploads into and pastes links
  into their own student folder only (`assertFileableFolder`, restrictive RLS).
- **What the counselor asks for is the student's To-Do** (`20261012000001`).
  The New student page's intake requests ("Transcript", "Resume") become
  counselor tasks of kind `document` when the student joins (a trigger on
  `profiles.counselor_id`, because `accept_invitation` links the student after
  it marks the invitation accepted), and a request added later becomes one
  too. Each task carries `intake_invitation_id` / `intake_request_id`, and two
  triggers keep them in step: the task completing ticks the request on the
  counselor's Overview card, the counselor ticking or unticking the request
  completes or reopens the task. Tasks are never deleted when a request is.
- **New students: Submit, receive, confirm** (`20261015000001`,
  `lib/newStudentIntake.ts`). On a request from New student the student's
  upload only *attaches* the file (`POST /tasks/:id/submissions` does not
  move the task), or they type an answer (`PATCH /me/intake/:taskId`,
  `deliverables.intake_answer`). `POST /me/intake/submit` runs
  `submit_intake()` (SECURITY DEFINER: every outstanding item needs a file or
  an answer), moves them all to `review`, has AxIS read the files **as advice
  only** (`nextTaskStatus(..., advisory)` returns null; no student email) and
  tells the counselor once. Only items that move on this Submit are read and
  named: a repeated Submit reads nothing again and tells nobody (the API
  drops ids that were already in review or complete before it called the
  function; since `20261024000043` the function moves, returns and stamps
  nothing when nothing is left to move), and one after a send-back covers
  that item alone. A submitted (`review`) or received (`complete`) item is
  with the counselor: the student can't move its status, and can't send an
  item to review except through Submit (409 from `PATCH /tasks/:id`; the
  guard trigger since `20261024000044`, which tells Submit's own write apart
  because `submit_intake` runs as its owner, not `authenticated`). Otherwise
  "back to in progress, Submit again" re-read every file and re-emailed the
  counselor in a loop. On any database the counselor hears about at most 3
  Submits a day per student and AxIS reads one item at most 3 times a day
  (`consumeRateLimit`), and the email subject carries at most 60 characters
  of the student's display name. The counselor ticks each item received
  (`PATCH /invites/:id { receive }`, which sets the request's `provided`) or
  sends it back with a note (`{ sendBack }`: the task returns to the student,
  the files come off it, `submitted_at` clears), then confirms (`{ confirmed:
  true }`, only with every request received, or named in `waive`: `{ confirmed: true, waive: [requestId, ...] }`
  confirms over requests the counselor doesn't need yet; every open request must be received or waived, and an
  id nobody asked for refuses the confirm). The waiver is **stored, never inferred**: in the same write that sets
  `confirmed_at`, each waived request gets `"waived": true` in `invitations.intake_requests` (`markWaived`). It stays
  an open task, never marked received, and `GET /me/intake` names those requests as `waivedRequestIds`
  (`my_waived_requests()`), so the student's red card stays for those only; `submit_intake()` takes their Submit after
  confirmation while a waived request is still open (`20261101000001`), and refuses it as before for anyone else
  confirmed (a legacy backfill or a request removed after its task was made also leave open tasks, and must stay
  closed). The counselor's notice about such a Submit links to the student's page, since the Building card is gone.
  Before that migration a Submit answers 400 "Your counselor already has everything" and `waivedRequestIds` reads
  empty. `GET /invites/building` carries `acceptedByName`, the name the student signed up
  with, which the app prefers to the invitation's `fullName` (what the counselor typed before they joined). A student never sets an intake
  task `complete` (the guard trigger). `GET /invites/building` lists
  invitations with `confirmed_at` null, each request with its status, files,
  answer and AxIS's read.
- **A counselor can add a student's documents before the student joins** (`20261124000008`;
  `lib/invitationDocuments.ts`, `routes/invites.ts`). An invitation is the only record of a new student until they
  accept (no `profiles` row, no student folder), so files are **staged against the invitation**:
  `invitation_documents` (counselor-owned RLS, approval gate; no anon grant). The browser uploads to
  `student-documents` at `<counselor id>/<invitation id>/<ts>-<name>` (the first segment is the uploader's own id, which
  the bucket policy already accepts) and registers it with `POST /invites/:id/documents { storagePath, filename, kind?,
  title?, mimeType?, sizeBytes? }` (counselor only; the path must be exactly that shape, no SVG/HTML, `assertPathClaimable`,
  500 a day, at most 50 per invitation; 409 `invitation_accepted` once they have joined, so the app switches to the
  student's own Files routes; 409 `invitation_closed` for a revoked one). `GET /invites/:id/documents` lists,
  `DELETE /invites/:id/documents/:docId` removes the row and the object. `GET /invites/building` adds `documentCount`
  (staged files on a pending invitation; 0 once accepted). **On accept** the trigger `invitation_documents_on_accepted`
  (SECURITY DEFINER, after update on `invitations`, the pipeline-contact trigger's pattern) calls
  `ensure_student_folder`, files each staged row as a `documents` row in it (owner and uploader the counselor, `source
  'upload'`; financial, IEP/504 and counselor-only kinds are kept out of AI and not queued for extraction, the rest are
  queued), and deletes the staged rows; the object never moves. **The path is checked in the database too**
  (`20261216000004`, bug sweep 2026-11-28, C1): the trigger inserts as its owner, so `documents_guard_storage_path`
  never sees these rows, and a counselor could stage another user's row-less file through PostgREST and own it once
  a throwaway student accepted. `private.invitation_documents_guard_path` holds a client INSERT to the API's rules
  (`<auth.uid()>/<invitation_id>/<one segment>`, `document_storage_path_ok`, no SVG/HTML, not
  `document_path_taken_by_other`) and refuses a client UPDATE of the bucket, path, filename, type or counselor (moving
  `invitation_id` stays allowed); the accept trigger files only `<counselor id>/<one of their invitations>/<file>`
  paths with no object of anyone else's there (`private.invitation_documents_path_fileable`), and drops the rest
  unfiled; the migration deleted existing staged rows that fail that rule. **A resend or a second send** revokes the pending
  invitation and inserts a new one, and `insertInvitation` moves the staged rows onto it (`moveStagedDocuments`) only
  from the Resend's own invitation (`POST /invites/:id/resend` passes `resendOf`) or from a replaced invitation whose
  name and the new one's are both non-blank and equal under `sameStudentName` (`stagedDocumentSources`, the rule the
  info carry below uses). Otherwise they stay on the revoked invitation (bug sweep 2026-11-28, A1): parents often share
  one address, and a sibling invited there later (a different name, or none) must never receive another child's
  transcript or IEP/504. The supersede returns each replaced row's `full_name` for this.
  **The student guard** `private.documents_guard_student_restricted` is redefined in the same migration to hold only the
  `authenticated` and `anon` roles: `accept_invitation` runs in the STUDENT's session, so without that the trigger's own
  insert was refused (it queues extraction and files restricted kinds under the counselor). Not in `REQUIRED_SCHEMA`;
  without the file the routes answer 503 `invitation_documents_unavailable` (`invitationDocumentsReady`) and
  `documentCount` reads 0. **Not done:** staged files of a revoked or dismissed invitation stay in Storage (a sibling's
  case above leaves them there too, and a later invite or Resend replaces only a still-pending invitation, so it never
  brings them back); nothing creates essay or activity rows from them. Tests: `test/unit/invitation-documents.test.ts`,
  `test/integration/invitation-documents.test.mjs`, `test/integration/invitation-documents-path-guard.test.mjs`.
- **A counselor can fill in a student's info before the student joins** (`20261127000001`; `lib/invitationInfo.ts`,
  `routes/invites.ts`). `invitations.info` (jsonb, `{}` by default, a check keeps it an object with `pg_column_size(info) <= 40000`) holds
  what the info card would, keyed by `infoPatchSchema`'s camelCase keys minus `gradYear` (that is `invitations.grad_year`)
  plus `highSchoolId` and `privateNote` (4000). The app writes it only through the API's routes, but a counselor's own client could technically write the column
  (`grant update (info)` to `authenticated`, nothing for `anon`; a student can't read it); it is bounded by the
  40000-byte check and the accept trigger tolerates garbage. The counselor's data export (`/account/export`) reads
  invitations with `*`, so it now includes `info` (the counselor's own data). `GET /invites/:id/info` answers the card's shape
  (`draftInfoView`: what a draft can't know is empty) and `PATCH /invites/:id/info` (body `draftInfoPatchSchema`, strict;
  a null or "" clears a key; `highSchool` is matched to the catalog on every patch that carries it; a patch that
  touches a GPA, the scale or the birthday is checked against the stored draft with the patch on top and refused 400
  when the student's tables would refuse it: `draftValueProblem`, the GPA range, `gpaOverScale` in the card's words, and
  "Birthday must be between 1980 and 2030.") merges through
  `merge_invitation_info`, one atomic RPC, so two quick edits to different fields lose neither. 404 for another
  counselor's invitation, 409 `invitation_accepted` ("They've joined, so their details live on their own page now.";
  GET still answers) or `invitation_closed` (revoked, or any status but pending), and 503 `invitation_info_unavailable` before the
  migration; `GET /invites/building` adds `infoCount` (the key count, 0 for `{}`), **absent before the migration**, which
  is how the app knows to keep linking the card to the old page. **On accept** the trigger `invitation_info_on_accepted`
  copies it into the student's record **filling blanks only**, a value the student already has is never overwritten,
  in five destinations (profile phone and school, `student_personal_details`, `student_academics`, the primary parent,
  the private note; the three GPA columns fill together and only when all three are blank, a scale alone counting as
  a GPA on file, while SAT, ACT, rank and rigor fill one by one), each in its own sub-block that warns with the destination, the invitation id and the sqlstate
  only (never a value: a minor's birthday) and never blocks accepting; `high_school_id` only when the student's school is
  also blank; the parent is inserted when the student has none and the draft has an email or phone (a parent name alone
  is NOT copied, `guardians` needs one of them), as counselor-added with alerts on, which the guardians guard would
  otherwise undo (it sees the accepting student as the adder), so the trigger sets `meridies.axis_restore`
  transaction-locally around that insert. **A resend or a second send** carries it
  (`carryInvitationInfo`, called by `insertInvitation` after `moveStagedDocuments`; `pickInfoToCarry` is the rule) only
  from the Resend (`POST /invites/:id/resend` passes `resendOf`) or from a superseded row whose name and the new one's are
  both non-blank and equal under `sameStudentName`; otherwise it stays on the revoked row and is NOT copied, because parents
  often share one address and a sibling invited there later (a different name, or none) must never receive another
  child's details. The old row keeps its copy; best effort, never throws, logs the error code only. **Deploy order:**
  migration first is the recommended order, either order is safe; not in `REQUIRED_SCHEMA`, and without the file the routes answer 503, `infoCount` is absent and
  nothing else about invitations changes (the carry issues its select, which fails with 42703 before the migration, and then returns quietly). Tests:
  `test/unit/invitation-info.test.ts`, `test/integration/invitation-info.test.mjs`.
- **Staged files and details go only to the invited address's own account** (bug sweep 2026-11-28, A2;
  `20261216000007`, must apply after `20261216000004`). The invitation link stays a bearer link: any unconnected student
  holding it joins. But when the accepting account's confirmed sign-in email (`auth.users.email` with
  `email_confirmed_at`, case and spaces ignored: the `/me/invitations` rule) isn't the invited address and something is
  staged (an `invitation_documents` row or a non-empty `info`), `private.invitations_hold_staged` (BEFORE INSERT OR
  UPDATE on `invitations`) sets `invitations.staged_held_at`, and both accept triggers file nothing: the files stay in
  `invitation_documents`, the details in `info`, neither readable by the student. The counselor's Confirm on the New
  student card (`confirmed_at` null -> set) releases them, only while the joined account is still on their roster, and
  the accept triggers then file exactly as they would have at accept. No client writes the column (no grant; the
  trigger overwrites it on every write). `GET /invites/building` adds `stagedHeld` (false without the column,
  `heldInvitationIds`) and counts a held invitation's staged files in `documentCount`. Tests:
  `test/unit/invitation-staged-hold.test.ts`, `test/integration/invitation-staged-hold.test.mjs`.
  **The counselor is told** (`20261217000002`, after `20261216000007`; `lib/stagedHoldNotice.ts`): when
  `staged_held_at` turns from null to set, the trigger `invitation_staged_hold_notify` writes ONE bell notification to
  the invitation's counselor while approved (kind `invite`, urgency `high`, href the New student card; covers a direct
  `rpc/accept_invitation` too): "Someone other than <invited> joined with your invitation", who joined (their sign-in
  email and name, one line, 80 characters), what is on hold, "Confirm only if it is your student", and the held files'
  names in `action_items` (5). POST /invites/accept then emails the same words once (`emailStagedHold`, template
  `staged-hold-counselor`, reads only the invitation the caller just accepted; never throws). A matching-email accept
  never holds, so never notifies; a push carries only the generic invite line. `GET /invites/building` adds
  `joinedEmail` (the joined account's sign-in email) and `heldFiles` (names only, up to 50) while held, else null / [].
  `GET /invites/:id/documents` lists a held invitation's files for its counselor. No notification preference applies
  (none covers invitations; the intake Submit notice has none either). Deploy order: either; not in `REQUIRED_SCHEMA`.
  Tests: `test/unit/staged-hold-notice.test.ts`, `test/integration/invitation-staged-hold-notice.test.mjs`.
- **Setup steps clear themselves** (`lib/studentSetup.ts`). For a confirmed
  student, `GET /work-items?includeDerived=true` adds `origin: "setup"` rows
  (GPA & scores, strength profile, recommend colleges, activities, guardian,
  first meeting) and `GET /me/setup` the student's four. Nothing is stored:
  each is a question about the record asked on every read, so whatever fills
  the data (the counselor, the student, AxIS, an import) clears the step.
- **The student hands a file in, AxIS checks it.** `POST /tasks/:id/submissions`
  (`{ documentId }`, a file already in the student's documents) adds a
  `submission` row, the only `deliverable_documents` row a student may write,
  and moves the task to `review`. `lib/submissionReview.ts` then answers the
  quick refusals at once and reads the file after the response (PDFs and
  images as attachments, .docx/.txt as text). The refusals come first, in
  this order: the task rule (`refusalFor`, through `documentReadableForTask`:
  an unconfirmed type, keep-out, a waived recommendation letter, the
  practice's document-reading switch and `ai_access = 'excluded'`; `other`,
  `essay`, `common-app` and the like are read, and the sensitive kinds
  (`SENSITIVE_DOCUMENT_KINDS`: financial, award letter, recommendation
  letter, IEP/504, counselor-only) are refused unless the counselor set the
  file to `allowed`, a product decision of 2026-10-16), a link, a format it
  can't open, over 10 MB. **The file is downloaded on the caller's own client**, never the
  service role, and only when the row names the documents bucket and a path
  of a safe shape (`lib/storagePath.ts`), so Storage RLS decides and a row's
  path can't reach another object. The same file handed in again while the
  task waits on a check changes nothing (200, `review.status: "skipped"`);
  otherwise a student's hand-ins are capped at 6 a task an hour and 40 a day
  (`enforceRateLimit`, 429; a counselor handing in for the student, or AxIS
  for them, spends their own AI quota and isn't held by the student's
  count), and counselor notices (bell and email) at 3 a
  task an hour and 20 a student a day, on every path into the review. The
  counselor's email subject carries the student's name, not the task title;
  the client polls `GET /tasks/:id`. AxIS (`submission-review`, Haiku) decides
  only whether this is what was asked for and usable, never grades or
  rewrites it. The task title and instructions, the student's name, the file
  name and the file's text each reach it in an untrusted-data block
  (`reviewPrompt`). **Hand-in values** (`20261108000005`, `lib/handInValues.ts`):
  the GPAs, class rank and a test score it copies off the file, as printed,
  are a list on the check (`extracted_values`, no client grant: the table's
  insert/update grants are per column, so a new column needs its own grant),
  unverified until a counselor who can edit the student confirms them with
  `POST /tasks/:id/checks/:checkId/values/confirm` (`{ values: [{ key,
  printed, profileWas }] }`, 1-4 keys; 409 "This hand-in changed. Reload to see
  it." when a printed value isn't the stored one). Confirm also writes each to
  the profile under the info card's rules (`infoPatchFrom`: a GPA 0-6, "N of M",
  an SAT total 400-1600 by 10, an ACT composite 1-36, never a section score;
  then `assertGpaFitsScale`, 400) through `apply_hand_in_values` on the
  counselor's client, only where the profile still holds `profileWas` (a newer
  edit is kept and reported in `kept`); a value the profile can't take is
  confirmed without being saved. Reads (`GET /tasks`, `/tasks/:id/tracker`, the
  New student card) carry each value with the profile's value now
  (`current`). The findings always name each value too, "Weighted GPA
  (unverified, from the student's file): 4.3" (the app before PR C reads them
  there; Confirm hides the lines its list repeats). Before the migration there
  is no list and Confirm is a 503. Accepted only
  completes the task: an `on-track` check and the task complete, nothing
  written to the record.
  Needs a fix: `below-the-brief`, the task back to `in-progress`, and the
  student is told what to upload instead. The counselor gets one
  notification and one email per hand-in; the student gets both when AxIS
  hands it back (profile email, like task assignments; each send is a
  `message_deliveries` row, templates `submission-review-*`). `POST /tasks/:id/review` re-runs it (the counselor; or the student on their own unfinished task, under the hand-in limits and with no notices). A student who changes their display name (`PATCH /me/settings`) gets the latest file on up to 5 tasks AxIS handed back re-checked quietly (`recheckAfterNameChange`), since AxIS compares a file to the name on file.
  Tracker verdicts are counselor and service-role writes only; a student
  could write one through PostgREST before this migration.
- **A student can't archive or restore themselves.** Archiving takes a
  student out of the escalation sweep, scheduled parent messages and
  reminders, so `archived` on `PATCH /students/:id` is a counselor's, about
  someone else (`canArchive`), and `private.profiles_guard_self_archive`
  refuses a client write of one's own `archived_at` (`20261024000025`).
- **Preferences are the student's, alerts are not.** `student_preferences`
  (banner, theme, the student's own text/email reminder channels) is
  student-written and counselor-readable; `student_alert_prefs` stays
  counselor-written. The banner image lives in the private `student-banners`
  bucket under `<student id>/`, uploaded through a signed URL minted on the
  student's own token.
- **The banner can be any colour** (`20261105400001`): `bannerColor` ("#rrggbb" or null) on
  `PATCH /me/preferences`, stored in `student_preferences.banner_color` (CHECK on the hex shape); a colour
  wins over the preset, a photo over both. Before the migration `bannerColor` reads null and saving one
  answers 503 `banner_color_unavailable`; other preferences keep saving.
- **A high school's published profile** (`POST /high-school-profile/find { studentId? }`,
  `lib/highSchoolProfile.ts`, `20261105400002`): the student's own school, or a student a counselor can
  view. The catalog's `school_profile_url` when on file; otherwise cited research
  (`runWebResearch` on `DISCOVERY_MODEL`, module `college-research`, the school's name and town only, no
  student) keeps a URL only when it was cited, seen in the run, reads as a profile, and `checkLink` says
  ok. A catalog school stores it (an empty field only) and `profile_lookup_at`, so a school with no
  profile isn't searched again for 30 days. 5 an hour per user plus the daily AI budget, a student's at the
  student limits (`AI_STUDENT_DAILY_*`). A student needs an approved counselor (403 `counselor_not_connected`,
  `assertAiAllowed`); it is not one of the "Let students use AI tools" switch's tools. A school not in the
  catalog gets the link back, unstored in the database, and this process remembers the answer (found or not) by
  the folded name and town for the same 30 days (at most 2,000 schools, lost on restart), so a repeat, by anyone,
  runs no new search (sweep 2026-11-28, X2). Before the migration a catalog school is not remembered.
- **Settings is the display name and the theme** (`PATCH /me/settings`). The
  theme defaults to `light` (`20261013000001`); "Device" (`system`) is a
  choice, never the default.
- **The student's reminder channels send, to the student only.** With texts
  or email on in `student_preferences`, each open task due tomorrow
  (counselor's time zone, outside quiet hours) gets one reminder per channel,
  sent by `lib/studentReminders.ts` on the existing dispatch cron
  (`/communication/internal/dispatch`) under the `student-reminders` lease.
  The `message_deliveries` row (template `task-due-reminder:<date>`) is the
  dedupe record. The student writes `student_preferences`, so neither
  address there is a destination on its own: **email goes only to the
  sign-in address** (`profiles.email`, which no client writes; the address
  typed in Settings is not followed), and **a text goes only to the number
  the counselor recorded** (`profiles.phone_recorded_by_counselor`, set by a
  trigger when a counselor who can edit the student saves the student's
  phone, never by the student, `20261024000042`) and only when the student's
  reminder number is that same number. Without the migration, or with no
  number recorded, no reminder text goes out; a number is recorded only when
  a counselor saves it on the card (nothing copies one at acceptance), and a
  phone saved before the migration must be saved once more. At most 5
  reminders per channel per student per due date, counselor tasks first;
  neither a text nor an email carries a title the student wrote (a generic
  line instead, because `accept_invitation` doesn't match the account email
  to the invitation and the sign-in address is only as verified as the
  signup: Supabase's "Confirm email" must stay on, `LAUNCH_CHECKLIST.md`),
  a text carries a counselor's title only up to 60 characters with no link,
  address or long number in it, and the greeting uses at most 40 characters
  of the student's first name. `GET /me/messages` lists what was sent to the student; RLS
  `message_deliveries_student_self` (`20261013000002`) returns only rows
  addressed to them, never their guardians' or the counselor's.

### Students' AI tools (`20261111000020`-`22`)

A student can run Build College Lists, Narrative Coherence, Activities Build, the scholarship Ask box and the
questionnaire's AI fill, each the counselor's tool with small changes, **only while their practice has switched "Let
students use AI tools" on**. Decided 2026-11-07 (Brandon), and it replaces the older position that kept students off
these tools (the "essay restriction" below still holds: nothing here writes essay prose).

- **The switch** is `practice_settings.student_ai_tools`, **off by default** (a practice with no row, and every
  existing row, reads off). `lib/practiceSettings.ts` reads it for a student fail-closed (`studentPracticeSettings`:
  no counselor, an unapproved counselor, a read error or an older `my_practice_ai_settings()` all read off), and
  retries its select without the column when the migration isn't applied. `assertAiAllowed` holds a **student** on
  the five tool modules (`narrative-coherence`, `concierge`, `college-list`, `scholarship-match`, and since
  2026-11-28 `intake-fill`, `POST /me/intake/fill`, which only the student's onboarding and profile-questions pages
  call: `STUDENT_TOOL_MODULES`), never a counselor; off is 403 `student_ai_tools_off`. `requireStudentAiTools` /
  `assertStudentAiTools` gate the routes that spend no model call themselves; `GET /me/ai-tools` answers
  `{ enabled }` for the app (never an error). Only a firm owner/admin or a solo counselor changes it
  (`PATCH /settings/privacy { studentAiTools }`).
- **No approved counselor, no AI** (sweep 2026-11-28, X2/A9). For a student, `assertAiAllowed` reads the practice on
  **every** module, not only the gated ones: no counselor, an unapproved or revoked one, or a read that failed is 403
  `counselor_not_connected` ("Your counselor needs to connect first..."), so a self-registered student spends nothing
  (the school profile lookup, Profile Update and every other ungated module included). A student of an approved
  counselor still runs the ungated modules (Profile Update, the school profile lookup) whatever the switch says. A
  counselor's ungated modules read nothing new. `POST /ai/essay-advice` is counselor-only (`requireRole`): no student
  screen calls it, and its prompt is written for the counselor.
- **A lower cap.** A student's daily limits are `AI_STUDENT_DAILY_CALLS` (40) and `AI_STUDENT_DAILY_USD` ($1). Every
  model call a request makes picks its budget subject through `userSubject(userId, role)` (`lib/aiBudget.ts`):
  `runStructured`, `streamChat`, web research (`researchSubject`), AxIS (`lib/axis/llm.ts`) and the meeting summary's
  test double. Only a counselor gets the counselor's limits; any other role gets a student's. A job acting for a
  counselor with no request (`runStructuredUnattended`) keeps `{ userId }`, the counselor's. No DB change.
  `test/unit/ai-gate-callsites.test.ts` fails on a bare `reserve({ userId ... })`. (Before 2026-11-28 web research
  passed no role, so a student's school-profile lookup, Sonnet with web search, was charged at the counselor's $10 and
  300 calls a day.) The monthly limits and the company ceiling are shared, so many students can still use up the
  day's ceiling: that is why the switch is off by default. (A combined student-pool line would be the real protection
  if it is ever on by default.)
- **Build College Lists.** `GET /colleges/list-builder/{schools,defaults}`, `POST /colleges/list-builder` and
  `POST /ai/college-list-chat` accept a student (`requireRoleIn("counselor","student")` + the switch; `resolveStudentId`
  pins them to themselves); `explain` and the alumni-outcome notes stay the counselor's. `POST /colleges/list-builder/add`
  (student only, strict `{ collegeIds }` body) puts schools on their own list as Interested through `addToList`, skips
  any already there, and **the server tags each Reach / Target / Safety** (`lib/studentListFit.ts`: the Builder's own
  `studentOdds` + `fitFor` on the student's numbers, always WITH scores, so it can differ from a test-optional run's tier).
  The database refuses a student-set `fit`, so the tag is one service-client column write on the rows the request just
  inserted (keyed on the row, the student and `added_by`; `test/unit/service-callsites.test.ts` records why).
- **Narrative Coherence** (`20261111000021`). A student reads, inserts and deletes only a `coherence_reports` row they
  created about themself, and reads/writes only the `narrative_flags` of those reports (a trigger limits a student's flag
  update to status and the task link). The counselor's policies are untouched, so they read every report; `ranBy` is
  derived from `created_by`. The routes drop their student refusals; a student's run uses a direct brief instead of
  `buildStudentContext` (which stays counselor-only, spec section 4), the student-addressed prompts of
  `lib/studentToolPrompts.ts`, and one more filter: any bullet in the student's own voice (`isStudentSafe`) is dropped. A
  request for wording gets questions and no model call. No counselor-addressed activity alignment for a student.
- **Activities Build** (`20261111000022`). `opportunity_matches.origin` ('counselor' default | 'student'). A student's run
  has **no review step**: rows are `origin student`, status `suggested`, and the request is filed under their own
  counselor with `constraints.ranBy = "student"` (which keeps each side's "last search" apart). A student Tracks
  (`saved`, linked to their own to-do) or dismisses; they can't set `approved`, `sent` or `counselor-review` (400) or touch
  a program their counselor sent. `GET` also returns `tracked` (saved/applied) for both sides.
- **Scholarships.** Scan and Track (`PUT .../recommend`) need no AI and always worked for a student; only the Ask box is gated.
  `ScholarshipDto.applyUrl` is new; the seeded catalog has none (`url` = `source_url`).
- **Deploy order:** either, for every migration (each states why). **Tests:** `test/integration/student-ai-tools.test.mjs`
  (switch, authz, RLS, fit, model paths when `FAKE_ANTHROPIC_URL` points at a stand-in model), `test/unit/student-ai-tools.test.ts`,
  `student-list-fit.test.ts`, `student-tool-prompts.test.ts`, `coherence-report-dto.test.ts`, `program-dto.test.ts`,
  `scholarship-dto.test.ts`.

### A student's own messages and calendar events (QA round 10, `20261105000017`)

`routes/studentOwn.ts` (student only, under `/me`). **`POST /me/messages/counselor`** `{ body }` (4,000
characters, 10 an hour and 30 a day) emails the student's own counselor (`profiles.counselor_id` from the
row `authenticate` loaded, approved only, fail closed) at their sign-in email with Reply-To the student's
sign-in email (`lib/studentToCounselor.ts`, template `student-to-counselor`), and keeps a copy as an
`inbound_messages` row (channel email, party student, `provider_message_id` `app-student:<uuid>`) through the
service role, so it lists on the counselor's `GET /communication/:id/replies`. `GET /me/messages/counselor`
reads those rows back for the caller. Email-backed, not an inbox. Without `20261103000002` the email still goes
and nothing is listed. **`POST/PATCH/DELETE /me/calendar/events`**: `student_calendar_events` (student writes
their own; anyone who can view the student reads), shown in the calendar feed as kind `milestone`, type
`personal`, `personal: true`, for the student and for a counselor scoped to that student; 503
`student_events_unavailable` and no feed rows before the migration. **Deploy order:** either; not in
`REQUIRED_SCHEMA`. The feed also carries each `student_colleges` deadline (`college:<id>`, kind `deadline`)
while the school is not decided, skipping one the counselor entered by hand as a deadline with the same school
and date. **Scholarship Ask AxIS** (`POST /student-aid/:id/scholarships/ask`) now searches the whole eligible,
open catalog (`scanScholarships(..., { wholeCatalog: true })`), lets the model pick by short keys checked
against that pool, and returns `found` (each `isNew` when it wasn't in the list shown) and `searched`.

### Practice branding (`20261111000008`; `lib/branding.ts`, `routes/branding.ts`)

A logo, a banner and an accent colour, persisted (the app kept them in localStorage as data URLs). **Two scopes,
one shape:** a counselor in a firm reads the firm's (`firms.logo_url`, `banner_url`, `accent_color`,
`accent_color_source`, which already existed) and only an owner or admin changes it; a solo counselor has their own
`counselor_branding` row (owner-only RLS both ways, approval gate). `GET /branding` answers `{ scope: "firm" | "solo",
canEdit, logoUrl, bannerUrl, accentColor, accentColorSource }`; `PUT /branding` takes `{ accentColor?: "#RRGGBB" | null,
accentColorSource?: "default" | "logo" | "banner" | "manual", logoUrl?: string | null, bannerUrl?: string | null }`
(strict) and answers the same shape; a colour without a source is `manual`, null is `default` (the rule
`PATCH /firms/mine` always had: both now call `brandingColumns` / `firmBrandingUpdate` and `assertFirmBrandingEditor`).
`POST /branding/upload-url` `{ kind: "logo" | "banner", contentType: "image/png" | "image/jpeg" | "image/webp",
sizeBytes }` (20 an hour) answers `{ bucket, path, token, uploadUrl, publicUrl, expiresIn, maxBytes, contentType }`;
the client PUTs the bytes to `uploadUrl` (or `uploadToSignedUrl(path, token, file)`), then saves `publicUrl` with PUT.
**The bucket** `branding` is public-read, PNG/JPEG/WebP only, **never SVG** (a browser runs its script), 4 MB per object
(a logo is held to 2 MB by the API), and has **no storage.objects policy**: no client writes or lists it. Objects
are `<firm id | counselor id>/<kind>-<16 hex>.<png|jpg|webp>`, named by the API, and only a signed upload URL the API
minted with the service role (after the owner/admin check) writes one. **A saved URL** must be exactly this project's
public URL of such a path in the caller's own folder, of the field's own kind (`ownBrandingPath`: rebuilt and compared
as a string, so look-alike hosts, ports, credentials, queries, dot segments and encodings fail; plain http only when
`SUPABASE_URL` is a loopback). Before saving, the object is read back: missing is 400 "hasn't finished uploading",
over the kind's size or bytes that aren't the image the extension says (`sniffImageType`) are removed and refused. A
replaced or cleared image is removed, best effort and only from the caller's own folder. `counselor_branding`'s CHECKs
hold each URL column to its kind in the counselor's own folder; the host is the API's check (the migration can't know
the project URL). **The folder cleans itself and is capped** (no cron): before minting, `POST /branding/upload-url`
lists the scope's folder with the service role, removes objects of the API's naming scheme older than two hours
(`BRANDING_STALE_MS`: a signed upload URL lives two hours, so nothing that old can still be on its way to a save) that
are not the saved logo or banner (`brandingCleanup`; anything else in the folder is never touched and still counts),
then answers 429 `branding_folder_full` when 10 objects remain (`BRANDING_FOLDER_MAX`), so unsaved uploads can't
become free public hosting. A removed object can stay visible for up to an hour through Storage's CDN cache. A
counselor who joins a firm keeps their unused `counselor_branding` row and its objects, and gets them back if they
leave. `PATCH /firms/mine` takes https logo and banner URLs only (plain http and data URLs refused); narrowing it to
the branding bucket's own paths follows with the app slice, so existing firm rows and AxIS's `practice.update` keep
working until then. **Deploy order:** either; not
in `REQUIRED_SCHEMA`. Without the file a solo counselor's GET/PUT and every upload answer 503 `branding_unavailable`,
and firm branding reads and saves as before. **Not verified:** real Supabase Storage on production (signed uploads to a
bucket with no policy were tested on the local stack only). Known limits: an upload that is never saved stays in the
bucket until the next upload URL for that folder cleans it; old firm URLs written through `PATCH /firms/mine` are never removed. Tests:
`test/unit/branding.test.ts`, `test/integration/branding.test.mjs`.
### Student profile pictures (no migration; `lib/studentAvatar.ts`, `routes/studentAvatar.ts`)

The student (their own) or their **primary** counselor sets or removes a student's photo; a collaborator, even with
write access, gets 403 (`profiles`' update policy is the primary counselor's, and the write runs on the caller's own
client). `POST /students/:id/avatar/upload-url` `{ contentType?: "image/jpeg", sizeBytes }` (≤ 5 MB, 20 an hour)
answers `{ bucket, path, token, uploadUrl, expiresIn, maxBytes, contentType }`, minted with the service role (the
private `student-banners` bucket's insert policy is student-self only). The path is `<student id>/avatar-<16 hex>.jpg`,
named by the API; the app crops to a 512 px JPEG and PUTs the bytes to `uploadUrl`. `PUT /students/:id/avatar
{ path: string | null }` (60 an hour) accepts only exactly that student's avatar shape (`isOwnAvatarPath`), reads the
object back (missing: 400 "That photo hasn't finished uploading"; not a JPEG or over 5 MB: removed and 400), writes
`profiles.avatar_url = 'storage:student-banners/<path>'` (`toAvatarRef`), removes the previous photo best effort, and
answers `{ avatarUrl }`; null clears it. Before each new upload URL, that student's abandoned `avatar-*.jpg` uploads
(older than two hours, not the saved one) are removed, and 5 unsaved ones answer 429 `avatar_folder_full`; the banner
in the same folder is never touched. **Reads:** `avatar_url` is never returned raw. `toMeridiesUser` defaults to
`unsignedAvatarUrl` (an https URL, e.g. Google's, unchanged; anything else null); `GET /students`, `GET`/`PATCH
/students/:id` and `GET`/`PATCH /auth/me` sign stored references in one `createSignedUrls` batch (1 hour,
`signAvatarUrls`) for the rows their own RLS query returned, and only when the reference's folder is the row's own id
(a student can write any string to their own `avatar_url` through PostgREST). `GET /students/:id` and `GET /auth/me`
add `avatarEditable`. Without the service key or the bucket the routes answer 503 `avatar_unavailable` and reads show no
photo. Tests: `test/unit/student-avatar.test.ts`.

**A counselor's own picture** (`routes/counselorAvatar.ts`; app Settings › Customize). Same storage and rules, no id in the
address: `POST /profile/avatar/upload-url` and `PUT /profile/avatar` (`requireRole("counselor")`, so a pending counselor
is refused like everywhere else), the folder is the caller's own id, and the write runs on the caller's own client.
`GET /auth/me` already signs the caller's `avatar_url`, and now sends `avatarEditable: true` to a counselor, which is how
the app knows the routes exist (an older API sends none, so the control stays hidden). Without the service key or the
bucket the routes answer 503 `avatar_unavailable`.

### Calendar: internal deadlines, test dates and the subscribed feed (`20261111000002`)

**More on the feed** (`lib/calendarFeed.ts`). Besides the school's deadline (`college:<row>`), a college list row's
`custom_deadline` ("Your deadline", the counselor's internal date) is its own `deadline` item `college-custom:<row>`,
titled "<School>: your deadline", detail "The school's deadline is Jan 5, 2027" when the dates differ; same status
filter and hand-entered dedupe as the school's, and the same `ref` (the row id), so a type reassignment moves both. A
student's `student_academics.planned_test_date` is a `milestone` `test:<student>` of pseudo-type `test` (like
`personal`: not a `FeedKind`, since `calendar_event_type_assignments.event_kind` is check-constrained), titled
"Planned test date", detail the status (Scheduled, Prepping, Retaking), skipped when `test_status` is `taken` or
`test-optional`. Both show on the counselor's calendar (whole or one student) and the student's own.
`practice: true` marks a practice event (`calendar_events`): the counselor's own to move, and also on the shared events in
a student's feed, so a client gates dragging on role as well. `seriesId` (a meeting's or practice event's repeating series,
null for a one-off) is there only once `20261129000003` is applied: the meeting select names `series_id` only after
`seriesReady()` (`lib/seriesSchema.ts`, a zero-row probe: ready kept, missing rechecked after 30 s) sees the column, because
an explicit select naming it earlier is a 42703 and a 500 for every counselor's calendar; a practice event reads `select *`
and carries it when its row has the key. Pure parts:
`collegeFeedItems`, `testFeedItems`. Tests: `test/unit/calendar-feed.test.ts`, `test/integration/calendar-feed.test.mjs`.

**Repeating series** (`20261129000003`; `lib/recurrence.ts`, `lib/seriesSchema.ts`, `lib/seriesInvites.ts`, the
`/series` routes in `routes/meetings.ts` and `routes/calendar.ts`). A repeating meeting or practice event is ordinary rows,
one per occurrence, sharing a nullable `series_id` (an id the API mints; it names no table, null is a one-off). There is
no recurrence rule stored and no master row: every occurrence is edited, moved, held or deleted like any meeting.
`POST /meetings/series` (counselor, 20 a minute) takes a meeting's fields with `date`, `startMinutes`, `durationMins`,
an IANA `timeZone` and `repeat: { preset: daily | weekdays | weekly | biweekly | monthly, count (2-52) | until }`; every
occurrence starts at the same wall-clock time in that zone (across a DST change) and ends `durationMins` later. Limits
(`MAX_SERIES` 52, `MAX_SERIES_WITH_LINKS` 12 with `createConference`, `MAX_SPAN_DAYS` 366) are a 400 in words, never a
silent truncation. All or nothing: provider events first, then ONE insert and the attendee rows; any failure deletes what
was made. With calendar links the provider calls stop after 45 s (`SERIES_PROVIDER_DEADLINE_MS`): everything made is
deleted and the answer is 503 `calendar_slow` ("Calendar is slow, nothing was booked. Try again with fewer meetings or
without a calendar link."). The app must not auto-retry a failed series create and must refetch before reporting
failure (a create the app gave up on may still have finished). `PATCH /meetings/series/:seriesId { anchorId, scope: following | all, timeZone, notifyAttendees?, patch }`
changes the anchor and every later row (`following`) or every upcoming one (`all`), per row through `applyMeetingPatch`
(the same code as `PATCH /meetings/:id`): a move shifts each row by the anchor's wall-clock change (days, minutes), so a
row moved by hand keeps its offset; an end sets one length; `patch` takes only title, agenda, location, startsAt,
endsAt, and at least one of them (mode, link, status, attendees, guardians and the invite switch are per meeting: a 400). Held,
no-show, cancelled and past rows are never touched and counted in `skipped`; a row that fails is left as it was and listed
in `failed` (`{ id, date, message }`) with the answer still 200. `DELETE /meetings/series/:seriesId?anchorId&scope&timeZone`
deletes the same rows (attendee rows cascade). Practice events: `POST /calendar/events/series` (`startMinutes: null` makes
all-day rows), `PATCH` / `DELETE /calendar/events/series/:seriesId` the same scopes on the caller's own rows (`all` from
today in `timeZone`; an all-day row only has its date shifted). Another counselor's series is a 404, a student 403.
**One series change is one invite round** (`lib/seriesInvites.ts`): one email per recipient (the students attending,
guardians when invited, the counselor's copy) listing every affected date, charged once to `meeting-invites:<owner>` for a
create or an update and never for a cancel, so a 12-row series doesn't email a family 12 times or spend 12 of the 60 an
hour. The safe variant, until a real-inbox test of multi-event invites: only the create attaches a file (ONE .ics,
`METHOD:PUBLISH`, a VEVENT per occurrence with its own UID and SEQUENCE, no ATTENDEE); an update and a cancel are
text-only lists of the changed or cancelled dates ("change them there: your calendar keeps the old times until you do").
An update tells only about still-scheduled rows whose family-visible fields changed; `ics_sequence` is the trigger's, so
it rises only on changed rows. **The `series_unavailable` convention:** every series route asks `seriesReady()` first and
answers 503 `{ code: "series_unavailable", error: "Repeating events aren't switched on yet." }` until the column exists;
the feed then leaves `seriesId` out. **A meeting's own answers carry it too**: `GET /meetings`, `GET /meetings/:id` and the
POST/PATCH answers (all `select *` through `toMeeting`) return `seriesId` (the series id, or null for a one-off) when the row has a
`series_id` key and no key at all before the migration, so the app's meeting modal can offer the series scope (it opens every
meeting through `GET /meetings/:id`, not the feed). **Deploy order:** either; not in `REQUIRED_SCHEMA`. Tests:
`test/unit/kpi-meeting-dto.test.ts` (the `seriesId` cases), `test/unit/recurrence.test.ts`, `series-schema.test.ts`, `series-invites.test.ts`, `meetings-series-route.test.ts`,
`meetings-series-scope-route.test.ts`, `calendar-series-route.test.ts`, `meetings-patch-characterization.test.ts`;
`test/integration/meeting-series.test.mjs` (emails counted per recipient in `message_deliveries` and Mailpit).

**Subscribing** (`routes/calendarIcal.ts`, `lib/calendarIcal.ts`, `buildFeedIcs` / `feedIcsEvents` in `lib/ics.ts`).
`POST /calendar/ical` (counselor, 10 an hour) makes the feed URL, or replaces it (the old one stops at once), and
returns `{ url, webcalUrl, rotated, exists, createdAt, rotatedAt, lastFetchedAt }`: the URL is
`<PUBLIC_API_URL>/calendar/ical/<token>.ics`, shown **only in that answer**. The token is 32 random bytes (base64url);
`calendar_feed_tokens` (one row per counselor, service role only, approval gate) keeps its sha256. `GET /calendar/ical`
answers `{ exists, createdAt, rotatedAt, lastFetchedAt }` and never the URL; `DELETE` revokes. **The public
`GET /calendar/ical/:token.ics`** (absolute path, like `/pay/:token`) finds the row by hash on the service client, asks
`approvedCounselorIds`, builds the counselor's whole calendar from 30 days back to a year ahead in their time zone
(done items in, cancelled meetings out) with their full caseload, and answers `text/calendar` (`METHOD:PUBLISH`,
`X-WR-CALNAME:Meridies`, `REFRESH-INTERVAL` and `X-PUBLISHED-TTL` one hour; all-day items as `VALUE=DATE`, timed ones in
UTC; UID `feed-<id prefix>-<ref>@meridiesai.com`, e.g. `feed-college-custom-<row>`), with `Cache-Control: private,
max-age=300`, `X-Robots-Tag: noindex`, `Referrer-Policy: no-referrer`. A malformed, unknown, rotated or revoked token
and an unapproved counselor are the same 404 with the same body. Limits: 60 an hour per token, 600 an hour per address
(`enforceRateLimit`), plus 60 a minute in process. Making or rotating the URL is 10 an hour; revoking has its own bucket (120 an hour), so a
counselor who rotated a leaked URL several times can always still revoke it. `last_fetched_at` is written at most once a minute. The path is
dropped from request logs (`lib/requestLog.ts`). **What the file may say** (`feedIcsEvents`; the URL can be forwarded):
a student only as first name and last initial ("Ana P.: Common App essay"), a meeting only as "Meeting with Ana P., Ben
O." and its times (never its title, agenda, location or link), no item's detail or notes, no scores, never a student's
own events (`student_calendar_events`) or a cancelled meeting, and only names of students on the counselor's
caseload. Task, deadline, college and practice-event **titles appear in the file as written** (only meeting titles are
left out), so anything a counselor typed into a title travels with the URL; the Settings card should say so. **Deploy order:** either; not in `REQUIRED_SCHEMA`. Before the migration the three authenticated routes
answer 503 `calendar_feed_unavailable` (also without the service key or `PUBLIC_API_URL`) and the feed URL 404s.
Unverified: how often Google refreshes a subscribed feed (believed about daily; Apple and Outlook honour the hour
more closely). Tests: `test/unit/calendar-feed-ics.test.ts` (folding, escaping, all-day, injection through a title,
UIDs, privacy, the log), `test/integration/calendar-ical.test.mjs` (URL shown once, hash only, rotate, revoke, unknown
and unapproved 404, cross-practice leakage with a 260-student practice, privacy, headers, the rate limit).

### CSV import extras (`20261029000003`)

`POST /invites/bulk` recipients take optional `extras` (label -> value; at most 30 entries, labels to 80 characters,
values to 500), the other columns of a counselor's CSV from another platform. `createInvitation` keeps them in
`invitations.import_data` (jsonb, an object, 20 kB at most) and `GET /invites/building` returns them as `importData`
(read apart from `INVITATION_COLUMNS` by `importDataByInvitation`). They are shown on the Building profile card and
never copied into a student record, so a student's own answers always win; the client UPDATE grant is not widened, so
the counselor cannot edit them afterwards. The invitation is an ordinary `mass` one: same invite email, accept,
onboarding forms, requests and Confirm. **Deploy order:** either. Before the migration an insert that names the
column retries without it (`MISSING_COLUMN`), so the student is invited and only the extras are lost, and the cards
read `importData: null`. Not in `REQUIRED_SCHEMA`. Test: `test/integration/overview-invites.test.mjs`.

### The strength profile is optional, and the resume builder (`20261028000005`-`06`)

- **Hiding the strength profile** (`lib/polygonVisibility.ts`). Two switches, either hides it from the student:
  their own (`student_preferences.show_strength_profile`, `PATCH /me/preferences { showStrengthProfile }`) and their
  counselor's (`student_polygon_settings.hidden_by_counselor`, `PUT /student-page/:id/polygon/visibility { hidden }`,
  counselor with edit access only). The counselor's lives in its own table because `student_preferences` is
  student-writable and a student must not undo it; RLS and the route both refuse a student's write. `/me/overview`
  carries `strengthProfile: { visible, hiddenBy: "counselor" | "student" | null }` (the counselor's wins). **A
  counselor's hide keeps the data back too**: `/me/polygon`, `/me/polygon/years` and the student's own read of
  `/student-page/:id/polygon` answer 403 `polygon_hidden`; a student's own hide is a screen preference and blocks
  nothing. The counselor's polygon and its history are never touched, and `GET /student-page/:id/polygon` tells
  the counselor `hiddenFromStudent`. Without the migration nothing is hidden (a missing table or column reads as
  shown) and a write answers 503 `polygon_visibility_unavailable`. Not in `REQUIRED_SCHEMA`.
- **Resume builder** (`routes/resume.ts`, `lib/resume.ts`). `student_resumes` holds one resume per student: a
  template (`classic` | `compact`) and bounded, strict JSON content (header, education, activities with bullets,
  honors, skills). The student saves it (`PUT /resume`) and reads it (`GET /resume`); the counselor who can see the
  student reads it with `?studentId=`. **`POST /resume/draft`** (student only, 20 a minute, `ai_runs` module
  `resume`, Haiku, under the practice's "AI summaries" switch) turns up to 8 of the student's own activity rows into
  1-3 bullets each. The model sees only rows loaded from the student's record by id (never text the client typed),
  each wrapped as untrusted data, and the answer is checked in code: an id the request didn't name is dropped, and a
  bullet is dropped unless it is 8-160 characters, has no first-person word and states no figure the row did not.
  It drafts bullets only, no summary or story, so the essay rule holds; nothing is stored until the student saves.
  Without the migration the routes answer 503 `resume_unavailable`. Tests: `test/unit/resume-draft.test.ts`.
- **Resume adjuster** (`POST /resume/adjust`, `lib/resumeAdjust.ts`, `lib/applicationText.ts`; the app replaced the
  builder with it, `student_resumes` is untouched). Body `{ documentId, studentId? }` (strict): the student, or a
  counselor who can edit them, names a resume file in the student's documents; it is read on the caller's client
  (`readStoredText`: documents bucket and a safe path only; .txt/.md/.docx through `lib/documentText.ts`, a PDF in
  the capped worker of `lib/pdfText.ts`, a scan is unreadable) under the task document rule
  (`documentReadableForTask`). AxIS (`resume-adjust`, Haiku, 10 a minute, under the practice's document-reading
  switch) gets the resume's lines and the student's Activities and Honors rows as untrusted data and returns line
  edits; `cleanSuggestions` keeps only an edit whose original is one of the resume's lines (the resume's own text is
  returned, not the model's copy), adds no number the resume or the rows don't hold, has no first person (unless the
  line did), and is one per line, at most 15. Answers `{ lines, suggestions }`; nothing stored. Without
  `ANTHROPIC_API_KEY`, 503 `resume_adjust_unavailable`. Tests: `test/unit/resume-adjust.test.ts`.
- **Essay files are counted from the essay** (`POST /application/essays/from-document`). PDFs are read too (the capped
  worker), and AxIS (`essay-body`, Haiku, the document-reading switch, only for a confirmed file the AI may read and
  not for `essay_kind = 'other'` materials) quotes the first and last words of the essay among a title, the prompt
  and notes; `locateEssay` finds the quotes in the text (whitespace-loose, never a model offset) and keeps that
  verbatim slice only when it holds 30+ words and a quarter of the document, else the whole text. The body is that
  slice, so the database's word count counts the essay; nothing is rewritten. `essayId` fills an existing row (a
  prompt's row, an empty record) instead of adding one. The app no longer calls `POST /application/supplement-docs`
  (the route stays). Migration `20261105000071` sets Stanford's eight prompts (unverified, so the app says to check
  the school's page) and adds both `ai_runs` labels; either deploy order. Tests: `test/unit/application-text.test.ts`,
  `test/unit/application-sheet-fields.test.ts` (every sheet cell's patch is accepted and reads back).
- **Supplements layout** (`lib/supplementLayout.ts`, no migration). `GET /application/essays` adds
  `supplementLayout: { preferred, oneDocument }`: `preferred` is the counselor's choice for the student,
  `"per-school" | "combined" | null`, stored as `supplementsLayout` in `profiles.profile` (read with
  `profile->>supplementsLayout`, so the blob isn't loaded); `oneDocument` (`detectOneDocument`) is
  `{ essayIds, schoolCount, name } | null`, set when at least two supplement rows have a source and every one is the
  same source (`sourceKeyOf`: a Google Doc by its file id, any other link with its fragment dropped, else the
  supplement Doc, else the `documents` row; a link wins, so two imports of one Drive file are one source). Rows with
  nothing behind them, the personal statement and materials (`other`) don't count. Deterministic, no model.
  The app opens Combined when `preferred` is null and `oneDocument` is set; the choice always wins.
  `PUT /application/supplements-layout { studentId, layout: "per-school" | "combined" | null }` (counselor with
  edit access; a student gets 403; null clears the choice) merges the key into the profile like `PATCH /students/:id`.
  `GET /application/supplements/combined?studentId=` (view access) answers `{ sections: [{ essayId, text, from,
  truncated, wordCount }] }` for the Combined page, in the essays' order: each row's own `body` (`from: "row"`), or, when rows
  share a source and the same text (one document filed on several prompts), that prompt's part of it
  (`splitAtPrompts`, the line holding the prompt's wording to the next one, like the supplement Doc sync's
  `splitAnswers`; `from: "split"`) only when every prompt is found (30+ characters of wording, on one line), else the
  whole text (`from: "shared"`, which the app shows once). A split part carries its own `wordCount` (`countWords`),
  since the row's count is the whole document's; otherwise `wordCount` is null. Text is the document's own, cut, never written; 20,000
  characters per row at most. Either deploy order: an older API has neither field nor route and the app keeps
  Per school with the choice in the browser. Tests: `test/unit/supplement-layout.test.ts`.
- **Coherence's activity alignment** (`lib/activityAlignment.ts`). `GET /application/coherence` adds `alignment`:
  the Activities and Honors sheets sorted into Research, Service and Competitions (by category and by the row's own
  words; hours per year from hours per week x weeks per year), the declared majors, which entries connect to a major
  (its own words plus a small table of each field's usual ones) and plain notes for the counselor ("Nothing listed
  under research"). Deterministic, no model, nothing stored, no migration; null when the sheets can't be read.
  Tests: `test/unit/activity-alignment.test.ts`, `test/integration/student-view-extras.test.mjs` (all three).

### College results and scholarship tracking (`20261028000001`)

Nothing new is stored in a new table. A school's decision is `student_colleges.status` (`denied` is the
rejected the app shows; `enrolled` is the student's one final choice, kept one per student by a trigger) with
`decision_date`; student and counselor both edit it through `PATCH /application/college-list/:id`
(`decisionDate`; `enrolled` only on an accepted school, 409 otherwise). When the **student** records a decision
a trigger writes a `college-result` notification for their primary counselor (approved only). A tracked
scholarship is a `scholarship_matches` row: `POST /aid/scholarships` adds one by hand, `PATCH` takes status
(`saved` = to apply, `applied` = submitted, plus `not-awarded`), `amountCents`, `awardedCents` (only meaningful
once awarded: winning with no figure assumes the amount applied for, any other outcome clears it), `deadline`
and `requirements` (`[{ id, label, done }]`). "Applying to N" is `student_personal_details.colleges_planned`
(`collegesPlanned` on the info routes). `GET /overview/student-summaries` adds `gradYear`, `collegesPlanned`,
`applying`, `results` and `scholarships` per student, and `recommendations` (`{ planned, done }`: the student's
`deliverables` of kind `recommendation`, and how many are `complete`; the card's "Recs" stat, no migration, the app
treats it as optional). `lib/resultsAvailability.ts` turns a missing column into
`503 college_results_unavailable`; the summaries' table reads take the new columns separately so they degrade, never fail.
`scholarships.awards` is what the Overview's per-student dropdown shows, and it is detail only (a failed read leaves it
empty, never fails the page): `won` is the tracker's awarded rows by name (`{ name, cents }`; the tracker stores no
school and no per-year figure, so neither is claimed) and `bySchool` is one row per award letter with a scholarship
(`{ school, name, perYearCents }`: one academic year at that school). The figure is the letter's own `scholarships_cents`
(what the manual award-letter form saves: a total and no line items, and what the comparator uses), else its scholarship
line items added up; a letter with one scholarship line is named by it, otherwise "Scholarships". Grants and zeros are left
out. The two lists are never added together and `wonCents` is still the tracker's alone. At most 25 of each per student.

### Application rounds and official deadlines (`20261126100002`; `lib/officialDeadlines.ts`)

A school on a student's list is applied in one round, `student_colleges.round` (ED, ED2, EA, REA, SCEA, RD, rolling,
priority; the board's round badge, student and counselor both pick it), and that round's date is
`student_colleges.deadline` (the board's "Due", typed by hand when Meridies has no date). `custom_deadline` is the
counselor's own earlier date and is not the round's.

- **Official per-round dates live in ONE place: `public.college_round_deadlines`**, one row per (college_id,
  admission_cycle, round): `deadline` (a real date with its year), `source_url` (required: the page it was read on),
  `evidence` (the sentence that states it, at most 300 characters), `checked_at`. The cycle is `currentCycle()`'s key
  ("2026-2027", turning over August 1, the same as `college_supplements`). **A scraper or a curated load writes here
  with the service role, upserting on the primary key** (`on conflict (college_id, admission_cycle, round) do update`);
  no client writes it. The database refuses a round outside the list, a cycle that isn't two years in a row, and a
  date outside its cycle (July 1 of its first year to August 31 of its second), so last year's page can't be filed
  as this year's. Every signed-in user reads it (the auto-fill runs as the caller); the approval gate is attached.
- **Where a date comes from** (`knownDate`): the official row for this cycle, else the catalog's curated summary
  (`colleges.deadlines`, "Regular Decision": "Jan 5", `catalogDeadline`), else nothing. `college_site_info.deadlines`
  ("Look up info & photo", model-read) is never used for it. The official rows themselves are written by the college features
  ingest's admissions-facts step (`lib/ingest/siteFactsStep.ts`, `officialRows`: first-year rounds, plain dates in
  the cycle, the quote on the school's own page, one date per round; see "College features ingest").
- **Adding a school** (`addToList`: POST /application/college-list, the list builder, accepted recommendations)
  fills the round's date. **Changing the round** (PATCH /application/college-list/:id, AxIS's `college_list.update`,
  whose undo puts the old date back) without a date in the same body follows `deadlineAfterRoundChange`: the new
  round's known date replaces whatever was there, a typed date included; with none known, a date that was filled in
  for the old round is cleared and a typed one stays; picking the same round again only fills an empty date. A school
  typed in by hand has no dates on file, so its typed date never moves.
- **GET /application/essays** `colleges` carry `round`, `deadline` and `status` (`toEssayCollege`), for the Essays
  section's "ED · Nov 1" and "Next deadline" in the app; never the counselor's date, fit or notes.
- **Deploy order: either.** Before the migration every read answers "no official dates" (remembered five minutes)
  and the curated summary fills as before; not in `REQUIRED_SCHEMA`. Tests: `test/unit/round-deadlines.test.ts`,
  `test/integration/round-deadlines.test.mjs`.

### Past students (`GET /alumni/analysis`)

A past student is an `alumni_records` row (Close cycle writes one per senior). `GET /alumni/analysis` (counselor,
`limit("alumni:analysis", 30, 60)`, `request.db`) answers `{ students, truncated }` in one read: per alum `gradYear`,
`cycle`, `highSchool`, `gpa: { unweighted, weighted, scale }` (live `student_academics`, never shown without the
scale), `sat` (superscore), `act`, `activities: { count, top }` (first 3 by `sort_order`: name, else position, else
organization), `schools` (`{ name, collegeId, result, round, decisionDate }`: the college list's statuses in the app's
words, `submitted` as `result: null`; an `admission_outcomes` row fills a school the list doesn't have, matched by
college id or name, `admitted` read as `accepted`/`enrolled`) and `enrolled` (the alum record's institution, else the
list's `enrolled` row). Scoped to the caseload (`past_student_sources`; the table reads use `caseloadStudentIds`,
unscoped under RLS past 250), at most 500 alumni (`truncated`). Nothing is aggregated, so no small-number
rule applies. Rules in `lib/pastStudents.ts`, tested by `test/unit/past-students.test.ts`.

### Application stories (`20261228000001`; `lib/stories.ts`, `routes/stories.ts`)

The applicant profile library. College students share how their application went on **Meridies Match** (`/share`);
the Match team (or Claude there, checked by the team) writes a de-identified version, and Match sends it here keyed by a
random `workspace_id` that means nothing outside Match. Consultants the Meridies team switches on read them in Workspace
(the demo's Past students → Application stories tab; the app port comes next).

- **Tables** (all RLS on, **no grant to anon or authenticated**; only the service role in `routes/stories.ts`):
  `story_profiles` (`workspace_id` uuid PK, `profile` jsonb, `major_area` / `categories` / `results` copied for the
  filters, `published_at` = first publish, `updated_at`), `story_access` (`counselor_id`, `enabled` default false,
  `changed_by` team email, `changed_at`), `story_agreements` (`counselor_id`, `version`, `agreed_at`), `story_opens`
  (`counselor_id`, `workspace_id`, `day`: one row a day), `story_feedback` (`counselor_id`, `workspace_id`, `useful`,
  `note` <= 600; one per consultant and story, a new answer replaces it). Opens and feedback are removed with their story.
- **Nothing identifying is stored**: no name, email, high school or raw answer. `storyProfileSchema` is Match's
  `FullProfile` exactly, `.strict()` at every depth, so an unknown field is **refused, not dropped** (Match then retries
  and alerts its team). The lists and limits are copied from Match's `lib/story-review.ts` / `lib/story-form.ts`: change
  them here when Match changes them.
- **Sync from Match:** `POST /stories/sync` with `Authorization: Bearer $STORIES_SYNC_SECRET` (32+ chars, the same value
  as Match's; constant-time compare; 503 unset), body `{ kind: "upsert", workspace_id, profile }` or
  `{ kind: "remove", workspace_id }`, answers `{ ok: true }`, which Match records as confirmed. Remove is idempotent. A
  refusal never echoes the body. Match's setting `STORIES_SYNC_URL` is `<API_URL>/stories/sync`.
- **Consultants:** `GET /stories/status` (anyone signed in; `enabled` false for everyone not switched on, `available`
  false before the migration so the app can say "not available yet"), `POST /stories/agree { version }` (only
  `STORIES_AGREEMENT_VERSION`), `GET /stories?major=&category=&result=`, `GET /stories/:id` (records the open),
  `POST /stories/:id/feedback { useful, note? }`. Not switched on, or not a counselor: **404 `stories_off`** (the
  library's existence isn't confirmed). Switched on but not agreed: 403 `stories_agreement_needed`. Pending counselors
  are refused by `authenticate` as everywhere. Answers are fixed field lists (`storyCard`, `storyDetail`): no counts,
  rates, averages or rankings, ever, and no export route.
- **The team:** `GET|POST /stories/team/access` (switch one consultant on or off by account email) and
  `GET /stories/team/summary` (pilot numbers: stories, switched on, agreed, opens and answers in 30 days, the latest
  notes). Only a verified login on `STORIES_TEAM_EMAILS` (unset = nobody); not `isAdmin`, not a practice role.
  The same three for **Match's team screen** (`/admin/stories/workspace` in meridies-match): `GET|POST
  /stories/team-sync/access` and `GET /stories/team-sync/summary`, with `Bearer $STORIES_SYNC_SECRET` like the sync
  route. Match checks its own team login first and sends that person's email as `actor` (required), stored as
  `changed_by`.
- **Never AI:** not on `AI_ALLOWLIST`, and `test/unit/stories.test.ts` fails if any file but `routes/stories.ts`
  names these tables (no AxIS, search, embedding or list-matching loader). Don't add them to an export of a
  consultant's data beyond their own agreement and feedback rows.
- **Deploy order:** either; not in `REQUIRED_SCHEMA`. Tests: `test/unit/stories.test.ts`,
  `test/integration/stories.test.mjs` (needs the API started with `STORIES_SYNC_SECRET` and `STORIES_TEAM_EMAILS`;
  without them only the 503 check runs).

### School-specific scholarships (`20261111000006`)

A school's own awards (a university's merit scholarships and their deadlines), kept on `public.scholarships` beside
the national/state catalog: `college_id`, `owner_counselor_id`, `firm_id`, `source` (`catalog` | `counselor`) and
`eligibility_text`. **Meridies never curates these**: a row exists only because a counselor typed it in (later also
the cited-proposals pipeline), and it reads `verified: false` until an editor (service role) sets
`source_verified_at`; the owner's own edit clears that stamp again. Routes (`routes/schoolScholarships.ts`, counselor
only, `request.db`): `POST /scholarships/internal` (name, `collegeId` required, amount, dates, an https `url`,
`eligibility`, `notes`, `basis`, `essayRequired`; 201), `PATCH /scholarships/internal/:id` (own rows only;
`sourceVerifiedAt` is refused), `DELETE /scholarships/internal/:id` (soft: `is_active = false`, so a row a student
is tracking keeps its link; one way), `GET /colleges/:id/scholarships` (`{ collegeId,
scholarships }`, each with `source`, `ownedBy: "you" | "firm" | "meridies"`, `verified`, `canEdit`). Writes are 60 an
hour per counselor and 200 active rows each (409 `scholarship_cap`; the database holds the same line, errcode 54000).
**Who sees a counselor's row** (RLS, `private.can_see_school_scholarship`): its owner; their firm while the owner is
still a member; a student whose counselor owns it or whose counselor's workspace firm is the row's firm. Never another
practice or its students. Writes: owner only, `source = 'counselor'` with a school (CHECK); column grants keep source,
owner, firm and the stamp out of client writes, and `private.scholarships_guard_client` pins the firm. Catalog rows
stay service-role only. **The scan** (`scanScholarships`, `classifyScholarships`) shows a school row only when that
school is on the student's `student_colleges` and, for a counselor's row, only when it is the student's practice's
(`scholarship_practice(p_student)`, answered only to someone who can view the student; unknown means no counselor
rows), with `matchedOn: "school"`; closed rows are `held` as usual. Scan DTOs gain `collegeId`, `source`, `verified`.
The scan reads the catalog (`owner_counselor_id is null`) and the school rows for the student's listed colleges as
two queries, so counselor rows never crowd the catalog out of the read. Deleting a counselor's account deletes their
rows, but a student's tracked match survives: `scholarship_matches.scholarship_id` is `on delete set null` (the match
keeps its own name, link, amount and deadline). `PUT /student-aid/:id/scholarships/:scholarshipId/recommend` lets a
counselor recommend their own (or their firm's) school row even when the student hasn't listed that school; it reaches
no other practice.
**Deploy order:** migration first (either order is safe: without it the routes answer 503
`school_scholarships_unavailable` and the scan shows the catalog only). Not in `REQUIRED_SCHEMA`. Tests:
`test/unit/scholarship-scan.test.ts`, `test/integration/school-scholarships.test.mjs`.

### Aid generosity is three ratings, not one

v5 settled this and it should not be relitigated: `college_aid_ratings` is keyed
`(college_id, kind)` over `need-based`, `merit-based` and
`income-band-consistency`. The third scores how *steady* the headline is across
income bands — 10 means it holds wherever the family sits, and a low score means
`college_aid_band_ratings` is the only honest answer. `GET /colleges/:id` serves
them as `aidRatings` / `aidBandRatings`, outside `aidProfile`, so a curated
Meridies judgement is never read as one more reported statistic.

## Rate limiting

Two layers, and they are not redundant:

1. `@fastify/rate-limit` — in-process, per authenticated user (falling back to
   IP). Cheap, soaks up floods, **resets on deploy and doesn't span replicas.**
   The IP is the one the outermost trusted proxy saw: `trustProxy` trusts
   exactly `TRUST_PROXY_HOPS` hops (`lib/proxyTrust.ts`; unset, 1 on Railway,
   detected by its `RAILWAY_*` variables, and in development, 0 elsewhere in
   production with an error at boot), so the X-Forwarded-For entries a client
   writes to the left of the edge's own are ignored by the limiter and the
   request log. The count is handed to Fastify as a function
   (`trustProxyOption`), because Fastify 5.12 reads a bare number as "trust
   nothing" (every caller in the edge's one bucket). Never set it back to
   `true`: that takes the leftmost, client-written entry, and a fresh header
   per request was a fresh bucket.
   Behind Cloudflare and Railway set 2 (a request carrying Cloudflare headers
   while one hop is trusted logs that once): too few hops puts every caller in
   the proxy's one bucket.
   Its hook runs before `authenticate`, so the key comes from verifying the
   bearer token on the spot (`clientKey` in `plugins/rateLimit.ts`,
   `lib/bearer.ts`), not from `request.auth`. A limited request answers 429.
2. `public.consume_rate_limit` / `public.consume_quota` — Postgres counters via
   `lib/limits.ts`. This is the layer that actually holds, and the one that
   protects AI spend. EXECUTE is granted to `service_role` only.

Without `SUPABASE_SERVICE_ROLE_KEY` the second layer degrades to an in-process
map and logs a warning at boot. Set it before going live.

New expensive route? Add a `limit(...)` preHandler. AI routes get 20/min per
user; every model call also passes the AI budget gate (see "The AI budget gate"
below), which is the cap on AI spend.

**Reads get the DB-backed limiter when they carry volume or fan out** — a list,
a roster-wide query, a 2000-row scattergram or history series. Single-row point
lookups mostly do not: the limiter is itself a database round trip, so guarding
a one-row read with one roughly doubles its cost for no protection the
in-process cap doesn't already give. `routes/colleges.ts` has a local `read()`
helper for this; everywhere else spells the array out.

**Fail closed on anything that decides who receives a message.**
`loadAlertPrefs()` throws on a query error rather than returning the default,
because the default is the permissive answer: swallowing the error would copy a
guardian the counselor had switched off. The same reasoning applies to any
future preference of this shape — an absent row is a default, an errored query
is not. `loadSettings()` and the throttle read in `alertBlockedReason()` throw on
error for the same reason: a defaulted `enabled: true` would switch alerts back
on for a counselor who turned them off.

## College catalog and search

The catalog is every operating US college that mainly awards associate's,
bachelor's or graduate degrees, from the U.S. Department of Education:

- **College Scorecard** (`lib/ingest/scorecard.ts`), upserted on the IPEDS
  `unitid`: facts on `colleges`, figures in `college_stats`, majors in
  `college_fields_of_study`. Load once with `npx tsx scripts/ingest/scorecard.ts`;
  refresh monthly with a Railway cron on `POST /internal/ingest/scorecard`
  (`CRON_SECRET`, answers 202, runs under the `scorecard-ingest` lease). Needs
  `SCORECARD_API_KEY` (free, api.data.gov).
- **IPEDS Admissions** (`lib/ingest/ipeds.ts`), yearly:
  `npx tsx scripts/ingest/ipeds-admissions.ts --year <YYYY>` fills
  `college_admission_factors` (what a school weighs; test policy).

**What the profile serves.** `GET /colleges/:id/extras` returns `official`:
`stats` (`toOfficialStats`), `admissionFactors` (IPEDS), `majors` (bachelor's
fields of study) and `associateMajors` (associate's, so a two-year school's
list isn't empty), each most awarded first; `GET /colleges/compare` carries
each school's `official` stats too (null with no Scorecard row). Everything in
it is federal and `sourced`, with its own `stale` flag, and never mixes with the
curated facts beside it. The coded fields are served raw and labelled
(`labels`): `setting` is `settingFromLocale` (the curated campus-setting words,
so a catalog school and a profiled one read alike), `testPolicy` is the IPEDS
consideration code through `testPolicyFrom` (the catalog's
required/recommended/optional/blind), and the Carnegie and predominant-degree
texts are the dictionary's value labels (`lib/scorecardCodes.ts`). Religious
affiliation is `religious: boolean`, not a denomination. Things that are easy
to mislabel, and how the DTO keeps them apart:

- **Completion.** `gradRate150` / `gradRateOnTime` are IPEDS first-time
  full-time rates from one cohort, named by `completionBasis`: `four-year`
  (within 6 / 4 years) or `less-than-four-year` (150% / 100% of normal time, 3
  years for an associate's). `labels.gradRate150` / `labels.gradRateOnTime`
  say which; never call an L4 rate "6-year". `completionByRace` is the same
  cohort by group (a null is suppressed or not reported). `gradRate` is
  Scorecard's own `consumer_rate`, the rate its site sorts by (Outcome
  Measures, an award within 8 years for all entering students, where reported;
  else the 150% rate): show it as Scorecard's graduation rate, never as a
  number of years.
- **Who a figure describes.** Earnings (`medianEarnings6yr`, `10yr`) are of
  federally aided students, working and not enrolled, counted from entry.
  Debt (`medianDebt`, `medianDebtMonthly` as a 10-year payment,
  `medianDebtNoncompleters`) is federal loans only. `avgNetPrice` is what
  students who received federal aid paid on average (in-state at a public
  school), an average and not a quote. `demographics` are shares
  of degree-seeking undergraduates; `retentionRate` is first-time full-time,
  back for a second fall. All shares are 0-1, all money whole dollars.

**More fields, safely** (`20261023080001`). The ingest asks for
`BASE_FIELDS` plus `EXTENDED_FIELD_GROUPS`; every name is on
`test/fixtures/scorecard-field-reference.json` with where it was checked (the
data dictionary or the field list of Scorecard's own site), and `npm test`
fails on a requested field with no entry. The API answers 400 to a request
naming any unknown field, so on the first 400 the fetcher asks for the base
fields alone (a 400 there is a real failure), then base plus each group, and
loads without the groups it refuses. A refused group is a **degraded** run:
it ends `partial` with the reason first in `errors`, logs at error level, and
its heartbeat is not clean, so `/internal/status` lists `scorecard-ingest` as
failing every month until it is fixed, instead of counting a load that never
fills the new columns as clean. Without the migration, the college_stats
upsert is retried without the new columns (`upsertStats`, the
`deliveryInsert.ts` pattern, five-minute memory). That is expected while the
migration is held back, so it is not degraded: the run loads every older
figure as before, ends `succeeded` with the reason in `pending` (logged as a
warning), and its heartbeat stays clean, so production's monitoring doesn't
change until the migration is applied. The migration is not in
`REQUIRED_SCHEMA`. After applying it, run the load once.

Rules: a row Meridies curated (`catalog_source = 'meridies'`) keeps its name,
slug, aliases, colours, deadlines and test policy; official data fills facts
only and never touches ratings or profile copy. Official figures carry
`source_verified_at`, and the API flags them `stale` after 13 months rather than
serving them as current. Every load is an `ingest_runs` row.

**Search is defined in Postgres and served from memory.** `public.search_colleges(q, filters,
sort, limit, offset)` ranks exact name/alias > name prefix > word prefix >
close spelling (pg_trgm) > full text > bachelor's major, filters (state,
distance, size, control, admit rate, test policy, net price at an income band,
majors, HBCU/HSI/women's/religious, setting, fit) and pages. Fit
(reach/target/likely) is `studentOdds` in SQL and is labelled a Meridies
estimate. `GET /colleges/search` keeps its array response; the total and next
cursor are the `X-Total-Count` / `X-Next-Cursor` headers. `lib/collegeCatalog.ts` is that function (and
`match_college_names`) ported over this process's copy of the catalog, so a keystroke costs no database trip: **change
the ranking or a filter in SQL and there together**, then record the answers again
(`test/fixtures/college-catalog/record.mjs`; `test/unit/college-catalog.test.ts` holds the port to them). What the port
can't answer exactly (a letter outside the database's accent table, a filter it doesn't know) goes to the SQL. Search
uses no embeddings. (`college_opportunities.embedding`, `vector(384)`, since
`20261119000001`, is filled by the in-process model in `lib/embeddings.ts`, the one
exception to the Anthropic-only rule; see "List-builder learning".)

**The in-memory copy** (`lib/collegeCatalogStore.ts`, `20261223400001`). Search, suggest, filters, Recommended, media,
the list builder's schools, Compare, a profile, its extras and its majors read one copy per process: a snapshot of
every school (about 3 MB from the database, 12 MB in memory) and, per school opened, its rows (`college_records`, 400
kept). Only tables whose SELECT policy is "any signed-in user" may be in it, because it is loaded with the service role
and shared by everyone; a table whose policy changes must leave the migration's three functions. What depends on the
caller (webinar notes, a practice's Accessibility & Support edits, the roster's lists, a student's numbers) is read each
time, as them. **Staleness:** once a minute the database's version of the catalog is asked for
(`private.college_catalog_version()`, Postgres' own change counters) and everything is read again only when it moved,
so a change made anywhere shows within about 70 seconds; a route here that writes a catalog table calls
`collegeCatalogChanged(id | null)`, which drops that school's rows at once. A copy unchecked for five minutes isn't used. Without a copy (starting up, no
migration, no service key, `COLLEGE_CATALOG_CACHE=off`, any `NODE_ENV` but production unless it is `on`) every route
reads the tables as before. Not in `REQUIRED_SCHEMA`; deploy order: either.

### Resource library and curated datasets

`library_resources` is the Meridies library (null owner, seeded in
`20261007000004`, read-only to practices) plus each practice's own rows.
Students read the rows meant for them and what is pinned to them. Sites whose
terms forbid scraping (Chegg, CollegeXpress, BigFuture, LinkedIn) are
`link_only`: linked, never read. A weekly cron on `POST /internal/resources/link-check`
asks each link whether it still answers (`lib/links.ts checkLink`, SSRF-safe,
HEAD, body never read) and flags it `ok` / `broken` (404/410 twice, or gone
from DNS) / `blocked` (the site refuses robots); nothing is deleted.

Curated facts live on the school, each with a source: `college_policies`
(superscore, self-reported scores, CSS Profile, STARS, FairTest, whether the
personal statement is read, how scores are reported),
`college_application_requirements` (per cycle) and `college_major_admit_rates`
(UC/CSU by major, SJSU's eligibility index). They are loaded from CSVs the team
compiles, never invented: `npx tsx scripts/ingest/curated-csv.ts --dataset
<policies|requirements|major-admit-rates|supplements> --file <csv> [--dry-run]`. A file with
one bad row loads nothing. `supplements` upserts `college_supplements` prompts on
(school, cycle, sort_order) and requires an https `source_url` and a `checked_on` date on every row. Checked-in files and their sources are listed in
`scripts/ingest/data/README.md`.

**Cited proposals from a school's own pages** (`lib/catalogProposals.ts`, `20261111000011`) are how the curated
facts scale past the hand-compiled schools, without the model ever writing the catalog. For ONE college,
`POST /internal/catalog/propose { collegeId | unitid, dryRun? }` (CRON_SECRET, 200 with counts) or
`npx tsx scripts/ingest/propose-catalog.ts --unitid <id> [--dry-run]` (local stack only: `assertLocalStack`) reads its
home page and up to four admissions/essay/testing pages it links to, on its own domain and subdomains only
(`onSchoolDomain`; a redirect off it ends the run), through `fetchSitePage`. One Haiku call
(`runSystemStructured`, module `catalog-proposals`, the `system:catalog-proposals` budget of 500 calls a month, no
practice switches because it acts for nobody) proposes `personal_statement_read`, `test_reporting` and this cycle's
supplement prompts (the cycle turns over August 1). `groundCandidates` keeps a candidate only when it cites a page
that was read and its quote (12+ characters) is on THAT page after folding; a prompt must be on the page and its
word limit in its quote, a label the page doesn't use becomes "Prompt N", a value its quote doesn't support and a
prompt for another stated cycle are dropped; everything dropped is counted. A flag's value must be what its quote
says (`statementFits` / `reportingFits`; a safety net under the editor's review, so strictly conservative: when in
doubt the candidate is dropped and counted). A quote with scoped wording (`SCOPED`: merit, scholarship(s),
honors/honours, program(s)/programme(s), housing, aid, home-school, early decision/action, applicants or students
from/applying, applying to/for/through, unless, except, outside the, international, non-US, transfer, "but we
do/will", however, only for/if/when, before, after a month, deadline) is dropped for every value of both flags. The
personal statement flag needs the statement named and a read-type verb (read, consider, review, evaluate, use,
factor, weigh); `false` needs every such verb negated (a negator up to three words before it in its clause, "is not
read", "isn't read", or "reviewed without the personal statement"), so "not required" or "optional" alone, or any
un-negated read clause ("but we read it if you submit one"), drops it; `true` needs no verb negated and none an
instruction to the applicant (first in its clause, or after please/to/sure/should/must/can/could: "Read our tips",
"Please use"), no negation anywhere (a bare "no" included) and no hedge (rarely, seldom, little or limited weight,
optional, only if, if you choose/submit/send, may/might be read). Test reporting: a quote about TOEFL, IELTS,
Duolingo, "english proficiency" or PTE that names neither the SAT nor the ACT is dropped; `self-report` needs a
self-report mention and no negation anywhere; `official-only` is dropped when required only later (upon enrollment,
once admitted, after admission, if admitted, before enrolling, ...), and otherwise needs either a self-report
mention refused in its own clause (a negation up to three words before it, or a negated verb right after it:
"self-reported scores are not accepted") with nothing saying official scores aren't required (not
required/mandatory/needed, need not, optional), or, with no self-report mention, official scores or reports
required (or "directly from the testing agency") and no negation anywhere; `score-send` needs sending wording, no
self-report mention and no negation anywhere; `not-applicable` needs "test-blind"/"test-free" not negated or
contrasted (not, n't, no longer, never, neither, unlike).
**Supplement slots are ours, never the model's** (0-based, like the curated loader): a prompt
already on file in any slot (matched by its folded words) is unchanged, one already pending is a duplicate, and each
new prompt takes the next free `sort_order` after every curated row and pending proposal, in the page's order; its
`fact_key` is the prompt and word limit, not the slot. Survivors are PENDING `catalog_change_proposals` rows (`proposed_by` null, so only editors read them;
`admission_cycle`, a supplement's `payload {cycle, sortOrder, title, prompt, wordLimit}`, `fact_key`); a unique index
keeps one pending or approved row per fact, and a fact already on file with a source isn't proposed. A rejected fact
may be proposed again by a later run. **Review** is `review_catalog_proposal(id, decision, note)` (SECURITY DEFINER,
callable by a catalog editor only, from `POST /colleges/proposals/:id/review` on the editor's own client): one
transaction that locks the row, refuses one already reviewed (400), re-checks the value or payload, writes the curated
row (a `college_supplements` row on its slot with `source_url` and `source_verified_at = now()`, refused (400) when the
slot holds a different prompt or the prompt is on file at another slot, so an approval never overwrites a row
students' essays point to; or only that
`college_policies` column plus `sources.<field> = {url, checkedAt, verifiedAt, verifiedBy}`; or `colleges.test_policy`)
and stamps the reviewer. Reject changes only the proposal. `GET /colleges/proposals` carries `admissionCycle` and
`payload`. **Deploy order:** either; not in `REQUIRED_SCHEMA`. Before the migration the review falls back to its
older path for the six research fields and a proposer run answers 503 having written nothing. `RESEARCH_FAKE=fixture`
swaps the pages and the answer for `lib/catalogProposalsFake.ts`. Tests: `test/unit/catalog-proposals.test.ts`,
`test/integration/catalog-proposals.test.mjs`.

**Events Hub listings** come the same way: `npx tsx --env-file=.env
scripts/ingest/events-csv.ts --file <csv> [--dry-run]` (columns in
`src/lib/ingest/events.ts`). Every row is checked with zod against what
`hub_events` accepts, a file with one bad row loads nothing, and a
`college_unitid` must already be in the catalog. Rows become Meridies-wide
listings (`created_by` and `firm_id` null), which every approved counselor
sees. The loader matches on the natural key (name, host, start_date),
trimmed and ignoring case (the `hub_events_meridies_key` unique index), among
Meridies-wide rows only: a re-run updates in place, never duplicates, never
touches a counselor's own listing, and deletes nothing. A URL is not the key,
because a recurring webinar shares one page across dates. Renaming an event in
the file inserts a new row; remove the old one by hand. Service role from env.
Optional `audience` column: `counselor | student | everyone`; blank means
everyone for an info session, tour, virtual visit or open house, counselor
for the rest. Loaded rows are `source = 'csv'`, and a curated row always wins
over a discovered one with the same key. Every row must cite its
`source_url` (the organizer's page or PDF the dates were read on) and
`checked_on` (YYYY-MM-DD, not in the future); they land in `source_url` and
`last_verified_at` (no migration: discovery added both columns), and a row
without them fails the file. The checked-in season file is
`scripts/ingest/data/events-2026-27.csv` (93 verified rows: counselor
conferences, workshops and webinars, plus NACAC and NEACAC college fairs with
audience `everyone`); how to add rows is in `scripts/ingest/data/README.md`.


**Events Hub discovery** (`lib/eventsDiscovery.ts`, `20261021000001`) finds
colleges' own upcoming events, so the hub isn't empty and students get real
sign-up links:

- **Which colleges:** the most listed across every roster
  (`lib/rosterColleges.ts`, the same rule as `/colleges/recommended` and
  `/events/recommended`), top `EVENTS_DISCOVERY_COLLEGES` (default 30).
- **How:** `runSystemResearch` (cited research with no user; the ai_runs row
  has no actor) on `DISCOVERY_MODEL` (`claude-sonnet-5-5`; other research
  stays on `RESEARCH_MODEL`), restricted to the college's own site from
  `colleges.website`, plus `ADMISSIONS_HOSTS` for a college whose admissions
  office has its own domain (MIT: mitadmissions.org) and `EVENT_PLATFORMS`.
  Undergraduate admissions only: graduate, professional and certificate
  sessions are refused in the prompt and again in code.
- **What is kept:** a candidate stays only if it validates (known kind, a
  real date from today to six months out, a recognised time zone), its
  sign-up link is on the college's site, the run actually saw that page, the
  page isn't on `research_blocked_domains`, and `checkLink` says it answers
  (`keepCandidates`). The college's visit page, checked the same way, lands
  on `colleges.visit_url`: many colleges load tour dates with script, so the
  student's "Plan a visit" still has somewhere to go.
- **Offerings** (`20261022000001`, `college_visit_offerings`): what the
  admissions office offers when its dates aren't readable (a campus tour
  "most weekdays, 10am and 2pm", an info session, a virtual visit), each with
  its sign-up page, kept by the same checks (`validOfferings`, then
  `keepCandidates`). A successful run replaces the college's offerings; a
  failed one touches nothing. Any signed-in user reads them; only
  service_role writes.
- **Where it lands:** Meridies-wide `hub_events`, `source = 'discovered'`,
  `audience = 'everyone'`, host = the college's name, matched on the CSV
  loader's key (now also a unique index on Meridies-wide rows). Never
  overwrites a CSV or hand-entered row; deletes nothing.
- **When:** weekly `POST /internal/events/discover` (CRON_SECRET, 202, lease
  `events-discovery`, `ingest_runs` + `job_heartbeats`), capped by the
  `system:events-discovery` budget in the AI budget gate (2,000 research calls
  a month, plus the company ceiling); a refusal from the gate stops the run. A
  counselor's **Refresh events** (`POST /events/discover { collegeId }`) runs
  one college on their own AI budget. No student fact ever goes into a prompt.
- **Looked up when listed:** opening the student's Events tab (`/me/events`)
  or the Events Hub's college filter (`/events/colleges`) starts a
  background lookup (`lookUpSoon`, system budget, three at a time per
  instance) for listed colleges (four a load) and similar ones (two) not looked up in the past week
  (`colleges.visit_url_checked_at` doubles as "last looked up"), and the
  response names them (`lookingUp`) so the page can say so and check back.

**Students see events** at `/me/events` (`routes/myEvents.ts`): upcoming
Meridies-wide listings whose audience is student or everyone, the colleges on
their own list first, plus each listed college's visit page and offerings;
then **similar colleges** (`lib/similarColleges.ts`): up to six not on the
list, from `college_stats` (admit rate within ten points of the listed range,
1,500+ undergraduates, a website), scored by admit rate, SAT midpoint and
public/private against the closest listed college ("Similar to Cornell"),
the listed colleges taking turns so one doesn't take all six. Each carries
its visit page, events and offerings; their events leave `more`. Saves go to
their own calendar (`/me/events/calendar`). RLS (`hub_events_select_student`) says
the same, so a counselor-only or practice listing never reaches a student.

### Campus photos

Every college surface (search and AI search cards, recommended, slug,
compare, `GET /colleges/:id` as a top-level `photo`, a student's college list
on every row path as `collegePhoto`, Events Hub college refs, alumni) carries
`photo: { url, thumbUrl, width, height, alt, credit, license, licenseUrl,
sourceUrl, title } | null` (`lib/collegePhotos.ts`). `GET
/colleges/photo-credits` lists every photo's full attribution for a credits
page. The list builder and the top-bar search carry none (the app draws none
there).

- **Source** (`lib/ingest/collegePhotos.ts`, `20261023070001`): Wikimedia
  Commons, found through Wikidata: the item whose IPEDS id (P1771) is the
  college's unitid, and its main image (P18). A unitid on two items, or an
  item claiming two unitids, is skipped (it could be another campus). The
  team's `scripts/ingest/data/college-photo-picks.csv` wins over Wikidata,
  seeded with the 43 photos hand-reviewed for the demo; `none` there
  suppresses a college and removes its photo. **No search fallback**: a
  college with no usable free image has no row, and the app shows its plain
  ground.
- **Nothing goes live the moment a wiki says so** (`reviewDecision`,
  `20261024000071`). Wikidata and Commons are crowd-edited: anyone can point
  a college's P18 at another free image, or upload a new version over its
  file, minutes before a run, and the photo is shown to students and
  families. So a new or changed photo (its Commons sha1 differs from the
  stored one) is published only when it has been quiet for `STABLE_DAYS` (7):
  the Wikidata item (`schema:dateModified`, in the same SPARQL query), the
  Commons file version (imageinfo `timestamp`) and its description page
  (latest revision, and the page's `touched` time from `prop=info`, which
  also moves when a template the page uses is edited, such as a
  `{{Creator:}}` or a photographer's own credit template) all last changed
  at least that long before the run, and the file not reached through a
  redirect (whose age no API gives); or a run at least that long ago held
  this exact candidate (source, title, sha1, credit and license) and
  **nothing it depends on changed after that sighting** (`quietSince`: the
  file version, the page revision and `touched`, and for Wikidata the item,
  all at or before it; otherwise the wait starts again, so reverting an edit
  and re-applying it just before the next run doesn't ride on the old
  sighting). A busy Wikidata item (edited every week) therefore waits for a
  quiet week or a pick. A redirect is never confirmed by a sighting. A
  **replacement** of a photo already shown (another file, or a new version
  under the same title, whichever source showed it) always needs that
  sighting, so with the monthly cron it goes live a run later; until then
  the old photo keeps serving. Unknown or future times are never stable.
- **A team pick wins, within limits.** An unpinned pick is published at once
  (the team looked at it), except a new version of the file already shown
  (same title, whatever showed it: picking the title Wikidata shows doesn't
  wave through a version uploaded yesterday) and a title that now redirects
  (`pick-redirected`: whoever edits the redirect page chooses the file; the
  team updates the title). The picks CSV takes an optional fourth column,
  `commons_sha1` (header `unitid,commons_title,note,commons_sha1`): a pinned
  pick is published at once while the file is that version, whatever else
  changed, and held as `pick-changed` while it isn't (only the team moves a
  pin, never a sighting). Pinning is how the team publishes a held new
  version now.
- **The bytes are the version judged** (`sameVersion`). Thumbnail URLs on
  upload.wikimedia.org name the file, not the version, so a swap between the
  metadata read and the downloads would store the swapped bytes under the
  reviewed sha1, and reverting the swap (same sha1) would keep them there
  for good. Downloads go `DOWNLOAD_CHUNK` (20) at a time: the 500 px lookup
  (now `iiprop=timestamp|url|sha1`) must still show the judged sha1 and
  upload time, both copies are fetched, then Commons is asked again and the
  copies are uploaded only if title, sha1 and upload time are unchanged (a
  revert is a new upload with a new time). Otherwise nothing downloaded is
  kept: `changed-during-run`, the stored photo and its queue row stay. A
  failed re-check keeps nothing either. The bytes themselves aren't hashed
  (the sha1 is of the original, often over the 3 MB cap, and the copies are
  thumbnails), so this leans on Wikimedia purging a file's thumbnails on
  every upload: a stale cached thumbnail of a swapped version served after
  the purge failed is the residual case.
- **Credits and licenses wait too** (`textDecision`). The credit is shown
  on every surface and on `/colleges/photo-credits`. For an unchanged file,
  new text (compared by hash with what the row shows) replaces it only after
  a sighting at least a week old with nothing changed since; before the
  migration, only once the page's revision and `touched` times are a week
  old. Until then the row keeps its text (its other facts, the title after a
  move, still refresh): `held-text`, `text-held`, with `text-changed` and,
  when recent, `page-recent`. The sighting covers MediaWiki's job-queue lag
  in moving `touched` after a template edit.
- **The review queue.** Held candidates are `college_photo_candidates` rows
  (service_role only; why, first and last seen; one row per college, for a
  held photo or held text), the team's review queue: read it in the SQL
  editor or in the `--dry-run` CSV (action `held-new` / `held-replace` /
  `held-text`, the reasons, the title shown today). To publish a held photo
  now, pick it (pinned to its sha1 if it is a new version of the file
  shown); to keep it off, pick `none` or a better file. Each run's counts
  (`added`, `replaced`, `held-new`, `held-replace`, `hold:<reason>`,
  `confirmed`, `text-held`, `changed-during-run`, ...) are on its
  `ingest_runs.counts`. Holding is not an error: the run and its heartbeat
  stay clean. Deletions are not held by this gate (a removal is the safe
  direction; the mass-deletion guard below still applies). Without the
  migration nothing is remembered: a new photo still passes on its
  timestamps, a replacement is held with `no-review-table` (every new
  version of a shown file waits until the migration or a pinned pick),
  changed text waits for a quiet page, and the run's row is finished without
  counts. Known limits: an edit that survives a week of Wikidata and Commons
  patrol, with nothing else changing, is published; an unpinned pick shows
  whatever version its file has when the team's pick first runs; a template
  edit whose `touched` update lags past the run is caught only with the
  queue; and Wikidata's item time is the item's, so an unrelated bot edit
  also restarts the wait.
- **What a file must be**: a JPEG on Commons (normalised titles and moved
  files followed), at least 1000 px wide and 1.2:1 landscape unless picked,
  CC0, public domain, CC BY or CC BY-SA (never NC or ND; the CHECK refuses
  them too), not NonFree, no restriction template, and for CC BY and BY-SA a
  credit. A credit over 500 characters is refused, never clipped.
- **Copied, not hotlinked**: two standard widths (500 for cards, 1280 for the
  profile) into the public `college-photos` bucket under
  `<unitid>/<sha1>-<width>.jpg`, so viewers never call Wikimedia and a file
  changed on Commons gets new objects. The bucket is the only public one, it
  has no `storage.objects` policy (only the loader writes), and the row keeps
  paths, not URLs.
- **The run**: monthly `POST /internal/ingest/college-photos` (CRON_SECRET,
  202, 409 while running, 503 naming the migration before it is applied;
  lease `college-photos`, 3 hours; `ingest_runs` + `job_heartbeats`), or
  `npx tsx --env-file=.env scripts/ingest/college-photos.ts [--limit N]
  [--only <unitids>] [--dry-run]`, or the **College photos** workflow
  (`.github/workflows/college-photos.yml`: monthly and by hand, behind the
  `production-db` approval; it reads the project's keys from the Management API
  with `SUPABASE_ACCESS_TOKEN` at run time). It re-checks every stored file and
  downloads only changed ones (same sha1: nothing downloaded, the text
  refreshed under the rule above); a deleted or relicensed file loses its row and objects. A
  Wikidata or picks failure ends the run before anything changes, and
  deletions the picks didn't ask for are **held** when they would remove more
  than a tenth of the stored photos (and more than five), so a truncated
  answer can't wipe the catalog's photos. `--dry-run` writes nothing (no
  ingest_runs row, no heartbeat, no review queue) and prints a CSV to review
  (`action,unitid,name,title,license,credit,source,current_title,reasons`);
  every cell a spreadsheet would read as a formula (one starting with `=`,
  `+`, `-`, `@`, a tab or a carriage return) is prefixed with an apostrophe
  (`csvCell`), because the credit and title are Commons text anyone can
  write. `--now <ISO time>` pins the clock, for `--fixture-dir` runs only. Wikimedia
  etiquette: a User-Agent with the team inbox, serial API calls half a second
  apart, `maxlag=5`, Retry-After honoured, two downloads at a time; the three
  hosts are pinned and redirects refused.
- **Deploy order**: either. Every read degrades to `photo: null` while the
  table is missing (remembered five minutes, like `lib/deliveryInsert.ts`);
  not in `REQUIRED_SCHEMA`. After applying it, run the script once by hand,
  or `/internal/status` reads the job overdue. `20261024000071` (the review
  queue and `ingest_runs.counts`) goes in after it, either order with the
  code; not in `REQUIRED_SCHEMA` either.
- **Look up info & photo** (`POST /colleges/:id/lookup`, `lib/collegeLookupRun.ts`, `lib/collegeSiteInfo.ts`,
  `lib/collegeLookup.ts`, `lib/imageConvert.ts`; `20261031000002`, `…000003`, `20261104000002`): a counselor's button on
  a College Search card and on the college's page. Body `{ "refresh": true }` is optional; an empty body is a plain
  lookup. Answers `{ collegeId, site, info, cached, photo, photoNote, infoNote }`. 30 an hour per counselor; 400 with
  no website on file; 503 only without the service-role key or when `college_photos` is missing.
  **The facts** (`info`, a `CollegeSiteInfo`; also `siteInfo` on `GET /colleges/:id/extras`): the home page is read once
  (`fetchSitePage` in `lib/links.ts`: text, links and head from one pinned fetch), then up to three pages of the
  college's own site are picked from its links (`pickSubpages`: an apply/deadlines page, an admissions page, an
  academics page; same host or a subdomain, no files, no long query strings, no news/giving/visit pages), read in
  parallel, and one `runStructured` call (module `link-digest`, Haiku; the practice's AI-summaries switch and the 300/day
  quota apply) pulls out `about`, `deadlines` by plan (ED, ED2, EA, REA, RD, Rolling, Transfer, Other), `testPolicy`,
  `essaysRecs` and `programs`. Page text is untrusted: angle brackets are defanged so a page can't close its `<page>`
  block, and the prompt says so. **The model's word is never taken**: `groundFacts` keeps a fact only when its
  `evidence` quote (12+ characters) is in the page text after folding case, quotes, dashes and white space, a deadline's
  date is inside its own quote (and has a digit unless Rolling), and a program name is itself in the text; everything
  else is dropped, not repaired. With no model (AI off, quota spent, an error) the school's own description is kept
  and nothing else, and the row says so (`model` null; `infoNote` gives the reason). Saved in `college_site_info`
  (scraped, apart from the curated `colleges.deadlines` / `college_policies`, which a lookup never touches): fresh for 30
  days (a day for a no-model row), so a repeat lookup for a school with a photo costs nothing; a no-model result never
  replaces a row a model read. The facts and the picture hunt run at the same time under one 45 s deadline; each step's
  failure costs only itself. `lib/collegeLookupRun.ts` holds that order and is unit tested with stand-ins.
  **The picture**, for a school with **no photo at all**: first a Commons file found by the school's name
  (`titleNamesCollege`: every word of the name must be a **whole word** of the file's title, bar
  *the/of/at/in/and/for* and *university/college/institute/school*; *State* and *A&M* count as part of the name; the
  title may leave out "university"/"college" but may not name a different kind (Boston College is not Boston
  University) or say *State* when the name doesn't (Ohio University is not Ohio State); then `choosePhoto`'s rules;
  `source = 'commons-search'`), else the site's share images: every image the head declares (`og:image:secure_url`,
  `og:image`, `og:image:url`, `twitter:image`, `<link rel="image_src">`), the first three on the college's own host or a
  subdomain, as a JPEG, PNG or WebP of at most 3 MB (by Content-Type and by magic bytes; `fetchImageAny`), at least
  800 px wide and landscape as shown (EXIF orientation applied). Each is converted with `sharp` to a real 1280 px and a
  real 500 px JPEG (transparency flattened, never enlarged, 40 MP input limit, `failOn: "error"`); sharp is loaded
  lazily and, if it can't load, a JPEG is stored as before (one copy under both names) and a PNG/WebP is refused, so a
  bad native install can't take the lookup down. `source = 'site'`, `license = 'University website'`, credit = the
  school, `source_url` = the page, no Commons title. File names stay `-1280.jpg` / `-500.jpg` and the bucket stays
  JPEG-only, so there is no storage migration. It never replaces a photo and is not behind the 7-day review gate. The
  monthly loader leaves these two sources alone when Wikidata has nothing **or its file is rejected** (`isLookupSource`)
  and replaces them when Wikidata or a pick offers a usable photo; only a `none` pick removes one. `…000003` makes the
  database enforce the title rule: a `site` row has no Commons title, every other source has a `File:` title.
  **Deploy order:** `20261104000002` either order with the code (without it the lookup still reads the site and finds a
  photo but saves nothing, and `siteInfo` reads null); not in `REQUIRED_SCHEMA`. Known limits: some university sites
  block bots by User-Agent (the lookup reads `Meridies-LinkReader/1.0`, identifies itself, honours no robots.txt, and
  fetches at most four pages a click); a scraped fact is only as right as the school's page, which is why the app says
  "scraped, check the school's site". Tests: `test/unit/college-site-info.test.ts`, `college-lookup-run.test.ts`,
  `image-convert.test.ts`, `college-lookup.test.ts` (the lookalike table, candidates, any-format fetch),
  `college-photos-run.test.ts` (the loader keeps looked-up rows), `test/integration/college-lookup.test.mjs` (the table's
  RLS and CHECKs, and the route's cache), `college-photos.test.mjs` (the CHECK).
- **Logos, and lookups nobody has to click** (`lib/collegeLogos.ts`, `lib/collegeMediaLookup.ts`,
  `20261105000001`). A school's logo is the icon its own site declares (`<link rel="apple-touch-icon" | "icon">`,
  read by `parsePageMeta`), fetched through `fetchIconImage` (lib/links.ts: PNG/JPEG/WebP by magic bytes, 512 KB,
  own host or subdomain, never SVG or ICO, at least 48 px), copied into the public `college-logos` bucket at
  `<unitid>/logo-<sha1>.<ext>` and recorded in `college_logos` (a row with no path = looked, none found;
  `checked_at` keeps the automatic lookup off for a week). Served as `logoUrl` on search cards, `/colleges/suggest`,
  event college refs, and `collegeLogoUrl` on board rows and recommendations (which also carry `collegePhoto`
  now). We copy rather than hotlink or use a favicon service so viewers' browsers never tell a third party which
  schools they look at. `POST /:id/lookup` also stores the logo (`lookUpLogoOnly`) and answers `logoUrl`. `GET
  /colleges/media?ids=` (any signed-in user, 30 a minute) answers each school's photo and logo and queues up to six
  missing ones for a background lookup (`lookUpMediaSoon`: two at a time per instance, 100 waiting at most, no
  model, so no AI budget), naming them in `lookingUp`. **Backfill:** `npx tsx --env-file=.env
  scripts/ingest/college-media.ts [--dry-run] [--limit N] [--only ids] [--retry]` looks up every school missing
  either, most-listed first, a second apart. **Deploy order:** either; a missing table reads as no logos (five
  minutes), not in `REQUIRED_SCHEMA`. Tests: `test/unit/college-logos.test.ts`.
- **`GET /colleges/suggest?q=`**: the "Add a school" typeahead, answered from memory (8 rows: name, place, admit rate,
  photo, logo). Without the copy: one `search_colleges` call and three small reads.
- **Tests**: `college-photos*.test.ts` (rules, client, run, serving, the
  review gate, the version check, text holds, pins, the store without the
  migration, and `csvCell`), `test/integration/college-photos.test.mjs`
  (RLS, the bucket, a fixture load through the real store, every surface),
  `college-photos-review.test.mjs` (a vandal's P18 and a new version over a
  file held while the old photo keeps serving, published a week on, a pick
  at once, the dry-run CSV) and `college-photos-attacks.test.mjs` (a swap
  during the downloads with and without a revert, a pick of the title shown,
  a pick that now redirects, a revert re-applied around its sighting, a
  credit changed through a template; fixtures in `attacks/`, whose
  `commons-imageinfo-500-recheck.json` is what a fixture run serves on the
  re-check). No suite renames shared tables: the no-migration path is unit
  tested on an injected store. Nothing reaches Wikimedia: the
  fixtures in `test/fixtures/college-photos/` are hand-written in the
  documented shapes (see its README), and the cron route is only tested for
  401 and 409.

### College features ingest (`20261124000007`, `20261215000001`; `lib/ingest/collegeFeatures.ts`, `siteCrawl.ts`, `pageDiscovery.ts`, `collegeFeaturesRun.ts`)

Reads colleges' own websites once and fills `college_core_features` and `college_opportunities`. A script, not a
route or a cron: `npm run ingest:features -- --limit 20` (the most-listed colleges across every roster,
`topRosterColleges` in `lib/rosterColleges.ts`; when lists name fewer than N, `wellKnownColleges` there fills the rest from
`college_stats`: bachelor's, public or nonprofit, 800+ undergraduates, a published admit rate, highest graduation rate
first; the run prints how many came from each) or `-- --college <id,...>`; `--dry-run` crawls and extracts and writes
nothing to the catalog; `--force` re-reads pages whose text hasn't changed; `--concurrency N` (default 3, at most 8);
`--rediscover` researches every college's pages again; `--no-research` makes no research call. Needs the service role
key, `ANTHROPIC_API_KEY`, and `20261119000001`, `20261124000007` and `20261215000001` (it refuses to start without
them, naming all three). A real run holds the `college-features` job lease (6 hours), so two can't overlap.

- **Which pages: research once, then the saved list** (`pageDiscovery.ts`, `college_page_discovery`).
  - **Research runs only when needed** (`needsDiscovery`): a college with no row, a row over 365 days old, or
    `stale_at` set. The call is `runSystemResearch` on `DISCOVERY_MODEL` (Sonnet 5.5): web search and fetch on the
    college's own domain only, at most 5 searches, charged to the **college-features** system budget (the new
    `budget` option). It returns page addresses only.
  - **What is kept** (`keepDiscovered`): at most 12 pages, each on the domain, seen in that run (a search result or a
    fetch, compared without fragment, scheme or trailing slash), a page rather than a file or the home page
    (`seedPageOk`), and the first of its page.
  - **What is saved.** The kept pages, even none, so a college research can't help isn't asked again for a year. A
    dry run researches but saves nothing.
  - **Reading them.** The crawler reads the saved pages first (`crawlCollege`'s `seeds`), through the same robots.txt
    rules, domain guard and throttle; sitemap and home-page picks fill the rest of the 10.
  - **Gone pages.** When half or more of the saved pages (two at least) come back 404/410, `stale_at` is set, so the
    next run researches again. Pages research found in the same run never set it.
  - **Failures.** A failed research call is the college's note, and the crawl uses whatever is saved. A budget
    refusal (429, `ai_budget_unavailable`) stops the run.
  - **Not affected.** Hash skipping is unchanged: a saved page whose text hasn't changed costs no model call.
  - **Cost.** One Sonnet research call per college, once (about 4 API calls of the budget at most). The call's
    tokens, web searches and fetches are summed over its turns (`ResearchResult.usage`) and printed per college and
    in the run summary ("Research cost: ..."), priced from `private.ai_prices` (`ai_budget_prices()`, `addCosts`;
    "unpriced" when the prices can't be read). An estimate from the budget's price table, not the invoice.
- **Crawling** (`siteCrawl.ts`; every fetch is `lib/links.ts`). robots.txt per host (RFC 9309): the group naming
  `Meridies-LinkReader`/`meridies`, else `*`; longest rule wins, Allow on a tie, `*` and `$` matched with `indexOf`
  (no backtracking). Missing (404/410, or any other 4xx but 401/403/429: Amherst answers 405) allows all; refused (401/403/429), 5xx or
  unreachable allows nothing and the college reads
  `blocked`. Crawl-delay is honoured up to 60 s (`MAX_CRAWL_DELAY_SECONDS`; more on the home host: `blocked`; more on
  another host: that host's pages are skipped as `crawl-delay`). It was 30 s, which skipped every research page on
  Drupal hosts shipping "Crawl-delay: 60" (Duke's trinity.duke.edu and undergraduateresearch.duke.edu: 3 of 10 saved
  pages read); such a host now costs a minute a page. One request a second per host (`HostThrottle`,
  `www.` and the bare name one host), redirect hops included, through `beforeRequest`, which also refuses a hop off
  the school's domain (`onSchoolDomain`) before it is sent. Pages come from robots.txt's Sitemap lines, else
  `/sitemap.xml` (one level of sitemap index, at most three children, never news/events/people), then the home
  page's links when the sitemap gave too few. They are picked by whole words in the path and link text over six
  topics (academics/majors/programs, research, honors, co-op/internships, study abroad, centers/institutes), one of
  each first; news, events, people, admissions, giving, graduate/professional schools, files, dated and long-slug
  paths are skipped. Up to 10 pages read (16 tried). Text is the page's `<main>` without nav/footer/aside
  (`extractMainText`), cleaned (`cleanPageText`) and hashed (sha256 of the cleaned text, never the HTML).
- **Skipping.** `college_source_pages` (service role only) keeps each page's URL, hash, length and fetch time. A page
  whose hash matches is not sent to the model; a college with no changed page costs no call (`unchanged`). Pages
  under 200 characters are never sent. The hashes are written last, so a run that fails part way re-reads them.
- **Extraction.** One Haiku call per college with changed pages (`FAST_MODEL`, module `college-features`, the
  `college-features` system budget of 1,500 calls a month plus the company line; an `ai_runs` row per call, no
  actor). Pages go in as `<page url>` blocks, each cut to 6,000 characters and defanged, with the untrusted-content
  rule. The request is data (`buildExtractionRequest`) and the answer is grounded apart (`groundExtraction`), so the
  live call can become a Message Batches entry (`toBatchRequest`, `custom_id` = college id) without touching either.
  The call runs at temperature 0 (`EXTRACTION_TEMPERATURE`; the first run varied a lot between runs without it). Haiku
  4.5 takes it on the API version SDK 0.x sends; **remove it before moving to `@anthropic-ai/sdk` 1.0.0** (API version
  2026-10-21 refuses `temperature` on every model) or to a Claude 4.7+ / Haiku 5.5 model. `runStructured` /
  `runSystemStructured` send `temperature` only when a caller sets it and only on the forced-tool path
  (`structuredRequest`: a thinking model such as Sonnet 5.5 refuses it, so it never gets one); this job is the only caller.
- **Grounding** (dropped and counted; up to two samples per reason, name and quote start, in the report): a feature key not in `CORE_FEATURES`, a category not in
  `OPPORTUNITY_CATEGORIES`, a value outside 0-1, a `source_url` that isn't a page read this call (`unknownPage`;
  unless exactly one page read this call holds the quote verbatim: then the item is moved to that page and counted as
  `pagesReattached`, BC's Undergraduate Research Fellowship), a quote that isn't
  on THAT page (`quoteIsOn` from `lib/collegeSiteInfo.ts`: 12+ characters after folding case, quotes, dashes and
  spaces; a near-verbatim one, 6-60 words with 90% of them in order in one passage of at most 3 more words, is
  replaced by **the page's own words** for that passage, `nearQuote`, counted as `quotesRepaired`; a quote stitched
  from pieces of the page, split at sentence ends and ellipses, is kept as its pieces in the page's words joined by
  " … " when every piece is on the page, `joinedQuote` (BC's "50% of BC undergraduates go abroad. AY 2025-26. With
  over 200 program options..." joins a number tile to a sentence far below it; a piece under six words must be on
  the page verbatim and is left out; one piece that isn't on the page rejects the quote; **core features only**: for a
  program it could pair one program's name with another's facts, so an opportunity's joined quote is `noQuote`); every check
  after it reads the page's words), a quote that is only a heading (`quoteIsHeading`, `headingOnly`: under three words, or up to eight
  capitalised words with no figure, like CMU's study_abroad 0.5 on "Study Abroad"), a feature quote without that
  feature's topic words (`quoteIsOnTopic`, `offTopic`: a double-major sentence isn't about required courses; both
  checked before duplicates, so an on-topic second answer for a key still counts), an opportunity name not on its
  page (`nameIsOnPage`, `nameNotOnPage`; a name written with its abbreviation, "Summer Undergraduate Research
  Apprenticeship (SURA)", "SURA: ...", "SURA (...)" or "... - SURA" (`splitAbbreviation`; a hyphen inside the abbreviation is allowed,
  Duke's "TRI-PATH"), is on the page when its full
  form is and the abbreviation, a whole word, sits within 60 characters of it, in either order or format: CMU's page
  says "SURA: Summer Undergraduate Research Apprenticeship -"), an opportunity that isn't for undergraduates (`notUndergraduate`: the model's required `audience` other than
  `undergraduates`, or a name that says so for certain, `nameIsNotUndergraduate`: graduate and professional schools
  and degrees, "BC Law"-style college-plus-school names, a single course ("Introduction to Wines", a course code),
  faculty seminars and development, K-12, pre-college and teachers; a name holding "undergraduate" or "bachelor", or
  starting pre-law / pre-med, is never caught; a public venue such as "Lawrence Hall of Science" has nothing in its
  name to check and rests on `audience` and the prompt; a missing or unknown `audience` is `invalid`), a category
  label (`nameIsCategoryLabel`, `categoryLabel`: generic words only with every unit noun plural, "Institutes,
  Initiatives and Centers"; "Center for Undergraduate Research" stays), a national award the college only advises on
  (`nameIsExternalAward`, `externalAward`: Fulbright, Rhodes, Truman, James Madison and the like, and outside
  organizations' own fellowships seen on college pages (Mizna, an arts nonprofit), unless the word is the college's
  own name; the prompt also says to leave out any outside organization's fellowship or program the page only lists or
  links to), campus life that isn't an opportunity (`nameIsCampusLife`, `campusLife`: living-learning communities,
  residence halls, residential life, housing, dining, orientation, a center or office "for new students", student
  clubs; never a name with research, honors, fellowship, scholars, internship or co-op in it; "Learning Communities"
  without "living" and residential colleges are left to the prompt; the prompt lists campus life too; these three
  also go on the list that switches a stored row off at once), an
  opportunity quote that is only its name, or its name plus its acronym (`quoteIsOnlyName`, `nameOnlyQuote`: a
  directory listing such as a research-units page says nothing about what it offers, so a description written from
  it is a guess), an opportunity quote that doesn't name it (`quoteNamesOpportunity`, `quoteNotAbout`: no word of its
  own name outside generic ones (program, center, research...) and the college's own name, nor its acronym; a name
  of generic words only must be in the quote whole; "Located here: Anthropology, Archaeology" doesn't name the
  Archaeological Research Facility), a description holding a figure its page doesn't (`figures`), and duplicates
  (first per key; opportunities by normalized name, at most 40). The script prints each college's non-zero drop
  counts. Descriptions are cut to two sentences
  and 400 characters. A feature the pages don't speak to is not written: unknown stays unknown (null is never
  written by this job). The quote proves the words are on the page, not that the value is right: a value is the
  model's reading.
- **Storing.** Features upsert on (college, key). A stored feature **whose source page the model read this run** and
  that the run didn't confirm (left out, or dropped by a check) is deleted at once (`planFeatures`, `featuresCleared`
  in the report): one value matching reads as fact, so it doesn't wait for a second miss the way an opportunity does;
  confirmed from another page it is upserted instead. Opportunities match the college's rows by `opportunityKey`
  (case, accents, punctuation, "&"/"and", a leading "the" folded): seen -> fields and `last_seen_at` updated, `active`
  true, `missed_runs` 0; new -> inserted; an active row not found **whose source page the model read this run** ->
  `missed_runs` + 1, and the second miss in a row (`MISSES_TO_DEACTIVATE`) sets `active = false`; so does an active
  row **whose source page left the college's page set** (`pageSetOf`: the pages this crawl read plus every saved
  research page it was given, read or not; `pageGone` in the report), since no later run would read it; skipped when
  the crawl read fewer than 5 pages (`MIN_PAGES_FOR_GONE`), so a site's bad day ages nothing out. An active row whose
  name fails a rule -> `active = false` at once, whatever page it was on: the names this run's grounding judged
  (`notForUndergraduates`) and, **every run**, the college's stored active rows checked against the same name rules
  (`storedVerdicts` / `nameVerdict`: not for undergraduates by name, category label, outside award, campus life;
  `switchedOffByName` in the report), so a row stored before a rule existed goes on the next run without the model
  naming it again. Both checks also run for a college whose pages are unchanged (no model call), so a rule change or
  a new page list cleans up without `--force`. A row on a page in the set but not sent to the model (unchanged) isn't
  touched. No opportunity row is deleted.
  New or changed rows are embedded
  ("name: description", `lib/embeddings.ts`, 16 a batch); `content_hash` is the sha256 of that text and is set only
  with a vector, so an embedding failure stores the row without one and the next run that sees it embeds it.
- **Yield report.** Printed at the end and written as one `ai_runs` row (module `college-features`, `input.kind`
  `run-summary`, the per-college lines and totals in `output`, total tokens): per college pages fetched and read,
  text characters, features found and cleared, opportunities found, new/seen/missed, tokens, the research call's
  tokens, searches and fetches with an estimated cost, rows switched off by name or missed for a gone page, and why
  saved research pages weren't read (`seedsSkipped`: robots, crawl-delay, off-domain, error, duplicate; the script
  prints "not read: ..."). Low yield is flagged
  (`lowYieldReason`): pages averaging under 500 characters, a home page with almost no links, or nothing extracted;
  usually a JavaScript-rendered site, which this job doesn't render (no browser). The run stops on an AI budget
  refusal (429) or three failed colleges in a row; the rest read `stopped`, exit code 2.
- **Known limits.** The topics don't target student-life pages, so `greek_life`, `athletics_culture` and
  `residential` will mostly stay unknown. A partial re-read sends only the changed pages, so a feature is re-judged
  from them alone (the newest quote wins). An opportunity whose page drops out of the page set takes two runs to go.
  A model that omits a real program on two re-reads of its page in a row deactivates it until it is seen again, and
  one that omits a real feature on one re-read clears it until a re-read finds it. A name rule switches off stored
  rows on the next run, forced or not; a program a new prompt line makes the model leave out still needs its page
  re-read twice (`--force`). **`nameOnlyQuote` stays strict on purpose**: a quote that is only a name (a directory
  listing) drops the program even when it is real (Cornell lost 19 that way on 12/15); loosening it would let the
  model describe programs from their names alone. Vague names ("Summer Fellowships") are kept: no rule tells a
  college's own summer fellowships from a heading safely.
- **Deploy order:** either; the job is the only reader. Not in `REQUIRED_SCHEMA`. Tests (fixtures, no network):
  `test/unit/college-features.test.ts` (grounding, who an opportunity is for, the upsert diff and feature clearing
  over runs, skipping, dry run, stopping, robots,
  sitemaps, picking, main text, the throttle and the crawl on a fake site, seeds, near-verbatim quotes, category
  labels and outside awards, abbreviations, wrong page ids, campus life, stored rows switched off by name, gone pages,
  unchanged colleges cleaning up, the 60 s crawl delay, research cost), `test/unit/page-discovery.test.ts` (when
  research runs, what is kept, saving, stale pages, failures and the budget stop). `20261215000001`
  (`college_page_discovery`, service role only, RLS and the approval gate) is either deploy order too: the previous
  build never touches it. The 12/15 cleanup needs no migration.
- **Admissions facts and official deadlines** (`lib/ingest/siteFactsStep.ts`; no migration). After the features pass
  (skipped with `--no-facts`, or when that pass stopped on the budget), every college the run picked gets the same
  read as "Look up info & photo" (`buildSiteInfo`: home page, up to three apply/admissions/academics pages, one Haiku
  call on the **college-features** budget, every fact quote-checked by `groundFacts`), saved in `college_site_info`
  with that route's rules (fresh 30 days unless `--force`, a no-model read never replaces a model read). A fresh row
  whose deadlines never reached the official table is read again. **Then the strictest deadlines are filed in
  `college_round_deadlines`** (`officialRows`), the table a student's college list fills "Due" from: ED, ED2, EA, REA
  or RD only; a plain calendar date (`parseDeadlineDate`: "November 1", "Nov. 1st, 2026", "11/1/2026"; no ranges or
  "early November") placed in the current cycle (July-December its first year, January-June its second; a written
  year must be one of the two); a quote naming no other kind of date (financial aid, scholarships, notification,
  release, deposits, reply, housing, interviews, portfolios, auditions, transfer, international, graduate, visits,
  enrollment, orientation) and no year before the cycle; the quote found on one of the pages read (that page is
  `source_url`, the quote `evidence`); and one date per round (two different dates for a round file none). Upserted on
  the primary key, so the latest run wins. Everything else stays only in `college_site_info`. A missing table is a note,
  never a failure; a budget refusal stops the step. A dry run reads and counts, writes nothing. The script prints a
  line per college and a total (deadlines, test policies, essay requirements, official dates, tokens, estimated cost);
  the run's `ai_runs` summary carries `output.siteFacts`. Tests: `test/unit/site-facts-step.test.ts`.

### Catalog data: yearly refresh

| When | Source | Who | How |
|---|---|---|---|
| Monthly (cron) | College Scorecard | automatic | `POST /internal/ingest/scorecard` |
| Weekly (cron) | Library links | automatic | `POST /internal/resources/link-check` |
| Weekly (cron) | Colleges' upcoming events and visit pages | automatic | `POST /internal/events/discover` |
| Monthly (cron) | Campus photos (Wikimedia Commons via Wikidata) | automatic; the team edits the picks CSV | `POST /internal/ingest/college-photos` |
| By hand, when roster lists grow (a re-run skips unchanged sites) | Colleges' own pages: core features and opportunities | engineer | `npm run ingest:features -- --limit N` |
| By hand (cron written, commented out) | Crawl v2: scraped values, programs, major names | engineer | Actions "Crawl v2 refresh" or `npm run ingest:crawl-v2` |
| When NCES publishes (usually late summer) | IPEDS Admissions (`ADM<year>.zip`) | engineer | `scripts/ingest/ipeds-admissions.ts --year <year>` |
| August | Common App requirements grid (new cycle) | counselor team compiles, engineer loads | `curated-csv.ts --dataset requirements` |
| August–October | UC application, Cal State Apply (dates, requirements) | counselor team | `requirements`, and update the library rows' `opens_on`/`closes_on`/`cycle` in a migration |
| September | CSS Profile participating list (College Board) | counselor team | `policies` (`css_profile_required`) |
| Summer (UC Information Center, CSU impaction matrix, SJSU eligibility index) | admit rates by major, impacted and open majors | counselor team | `major-admit-rates` |
| Rolling | FairTest list, school superscore/self-report pages | counselor team | `policies` |

Dated library rows (Common App, UC, Cal State Apply, FAFSA, CSS Profile, Cal
Grant, Dream Act) carry the current cycle; roll them forward each August.

## Time saved (monthly ROI report)

Spec `docs/superpowers/specs/2026-10-26-roi-kpi-report-design.md`, plan
`docs/superpowers/plans/2026-10-26-roi-kpi-report.md`. Migrations
`20261027000001`-`05`, `src/lib/kpi/`, `routes/kpi.ts`, `routes/kpiUnsubscribe.ts`.

- **The database counts.** Triggers on `family_reports` (sent), `meetings.notes_sent_at` ("Notes sent", a
  mark only), `college_list_variants` (AI lists), `recommendations` (once `accepted_as` links what was
  created, and only with an `accepted_by`; otherwise it shows under Activity only) and `essay_marks` (a review round decided) call `private.kpi_record`, which snapshots the
  consultant's figures onto one `kpi_completions` row per finished item (re-runs add their time, never a
  second row). Undoing the source before the month is finalized (`kpi_months`) removes it; after, nothing
  changes. Each trigger traps its own errors: the ledger never blocks a save.
- **Time is the server's.** `POST /kpi/heartbeat` carries no duration; `kpi_heartbeat` (service role only,
  after `assertOwnsSubject`) keeps one last-heartbeat time per task, ignores beats under 30 s apart and adds a
  gap only under 10 minutes. Off unless `KPI_TRACKING_ENABLED=true`. Only the per-task total is kept: the
  monthly job's daily purge clears heartbeat times after 24 hours and deletes tasks idle 14 days.
- **Fallback.** No measured time: the consultant's median once they have 5 measured completions of the type
  (and a measured value is capped at 3x it), else their signup figure. A task whose heartbeats were lost while
  the consultant worked (the app sends `interrupted: true`, sticky on the session) uses that fallback but never
  less than what was measured (`measure_method = 'fallback'`): lost tracking can only shrink savings. Undoing a
  completion before finalization gives its measured time back to the task (`subject_id`), so re-marking keeps it.
- **Who sees what.** A consultant reads only their own rows (RLS). Firm totals (`kpi_firm_month`, owners and
  admins) only for months that have ended (`reason: "month-open"` otherwise: polling an open month would show
  one colleague's work between reads) and only with 3+ consultants that month, never per person. Prospect averages
  (`GET /internal/kpi/prospect-averages`) only from edited figures, and nothing below 10 consultants from 5 firms,
  a floor every figure (each task type, the value) meets on its own.
- `GET`/`PUT /kpi/baselines` are open to a pending counselor (own row, service client): onboarding asks them.
  A save is one atomic merge (`kpi_save_baselines`), since each field in the app saves itself.
- Monthly emails (`kpi-monthly`, `kpi-firm-monthly`): no student names, "estimated" kept, first one 14+ days
  after the first completion, recorded in `kpi_email_sends` only once the provider accepted it. Unsubscribe
  (RFC 8058: `List-Unsubscribe` + `List-Unsubscribe-Post: List-Unsubscribe=One-Click`): one token per recipient
  and email type: each email gets a fresh random token whose sha256 is stored (`kpi_unsubscribe_tokens`, service
  role only; never the token), and every token stays valid, so a link from any past email works. GET shows a
  button; a POST (the button, or a mail client's one-click `List-Unsubscribe=One-Click`, urlencoded or multipart,
  no cookies or auth) switches off that type at once (`monthly_email` or `firm_email`). No email goes out without
  `PUBLIC_API_URL` (a failed step). Footer: `COMPANY_POSTAL_ADDRESS` when set, else `COMPANY_CONTACT_EMAIL`
  (default team@meridiesai.com); keep these emails free of promotion, or set a postal address first.
- Tests: `test/integration/kpi-*.test.mjs`, `test/unit/kpi-*.test.ts`.

## Web Push (phone alerts)

Migration `20261114000001_web_push.sql`, `src/lib/push.ts`, `src/routes/push.ts`. A device registers with `POST /push`
(owner-only RLS on `push_subscriptions`; `channel` is `web` now, `fcm`/`apns` reserved for the store apps). A cron,
`POST /internal/push-dispatch` (every 1-2 minutes, heartbeat `push-dispatch`), pushes each `notifications` row with
`pushed_at is null`, so every place that writes a notification reaches phones with no change of its own. **Off until
`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` are set** (`npx web-push generate-vapid-keys`): routes answer
503 `push_unavailable`, the sweep does nothing. **What a lock screen shows is generic by kind, never a title or body**
(they can name a student or quote their work); making names opt-in is a practice setting that is not built. Only approved
counselors are pushed; 404/410 devices are deleted; a notification over an hour old is marked handled without a push; more
than three for one person in a run become one summary. A row the person already read in the app is marked handled
without a push. A row with `push_after` waits until then, and its hour counts from then (below). Not done: per-event
toggles, the due-tomorrow student reminder and meeting-starting-soon pushes (their own sources, not notification rows).

### Student updates (`20261126100001`, no route code)

A student's OWN change tells their counselor (`profiles.counselor_id`, approved only): adding or removing an activity
or an award (`group_key` `activities`), adding or removing a college on their list (`colleges`), moving a college between
Reach / Target / Safety (`college-fit`), and adding a file (`files`: a `documents` row the student uploaded or brought in
from Drive). Triggers decide it, so every route and direct PostgREST write is covered: "own" is `auth.uid()` = the
student at trigger depth 1, so a counselor (and AxIS working for one), a parent, the service role (imports, caseload
transfer, the server's fit tag on a list-builder add) and rows another trigger writes (the onboarding questionnaire's
activities, a counselor's staged files filed on accept) tell nobody. **One bell row per (counselor, student,
`group_key`) while it is open** (neither pushed nor read; a unique partial index, `notifications_open_group_idx`): a
further change updates it in place (`kind` `student-update`, `urgency` low, `group_detail` keeps the counts and up to 10
names a side; title "Maya added 3 colleges: Duke, NYU, Cornell" or "Maya added 2 activities and removed 1", the body the
names the title had no room for; `created_at` moves to the latest change so the bell shows it as new). A row with nothing
to name it by yet is counted, never named with a stand-in: the Application page's sheets add a blank activity or honor
and fill it in afterwards, so that add reads "Maya added 1 activity". `push_after` is 20
minutes after the latest change, so the phone buzzes once ("A student updated their profile."), 20 quiet minutes after
the last change; once pushed or read the group is closed and the next change opens a new row. Insert/delete triggers are
per statement (one write however many rows) and swallow any error with a warning, so a student's save never fails
over a notice. **Moving between tiers can't happen today**: `private.student_colleges_counselor_columns` refuses a
student's `fit` change (fit is the counselor's call), so `college-fit` stays silent until that rule changes. With push
off (no VAPID keys) nothing is ever pushed, so a group stays open until the counselor reads it. **Deploy order:**
migration first: `notifications.push_after` is in `REQUIRED_SCHEMA` (the dispatch reads it every run); the previous
build pushes a group as soon as it sees it, which only makes groups shorter. Tests: `test/unit/push-dispatch.test.ts`,
`test/integration/student-update-notifications.test.mjs`.

## Scheduled jobs

**A cron never fails curl for an outage or a crash** (`lib/cronGuard.ts`; incident 2026-12-14: Supabase's REST API
stopped answering, every cron 500'd every run, and Railway sent hundreds of "Deployment crashed" emails, since each
`curl -f` that exits non-zero is one). Every `POST /internal/*` job route and `POST /communication/internal/dispatch`
use `preHandler: [cronGate], errorHandler: cronErrorHandler`. The gate checks `CRON_SECRET` exactly as before (a wrong
or missing secret is still 401/503, so a misconfigured cron still fails loudly), then the shared cached 2-second
database probe (`lib/dbProbe.ts`, also `/health`'s): down, the run is skipped with 200 `{ ran: false, skipped: true,
reason: "database_unavailable" }` (every dispatcher claims its rows, so the next run picks up what is due). A 5xx thrown
inside a run is logged ("cron run failed"), still written to the heartbeat, and answered 200 `{ ran: false, reason:
"error" }`; a 4xx passes to the app's error handler unchanged. **The team gets one email instead**: the first skipped run
of an outage emails `ALERT_EMAIL` (else `COMPANY_CONTACT_EMAIL`) once, the first clean probe after it once more, and a
failing route at most once an hour (per process; needs `RESEND_API_KEY`, not `OPS_ALERTS_ENABLED`). `/internal/status`
still answers 503 while jobs are stale or failing. A new cron route takes the same two options. Tests:
`test/unit/cron-guard.test.ts`.

The escalation sweep (`runEscalationSweep` in `lib/accountability.ts`) turns red
flags whose timer expired into parent alerts (a flag about a task that isn't
shared with the student is skipped, with a reason); the dispatch cron sends them
(see "Parent alerts ride the second cron" below). One implementation, three
triggers:

- **The dashboard button** — `POST /accountability/sweep`, the caller's own
  roster on their RLS-bound client. Unchanged.
- **Railway cron** — `POST /internal/accountability/sweep` with
  `Authorization: Bearer $CRON_SECRET` (constant-time compare; 503 when the
  secret is unset, 409 when a sweep is already running). Create a Railway cron
  service, e.g. schedule `*/15 * * * *`, command:
  ```bash
  curl -fsS -X POST -H "Authorization: Bearer $CRON_SECRET" \
    "https://<api-host>/internal/accountability/sweep"
  ```
- **In-process interval** — `SWEEP_INTERVAL_MINUTES` (5–1440) on every replica.
  Use it *or* the cron; both together is safe but redundant.

Scheduled runs (`lib/sweepSchedule.ts`) use `serviceClient()`, so RLS scopes
nothing: each counselor's sweep is handed only students whose `counselor_id`
is that counselor, and archived students are skipped. A run first takes the
`accountability-sweep` lease (`acquire_job_lease` / `release_job_lease`,
migration `20260923000003`, EXECUTE to `service_role` only) — a lease row, not
`pg_advisory_lock`, because PostgREST RPCs don't share a session. The schedule
deliberately lives outside Postgres: the project has neither `pg_cron` nor
`pg_net`, and the migration depends on neither. Each flag is
also *claimed* with a conditional `open -> escalated` update before its alert is
inserted, so an overlapping button click and scheduled run can't queue the same
escalation twice. The throttle, quiet hours (auto-send never fires inside them)
and fail-closed alert prefs apply identically on every path; a flag whose reads
error is held, not sent. Every run writes one `audit_log` row
(`accountability.sweep.{manual,cron,interval}`). Without
`SUPABASE_SERVICE_ROLE_KEY` a scheduled run logs and skips.

**Which flags escalate, and who stops one** (bug sweep 2026-11-28, A8). The sweep takes only `open` flags whose
`escalate_at` has passed (a task that moved resolves its flag instead). A counselor stops one with `PATCH
/accountability/red-flags/:id { status: "acknowledged" | "resolved" | "cancelled" }` (AxIS's
`accountability.update_red_flag` is the same call): "acknowledged" means "seen it, don't escalate", so the sweep never
takes it. A student can't change a flag through the API at all (403, refused before the flag is read): their
"acknowledged" used to switch off the parent alert their counselor set up, and the app has no student button for it.
**Nor through PostgREST** (`20261205000001`): the student UPDATE policy `red_flags_acknowledge_self` is gone (a
student's direct PATCH changes 0 rows) and `private.red_flags_student_update_guard` refuses any change by the flag's
own student (42501) as a second line; counselors (`red_flags_write_counselor`) and the service role are unchanged.
Tests: `test/unit/red-flag-acknowledge.test.ts`, `test/integration/red-flag-acknowledge.test.mjs` (the API refusal,
the direct PostgREST attempt, the counselor's unchanged acknowledge, and the sweep).

**The AxIS trash purge rides on the sweep.** After a scheduled run (cron or
interval, not the dashboard button) `purgeAxisTrash` (`lib/axisTrash.ts`)
deletes AxIS trash past 30 days (`axis_trash_purge`, `20261108000003`) and
removes the `student-documents` objects those rows kept that nothing needs any
more. It takes the `axis-trash-purge` lease for an hour and keeps it, so it
runs at most once an hour across every replica (a failed purge releases it,
so the next sweep tries again); it never fails the sweep. With no sweep
scheduled the trash isn't purged. `DELETE /account` runs `forgetAxisTrash`
first (the trash the account made and every trash row naming it, with their
files), and refuses the deletion with a 503 if that fails.

**The second cron: scheduled messages.** "Schedule send" in the
Communication composer, and any composer message held for quiet hours, is a
`student_messages` row in `scheduled` until
`POST /communication/internal/dispatch` delivers it. It takes the same
`Authorization: Bearer $CRON_SECRET` (constant-time compare, 503 when unset)
and answers 503 without `SUPABASE_SERVICE_ROLE_KEY`. Add it as a second
Railway cron, every 5–15 minutes:
```bash
curl -fsS -X POST -H "Authorization: Bearer $CRON_SECRET" \
  "https://<api-host>/communication/internal/dispatch"
```
Without it scheduled messages and parent alerts never go out. Each row is claimed with a
conditional `scheduled -> queued` update before it is sent, so overlapping
runs can't send it twice; one inside its counselor's quiet hours is moved to
the next window. There is no in-process interval for this one.

**Quiet hours never throw.** `accountability_settings.timezone` is free text (the
app offers the browser's zone list, and the table takes any string), and this
dispatcher and the student reminders read it inside one loop over every
practice's rows. `inQuietHours` and `nextSendWindow` read the zone through
`quietHoursZone` (lib/accountability.ts): the saved zone when this server's Intl
knows it, else America/New_York, so one counselor's unreadable zone can't stop
the run for the practices behind it. `PUT /accountability/settings` refuses a
zone the server can't read (400, `settingsTimeZone`). The hour is read as h23
from the parts (`hour12: false` wrote midnight as 24 on Node 20). Tests:
`test/unit/quiet-hours-zone.test.ts`.

**Parent alerts ride the second cron** (`lib/parentAlertDispatch.ts`; bug sweep 2026-11-28, J1; no migration).
Before this nothing sent a parent alert that was left for later, so "Send escalations to parents automatically" and
alerts held for quiet hours did nothing. Now `POST /communication/internal/dispatch` runs `dispatchParentAlerts` after
the composer's messages, under the `parent-alert-dispatch` lease; its answer's `parentAlerts` is the run's tally
(`sent`, `failed`, `retrying`, `held`, `cancelled`, `suppressed`, `waiting`, `expired`), it never fails the dispatch,
and it reports under the `message-dispatch` heartbeat.
- **Who writes what.** The sweep writes `queued` when automatic sending is on and it is outside quiet hours, and
  `scheduled` for the next send window inside them. With automatic sending off it writes `scheduled` with **no send
  time** and `suppressed_reason` "Waiting for you: ..." (`WAITS_FOR_COUNSELOR`): the app's switch says "Off: the alert
  is written and waits for you", so the cron never sends it (no screen sends it yet either). `POST
  /accountability/parent-alerts` still delivers in-request; held by quiet hours it is `scheduled` for the next window.
- **Nothing over 48 hours old is ever sent** (`ALERT_MAX_AGE_HOURS`). Each run first cancels every `queued` row and
  every `scheduled` row with a send time written more than 48 hours ago, with `suppressed_reason` "Not sent: it waited
  more than 48 hours, so it was cancelled rather than sent late", and the due read never reaches past that. On the
  first run after this shipped that is every alert the bug had left waiting, so families don't get weeks of old alerts
  at once. A row waiting for the counselor is left as it is.
- **Due** is `scheduled` with its time come, or `queued` at least 10 minutes old (`QUEUED_GRACE_MS`: younger, the
  request that wrote it is still delivering it) whose claim or retry time, if any, has come; 100 a run, oldest first.
- **Re-checked when it goes, failing closed** (what the manual send checks): the counselor still approved
  (`approvedCounselorIds`), the student still on their roster and not archived, alerts still on and the throttle clear
  (`alertBlockedReason`: the days between alerts count sends from either path), outside quiet hours (else moved to the
  next window), the guardian still this student's with alerts on and the parents still switched on (`copy_parents`),
  and the student's copy still on (`copy_student`). Recipients are only dropped, never added. The address is the
  guardian's on file when it goes: the row keeps none, and a student can't change an alerts-on guardian's email or
  phone (`20261122000001`). An escalation also needs automatic sending still on (else it is parked waiting for the
  counselor), its red flag not resolved or cancelled (a student's "acknowledged" does not stop it), its task still
  shared and not moved since (`deliverableMoved`, the sweep's own test), and tasks still shown to the parents. A
  refusal ends the row with the reason in `suppressed_reason` (`suppressed` for the throttle or alerts switched off, as
  the manual send does; `cancelled` otherwise); a read error leaves the row for the next run.
- **Claimed, capped, retried.** A row is claimed with a conditional update on the status and send time it was read
  with (to `queued`, `scheduled_for` = now + 15 minutes, so a crash mid-send is picked up again after that), so two
  runs or a caseload transfer can't act on it at once. At most 50 a day per counselor (`PARENT_ALERT_DAILY_CAP`, the
  manual route's allowance; over it the row waits an hour). `deliverParentAlert` sends it with the counselor as the
  sender, and every email carries Resend's idempotency key `parent-alert:<alert>:<recipient kind>:<recipient id>` (the
  in-request send too), so a retry never mails anyone twice. A provider failure is tried again an hour later, 3 rounds
  at most (counted from the alert's `message_deliveries` rows), then `failed` with the error; nobody reachable, or a
  text-only alert while no text provider is set up, is `failed` at once. Tests:
  `test/unit/parent-alert-dispatch.test.ts`, `test/integration/parent-alert-dispatch.test.mjs`.

**The third cron: import sweep.** `POST /internal/imports/sweep`, same bearer
token, every 5-15 minutes (see "Import pipeline"):
```bash
curl -fsS -X POST -H "Authorization: Bearer $CRON_SECRET" \
  "https://<api-host>/internal/imports/sweep"
```

**The fourth cron: pipeline email sequences.**
`POST /internal/pipeline-sequences/dispatch`, same bearer token, every 10-15
minutes. Without it enrolled contacts are never emailed (see the Contact
Pipeline bullet above):
```bash
curl -fsS -X POST -H "Authorization: Bearer $CRON_SECRET" \
  "https://<api-host>/internal/pipeline-sequences/dispatch"
```

**Not created yet: the account-closure purge.** `POST /internal/account-closures/purge`, same bearer token, once a
day. It deletes nothing unless `ACCOUNT_PURGE_ENABLED=true` (see "Leave Meridies"); creating the Railway cron and
switching the flag on are the owner's steps, with their explicit OK:
```bash
curl -fsS -X POST -H "Authorization: Bearer $CRON_SECRET" \
  "https://<api-host>/internal/account-closures/purge"
```

## Agents (`20270101010000`; `lib/agents/`, `routes/agents.ts`; off by default)

The first agent is **Follow-up**: around 2 AM in each Consultant's time zone it looks at their own active students, writes
one draft message per student who needs one (and one to the parents when something is overdue), and stops. The Consultant
reads the drafts on the app's Agents page and sends each with its own click. **Nothing is ever sent at night.** The tables
(`agent_access`, `agent_settings`, `agent_runs`, `agent_drafts`) carry a `kind`, so a later agent reuses them.

- **Three switches, all off until turned on:** `AGENTS_ENABLED=true` on the server; a row in `agent_access` (Meridies'
  list, like `story_access`: `insert into public.agent_access (counselor_id, enabled, changed_by) select id, true,
  '<your email>' from public.profiles where lower(email) = '<theirs>' and role = 'counselor';`); and the Consultant's own
  switch (`PUT /agents/follow_up`). Anything off, or the migration missing, and `GET /agents` answers `{available:false}`
  and every other route 404s. The night also skips a Consultant whose approval was taken back.
- **The night** (`POST /internal/agents/follow-up/run`, hourly Railway cron, 202 at once; `?wait=1` waits): runs each
  Consultant whose local hour is 2, 3 or 4 and who has no finished run for that date, so a missed hour is caught up.
  One lease (`agent-follow-up`), one `agent_runs` row per Consultant, kind and night, and a partial unique index (one
  waiting draft per student and audience): two runs at once can't make two drafts. A run that stops for 15 minutes is
  shown as failed and picked up again.
- **The night can't send.** Nothing `followUpNight.ts` or `followUpStart.ts` can import, directly or not, holds email,
  text or push code (`test/unit/agents-night-imports.test.ts` walks the graph). That is why `localDate` has its own file
  and why `lib/aiBudget.ts` is handed the ceiling email (`setCeilingSender` in `app.ts`) instead of importing it. Keep it so.
- **Who gets a draft is plain code** (`followUpRules.ts`): overdue tasks, tasks due within 3 days, applications due within
  14 days and not submitted, 14 days without a sign-in, documents asked for 3+ days ago and never sent. Hidden tasks,
  the student's own tasks and work handed in are left out. Anything the student or family already heard about in the last 3 days (reminders, parent
  alerts, Communication, a draft sent or dismissed) is left out too. Parents hear about overdue work only, through the same
  gates as a parent alert (`parentsPlan`: the student's switch, each guardian's, what the family may see, days between alerts).
- **What the AI gets** (`factsFor`): the list of items and dates, and for parents the student's first name. Never an
  email, a family name, notes, grades, essays, money or learning support. A typed title goes through `safeLabel`: one that
  gives orders, holds contact details or touches a sensitive subject is replaced by our own words ("a task on the list").
  The answer is checked in code (`problemWith`: every item and date present; no other date, number, college, name or link;
  nothing on essays or chances). An answer that fails becomes `standardText`, the code-built wording.
- **AI cost:** its own budget line, `user:<id>:agent`, at most `AGENT_NIGHTLY_USD` (0.25) a UTC day, apart from the
  Consultant's own allowance. At the cap the run stops: `partial`, and its message says how many students weren't covered.
  **A refused key** (401/403) stops the calls at once, uses standard wording for the rest, ends `partial` and costs
  nothing. The practice's AI summaries switch off = standard wording, no call.
- **The click** (`followUpSend.ts`): everything is read again and anything unsure is a no. Student still theirs and
  active, agent still on, recipient and address unchanged, opt-outs, what the family may see, essay text, each item still open. Something already done: an
  untouched draft is rewritten and shown again, an edited one waits until that text is taken out, and with nothing left the draft
  closes as `resolved`. Quiet hours schedule it, as the composer does. `agent_draft_approve` moves the draft to approved and writes its
  one `student_messages` row in one transaction; that row's id is the email's idempotency key, and the dispatch cron picks
  up one a crash left behind (`recoverAgentMessages`), so a double click, a retry or a crash can't send twice.
- **Who sees what:** RLS shows a Consultant their own drafts for students they have now; clients can write none of the
  four tables and can't read the AI cost or the access list. A student who changes Consultant, is archived or is deleted
  takes the waiting drafts with them: blanked and `withdrawn` by a trigger, or gone.
- **Known limit:** a message approved in quiet hours isn't checked again for "still open" when it goes out in the morning.
- **Local:** `npm run seed:agents -- --out <file> --night` (a made-up practice with a student per rule),
  `npm run agents:samples` (five standard messages; `-- --ai` adds the candidate models with measured tokens and cost).
  Tests: `test/unit/agents-*.test.ts`, `test/integration/agents-follow-up.test.mjs` (the API needs `AGENTS_ENABLED=true`).

## AI inside the search

The model never writes a result list and never changes the catalog.

- `POST /colleges/search/ai`: FAST_MODEL fills the §3 filters through a forced
  tool; the output goes through the same `searchQuery` validation as any query
  string, the real search runs, and the response shows the filters that ran
  (and the parts of the request no filter could express) so the counselor can
  edit them.
- `POST /colleges/research` and `POST /resources/ask`: `runWebResearch`
  (`lib/anthropic.ts`) on `RESEARCH_MODEL` (`claude-opus-5-5`, with the
  server-side refusal fallback) and web search/fetch limited to
  `RESEARCH_DOMAINS` plus the school's own site. Each answer part carries its
  citations; a part with none is connective text, not a sourced claim. The
  research uses the `web_search_20250305` / `web_fetch_20250910` tools on
  purpose: the `_20260209` versions route results through code execution and
  return empty citation lists.
- Where a cited source disagrees with the catalog, a `catalog_change_proposals`
  row is written (allowed fields and values only, source URL must be one the
  answer cited). Only a `catalog_editors` member (Meridies staff, added with
  service_role) can approve, and approval is what changes the catalog. The same
  table holds the cited proposals from a school's own pages (see "Resource
  library and curated datasets").
- `GET /colleges/:id/student-summary`: counselor bullets from catalog facts and
  the student's record only. No model; every bullet names its basis.
- `POST /colleges/list-builder` draws candidates from the whole catalog
  (`catalogListCandidates`) and, with `explain: true`, adds one AxIS line per
  school shown. The order is always the fit model's.

## List-builder learning (`20261119000001`, `20261120000001`; `lib/listLearning.ts`)

What Build College Lists showed and what people then did with each school, kept so ranking weights can be learned
later. **Nothing here changes a ranking**; nothing reads these tables yet.

- **`list_builder_impressions`**: one row per school a `POST /colleges/list-builder` answer showed (after `explain`,
  so a failed answer logs nothing). `run_id` is the same for every row of one answer; `position` is 1-based within
  its band's column as shown (after the offset's rotation); `band` reach|target|likely; `odds` the fit model's
  percent (0.5-94, null without a published admit rate). `criteria` is the ListCriteria **without free text**
  (`learningCriteria`: majors become `majorFields`, the fields the ranking matched; the origin becomes `originSet`;
  plus `relaxed`, `offset`, `perTier` and the chat's dropped schools, `excluded`, ids, at most 50, and
  `excludedCount`). `features` is the ListSchool fields the ranking reads, `miles`, `curated`, and the school's
  `bandRank` / `bandTotal` in the whole band.
- **`list_builder_choices`**: one row per school `added` to or `removed` from a list, or `recommended` (a counselor's
  Recommend, which is Build College Lists' own button for a counselor; the brief asked for add/remove only, so this
  third action is ours). `source` is where the change was made: `list_builder` (the student's Add to my list),
  `axis` (any request AxIS made, read from its in-process `x-meridies-axis` header, which only labels the row), else
  `manual`. `run_id` / `position` are the newest impression of that school for that student in the last 30 days, or
  both null. A school typed in by hand (no `college_id`) is not logged.
- **Where it is called** (`test/unit/list-learning.test.ts` fails when a new direct insert/delete on
  `student_colleges` appears): `addToList` (the board's Add, accepting a Recommended card, research's accept, and
  AxIS's `college_list.add` / `accept_recommendation`, which call those routes; `opts.choice` names the source, null
  when the caller logs a batch), `POST /colleges/list-builder/add` (one batch), `DELETE /application/college-list/:id`
  (only when a row really went), `POST /application/college-list/recommendations`, the older `/student-colleges`
  collection routes (`afterWrite` / the new `afterDelete` hook in `lib/collection.ts`), and an AxIS **Restore** of a
  removed school (`routes/axis.ts`, `logRestoredChoice`: the database re-inserts that row, so no route sees it).
  **Not logged:** a counselor dismissing a Recommended card, and the older `PATCH /student-colleges/:id` changing a
  row's `college_id`.
- **Rules.** Service role only (no grants or policies for anon/authenticated; approval gate attached). Ids, numbers
  and fixed labels only. **Never awaited, never throws**: a failure is a warning; while the tables are missing the
  first failure warns once and nothing is tried for five minutes. The firm is the student's counselor's
  (`profiles.firm_id` of `counselor_id`). **Leaving accounts out:** `profiles.exclude_from_learning`
  (`20261120000001`) on the student's counselor, or `firms.exclude_from_learning` on that counselor's firm, skips the
  student entirely, and a flagged counselor acting on a student shared with them is skipped too. On production every
  counselor is solo (no `firms` rows, 2026-11-11), so the counselor flag is the one that matters. Both are set by hand
  as `postgres` (`update public.profiles set exclude_from_learning = true where id in ('<counselor id>', ...)`), read
  by clients but never written by them, and default to false, so a counselor who signs up later is logged; flag a new
  team, demo or test account when it is made. Any flag that can't be read logs nothing (fail closed; without
  `20261120000001` nothing is logged at all). Deleting a student's account deletes their rows (`student_id`
  cascades); deleting the acting account keeps the rows and sets `actor_id` null. **Not in the data export**: the export
  reads as the caller under RLS and no client can read these tables (like `ai_runs` and `audit_log`); what a student
  actually chose is already there as `student_colleges`. Answer a formal access request by `student_id` with SQL.
- **Catalog tables for the matching work** (same migration, empty): `college_core_features` (`college_id`,
  `feature_key`, `value` 0-1 or null for unknown, `quote`, `source_url`, `extracted_at`; primary key (college,
  key)) and `college_opportunities` (programs a college offers, `embedding extensions.vector(384)` with an HNSW cosine
  index, `content_hash`, `first_seen_at` / `last_seen_at`, `active`). pgvector is enabled in `extensions`. Read by any
  signed-in user, written by service_role only, like `college_site_info`.
- **Deploy order:** either, for both files; not in `REQUIRED_SCHEMA`. Without them the list builder and every list
  write work as before and log nothing. Tests: `test/unit/list-learning.test.ts`, `test/integration/list-learning.test.mjs`.
- **The match contract** (`lib/listContract.ts`, no migration): the ten `CORE_FEATURES` (`college_core_features.feature_key`;
  `universal` ones only help a match, `taste` ones follow the student's preference), `OPPORTUNITY_CATEGORIES` with prior
  weights, `CARD_FEATURE_MAP` (preference card key -> feature and sign; the sign follows the card's situation, so the
  `housing` card, "guaranteed for one year only", is -1 on `residential`), `MATCH_CONFIG` and `LEARNING_CONFIG`.
  `LEARNING_CONFIG` is read by v2 learning (below). Keys are stored, so add, never rename. `test/unit/list-contract.test.ts`
  checks every mapped card exists in the seed (`20261105000006`).
- **Embeddings** (`lib/embeddings.ts`): `embed(texts)` runs `Supabase/gte-small` in process with
  `@huggingface/transformers` (mean pooling, unit length, 384 numbers, the `college_opportunities.embedding` size).
  **fp32 on purpose**: the 8-bit model's vectors shift with the rest of the batch. Input past 512 tokens (about 400
  words) is cut off silently. The model (about 130 MB) downloads from the Hugging Face Hub on first use into
  `node_modules/@huggingface/transformers/.cache` (lost on each Railway deploy); `warmEmbeddings()` loads it and never
  throws; `src/index.ts` calls it at boot when `LIST_MATCH_ENABLED=true` (and only then). `.npmrc` sets `onnxruntime-node-install=skip` so installs on Linux don't
  download onnxruntime's CUDA libraries. `test/unit/embeddings.test.ts` is the one unit test that uses the network.

## List matching (`LIST_MATCH_ENABLED`, `20261124000006`; `lib/listMatch.ts`, `lib/listMatchLoad.ts`)

Build College Lists orders each band (reach / target / likely) by a match score instead of odds alone. **Odds still
decide the band**, and no school is removed or moved to another band for its score. **Off by default**: with
`LIST_MATCH_ENABLED` unset or `false`, `POST /colleges/list-builder` answers exactly what it did (no new keys, the same
order, the same explain prompt), nothing new is read and the embedding model is never loaded. Real feature data
doesn't exist yet (`college_core_features` and `college_opportunities` are empty), so with the flag on and empty
tables every school has no score and the list stays in odds order.

- **Weights** (`studentWeights`). Card ratings map evenly from `love` +1 to `really-bad` -1 (`RATINGS` in
  `lib/preferences.ts`), are centred on the student's own average over every card they rated, and rescaled so their
  most extreme card is ±1 (`cardSignals`): a student who rates everything the same gets 0 everywhere. Through
  `CARD_FEATURE_MAP` (with its sign): a **taste** feature's weight is the card's (0 with no card: no taste is
  guessed); a **universal** feature's is `UNIVERSAL_DEFAULT_WEIGHT` (0.5) plus the card's, held to 0..1, so a card can
  raise it or switch it off but never turn it against a school. No card sort: every universal feature 0.5, every taste
  feature 0.
- **Core score** (`coreScore`): over the features the school has a value for only (null or missing is skipped, never
  0), sum of weight x (2v - 1) over sum of |weight|, mapped to 0-1. The value is centred because 0 means the feature's
  absence or opposite: uncentred, a student who wants a fixed core (curriculum_flexibility weight negative) could never
  score a school above neutral. Null with no known feature or all weights 0.
- **Opportunity score**: `public.match_college_opportunities(p_college_ids, p_embedding, p_weights, p_top_k)`
  (SECURITY INVOKER, EXECUTE to authenticated, read as the caller) returns each college's `MATCH_CONFIG.topK` active
  opportunities by cosine similarity to the student's interest vector, each times its category's prior weight (passed
  in from `OPPORTUNITY_CATEGORIES`; a category with no weight is left out). The raw score is their average
  (`opportunityRaw`: 40 weak matches can't beat 3 strong), min-max rescaled across the list's schools (best 1, worst 0;
  no spread 0.5). **Final** = `coreShare` x core + `opportunityShare` x opportunity, or the one that exists.
- **Order** (`buildList(student, schools, criteria, match?)`, `rankWithinBands`): inside a band, scored schools by
  score, then the rest in the odds order; each band keeps its slots in the flat list. Each pick carries `match`
  (`matchScore`, `coreScore`, `opportunityScore`, `topOpportunities`), and so does each school in the answer
  (`listPickDto`: `topOpportunities` as `{ name, category, quote, sourceUrl }`). The impression snapshot
  (`learningFeatures`) adds the three scores, numbers only.
- **The interest vector** (`interestParagraph`, `interestVector`): intended majors, the headline, up to 8 activities
  and the prompts of the cards rated `love`, read on the caller's client through `columns()` (the allowlist gains
  `student_preference_cards.rating` and `preference_cards.card_key, prompt`), at most 1,600 characters, most telling
  first. Embedded in process and sent to no model; cached in `student_interest_embeddings` (service role only, no
  client grants, approval gate, cascades with the student) by the sha256 of the model name and the paragraph, so it
  is embedded again only when the paragraph changes. The request waits at most `EMBED_DEADLINE_MS` (2.5 s) for it;
  past that the run has no opportunity scores and the vector is cached when it arrives.
- **Explain** (`explain: true`, counselor): with matching on, each school's `topOpportunities` go into the prompt as
  untrusted data with keys (`p1`, `p2`, ...); a reason lists the keys it cites, and `reasonCitesOnlyOwn` drops any
  reason citing another school's key, naming another school's program, or (with its own program names taken out)
  still using a program word (program, center, lab, research, honors, abroad, internship...).
- **Never fails the list.** Every read is soft: a failure is logged by code and that part is left out; nothing left
  is the odds order. A missing migration (`20261119000001` for the features, `20261124000006` for the RPC) warns once
  and that part isn't asked for 5 minutes. The model's library is imported lazily; if it can't load, core scores only.
- **Deploy order:** either; not in `REQUIRED_SCHEMA`. Turning it on: apply `20261119000001` and `20261124000006`, set
  `LIST_MATCH_ENABLED=true` on Railway (each deploy downloads the model again at boot, about 130 MB). Tests:
  `test/unit/list-match.test.ts` (fixtures only: centering, defaults, unknown features, top K, band order, flag off).

## List builder v2: privacy and storage (phase 1; `20261222000001`-`05`)

Spec: `docs/superpowers/specs/2026-12-15-list-builder-v2.md` (its "Changes after review" section overrides the rest);
plan: `docs/superpowers/plans/2026-12-21-list-builder-v2-phase1-privacy-storage.md`. Nothing a counselor sees changes in
this phase; it lays what the later phases (odds and scoring, the form, CDS, crawl v2) build on.

- **One value per source** (`college_feature_values`, `20261222000001`): one row per (college, attribute,
  `source_type` in ipeds | scorecard | clery | eada | cds | computed | licensed | scraped; eada and computed since
  `20261229820001`), with `source_year`, the 0-1 `value`, the
  `raw` number and a quote/URL. Which one counts is decided in code on every read (`lib/featurePrecedence.ts`
  `pickFeature` / `pickAll`): official > the practice's counselor note > licensed > scraped; inside a tier the newer
  year, then the newer extraction, then the order of `SOURCE_TYPES` (so equal rows never flip between reads); null is
  skipped, never 0. The crawl still writes `college_core_features`; a
  trigger (`private.mirror_core_feature`) mirrors each insert, update and delete into the `scraped` row, so a scrape
  can never touch an official row. Catalog data: any signed-in user reads, the service role writes. The list builder
  reads it (`readFeatures`) and falls back to `college_core_features` until the migration is applied.
- **Counselor notes** (`college_counselor_notes`, `20261222000002`): a note (1-500 characters) and one tag per
  practice, college and tag, optionally a 0-1 value for one attribute. Practice-private exactly like
  `college_accessibility_overrides` (`crm_can_access` / `crm_is_own_workspace`): no student, parent, collaborator from
  another practice or pending counselor reads one. No route yet (phase 3); scoring reads it as the caller (phase 2).
- **The form's answers** (`20261222000003`): `student_list_preferences` (the ordinary answers as jsonb <= 16,000 bytes,
  `home_state`; the standard student policies) and **`student_list_private_answers`** (`income_band`,
  `support_services`): **only the student and their primary counselor** (`profiles.counselor_id`, approved), the
  `student_learning_support` rule plus the student. No collaborator, firm colleague, parent or other student. Not on
  the AI allowlist (`context-allowlist.test.ts` checks). No route yet (phase 3, which also adds them to the student's
  export).
- **Who wrote it** (`updated_by` on all three tables): stamped by `private.stamp_updated_by()` from `auth.uid()`;
  clients have no grant on it. A preferences row's `student_id` has no UPDATE grant, so it can't be moved to another
  student.
- **The privacy guard** (`lib/listPrivacy.ts`): `assertNoSensitive` refuses any value carrying `incomeBand`,
  `income_band`, `supportServices` or `support_services` at any depth (`SensitiveDataError`, code `sensitive_data`,
  the value never in the message); `reasonMentionsSensitive` flags a written reason that talks about income or a
  support need, to be dropped. `logImpressions` runs the guard on every row: a hit skips the whole run with a warning.
  Weights are keyed by parameter (`net_cost`, `support`), never by an answer name.
- **What learning will need** (`20261222000004`): with list matching on, every impression row also carries
  `scoring_version` (`SCORING_VERSION_V1`, `"v1-cards-2026-12"`), the run's `weights` and that school's `attributes`
  (`ImpressionRun.scoring`, from `loadListMatchRun`). Without the migration the insert is retried without them and
  they aren't tried for 5 minutes. With matching off the rows are exactly as before.
- **Who gets v2** (`profiles.list_match_v2`, `20261222000005`): set by hand, no client grant
  (`update public.profiles set list_match_v2 = true where id = '<counselor id>';`). `listMatchV2For(svc, studentId,
  log)` is true only with `LIST_MATCH_ENABLED` on, the student's own counselor flagged and approved; false on any error
  or a missing column. The list builder branches on it (phase 2, below).
- **Deploy order:** every file either order with the code; none in `REQUIRED_SCHEMA`. Tests:
  `test/unit/feature-precedence.test.ts`, `list-privacy.test.ts`, `list-match-flag.test.ts`, `list-learning.test.ts`,
  `list-match.test.ts`; `test/integration/college-feature-values.test.mjs`, `college-counselor-notes.test.mjs`,
  `student-list-answers.test.mjs`, `list-learning.test.mjs`.

## List builder v2: odds and scoring on official data (phase 2; `20261227000001`)

Plan: `docs/superpowers/plans/2026-12-22-list-builder-v2-phase2-odds-scoring.md`. **Only for students of a counselor
with `profiles.list_match_v2`** (and `LIST_MATCH_ENABLED` on; `listMatchV2For`); everyone else gets v1 byte for byte.
`POST /colleges/list-builder` then answers `version: "v2"`, and each school adds `oddsLabel` (`"no admit data"` or null)
and `notVerified` (the dealbreakers it was kept for because its data is unknown).

- **Odds** (`lib/listV2Odds.ts`, `ODDS_V2`): the school's admit rate (clamped 1-99%) moved on the log-odds scale by the
  student's SAT distance from the school's mid (per 80 points) and the unweighted GPA distance (per 0.2) when the
  school's GPA mid is 4.0 or lower (a higher mid is weighted or another scale and is left out), times 0.35; capped at
  90%. GPA counts like v1 (Elvin, 2026-12-27), so a test-optional student's GPA still moves the odds. Reach under 25% admit or under 35% odds, target
  under 70, else likely. No admit rate: a reach labelled "no admit data", never a guess.
- **Majors** (`lib/cipCodes.ts`, generated from NCES CIP 2020, 4-digit groups; `lib/cipMatch.ts`): a typed major maps
  to CIP groups (nickname, code, exact title, then word overlap >= 0.5 with at least two shared words unless both
  sides are one word; "A/B" maps each part; residency and basic-skills families left out). A school passes the Majors
  dealbreaker on the same 4-digit group or, for a major that maps to nothing, v1's field test; no data is "not
  verified". **Programs are one call** for every candidate (`public.list_v2_programs(college_ids, cips)`,
  `20261227000001`, SECURITY INVOKER, authenticated + service_role, at most 2,000 colleges and 50 groups): per school
  with bachelor's rows, its total degrees and the rows for the student's own groups only, as one json value (no row
  cap). A school in the answer with none of the groups fails Majors; one absent has no data. Before the migration
  every school's programs are unknown (logged).
- **Dealbreakers** (`lib/listV2.ts`): pass, fail or unknown, and unknown keeps the school (`notVerified`). Relaxed in
  `RELAX_ORDER_V2`, v1's order then Majors, then **Region** (v1 never relaxed the miles limit).
- **Scores** (`lib/listV2Score.ts`): the ten core features (card weights, per-source values) plus `net_cost` (the
  student's income range's net price, else the average; a **public** school only when the student's home state is
  known and is the school's), `graduation` (on-time else overall rate, with retention), `career_outcomes` (major #1's
  earnings) and `program_quality` (the major's share of degrees, #1/#2/#3 weighted 1/0.7/0.4), the four at 0.5
  (the last two only with a mapped major). Parameter score `(Σ w·v + k·0.5)/(Σ w + k)`, `MATCH_CONFIG.shrinkK` = 2, so
  thin data can't win; a negative weight scores 1 - v. Parameter and opportunity scores are percentile-ranked across
  the list and blended 50/50. Scores order a band, never change it.
- **Quotas** (`bandCounts`): without `perTier`, 4 reach / 5 target / 4 likely, a short band topped up from the nearest.
- **Privacy:** the income range and home state are read on the CALLER's client (`lib/listV2Load.ts`), so for anyone
  but the student and their primary counselor they are unknown and the average price is used. The range never leaves
  the process: impression rows log `SCORING_VERSION_V2` (`"v2-official-2026-12"` in phase 2, now `"v2-cards-2026-12"`), the weights and each school's
  attributes **without `net_cost`** (`UNLOGGED_ATTRIBUTES`), and `assertNoSensitive` runs on every row. **Which
  schools were shown, and their order, still follow the full score**, so when the student's own range priced them
  (`usesPrivateIncome`) the rows log `SCORING_VERSION_V2_PRIVATE` (now `"v2-cards-2026-12+private"`): **learning must
  skip every version ending `+private`** (`isLearnableScoringVersion`) (review of #269: the shown set and positions across runs could otherwise hint
  at the range). The residual signal is readable only with service-role access, which can read the range itself. Written
  reasons that mention income or a support need are dropped (`reasonMentionsSensitive` in `explainPicks`, v1 too).
- **Load:** one Build reads college_stats in parts of 100 ids (the gateway answers 414 past 8 KB of address), the
  programs in one call, and core feature values 12 colleges a read (16 before `eada`/`computed`), 4 reads at a time (`readFeatureValues`).
- **Distance:** `distanceApplied` is false on a v2 answer that relaxed Region.
- **Deploy order:** either; `20261227000001` is the programs function only (not in `REQUIRED_SCHEMA`); without it and
  phase 1's tables v2 degrades (unknown programs and answers, v1 feature reads). Tests: `test/unit/list-v2-odds.test.ts`, `cip-match.test.ts`, `list-v2-score.test.ts`,
  `list-v2.test.ts`; `test/integration/list-v2.test.mjs` (the v2 half runs only with `LIST_MATCH_ENABLED=true`).

## List builder v2: the 17 parameters (`20261229800001`, `20261229800002`)

Spec section "Parameters and attributes", with the review's defaults; every open choice is in the spec's decision table
(2026-12-28 rows, all confirmed by Elvin 2026-12-29). **Still only for counselors with `profiles.list_match_v2` and `LIST_MATCH_ENABLED` on.**

- **Contract** (`lib/listV2Params.ts`): `PARAMS` (17, universal or taste, which may be a dealbreaker), `ATTRIBUTES` (at
  most 2 per parameter; type more / lower / closer / existence; factors, a composite when several, EQUAL weights).
  A factor that is a bare key is a `college_feature_values` key (`PARAM_FEATURE_KEYS`: the core features except `preprofessional`, plus the CDS
  PR's `pct_need_met`, `merit_share`, `merit_avg_award`, the official-data PR's `athletics_division`, `campus_safety`
  (not `airport_access`: stored, never scored), and keys nothing fills yet: `major_switching`, `employment_rate`, `housing_guarantee`,
  `support_<service>`). **A new ingest key must match a factor here to be scored.** Unknown is skipped, never 0;
  composites rescale over known factors; a parameter is the mean of its known attributes.
- **Form** (`lib/listV2Form.ts`): `ListFormAnswers` is what `student_list_preferences.answers` must hold (zod
  `listFormAnswersSchema`, `version: 1`, strict: an income range or support pick in it makes it invalid = no form);
  `ListPrivateAnswers` is `student_list_private_answers`. `formAnswersToPreferences` gives a weight per parameter,
  targets, which attributes/factors count, the uniform flag, `budgetMax`, and `usesPrivateSupport`. **The form PR
  stores and renders these; keep the option keys.** Form dealbreakers are applied since phase 3 (below).
- **Two paths** (`lib/listV2Plan.ts` `planV2Scoring`, called by the route AND `evals/list/pipeline.ts`): a usable form
  -> the 17 parameters (`v2FormValues`), version `v2-form-2026-12`; otherwise the phase 2 card-sort path, now with
  program availability, version `v2-cards-2026-12` (was `v2-official-2026-12`). Either ends `+private` when the income
  range or the support picks shaped the list; `+learned` (before `+private`) when a learned weight changed a weight
  (`scoringVersionV2({ path, learned, privateIncome, privateSupport })`). The parameter key is **`support`**, never `support_services` (that is a
  sensitive answer name the privacy guard refuses). Logged weights drop `net_cost` and `support`; logged attributes drop
  `net_price` and `support_programs` (`UNLOGGED_ATTRIBUTES`).
- **Reads** (`lib/listV2Load.ts`): the form and the support picks on the caller's client; every key in
  `V2_ATTRIBUTE_KEYS` (`PARAM_FEATURE_KEYS` + `CORE_FEATURE_KEYS`: the card path needs every core key, review of #278)
  from `college_feature_values` in ONE `list_v2_feature_rows` call per 2,000 colleges (`20261229800002`: raw per-source
  rows, null values left out, precedence still in code; before it, PGRST202 -> the plain selects, about 50 requests a
  run), with the caller's practice's counselor-note values (`college_counselor_notes`, newest note
  per college and key, precedence by `pickFeature`; a student's own run sees no notes); `student_faculty_ratio` from
  college_stats; v1's loader with `{ features: false, opportunityPick: "weighted", extraInterest }` (v1 calls it with no
  options and is unchanged).
- **CIP credit**: `majorMatchOf` (exact group 1.0, family 0.4, times rank weight). Families come from
  `list_v2_programs`' new `families` field (`20261229800001`, same signature; deploy order either; without it no family
  credit; not in `REQUIRED_SCHEMA`).
- **Opportunity score (v2 only)**: top 3 by cosine x category weight from each school's `V2_OPPORTUNITY_CANDIDATES` (10)
  most similar active programs (`opportunityRawWeighted`); the form's free text joins the interest paragraph.
- **Response**: a v2 answer from a form adds `form: { uniformAnswers }` (v1 unchanged).
- Tests: `test/unit/list-v2-params.test.ts`, `list-v2-form.test.ts`, `list-v2-form-score.test.ts`, `list-v2-load.test.ts`;
  the evals' form personas and checks; `test/integration/list-v2.test.mjs` checks `list_v2_feature_rows`.
- **Migration order**: the production migration workflow (no `--include-all`) refuses a file that sorts before the
  newest applied one, and two files may never share a version. Re-dated 2026-12-29 to `20261229800001`-`02` (after
  main's `20261229700001`); the waiting v2 data PRs (#275, #276, #277) are re-dated after this stack. Never `migration repair`.
- **Learning (#273) is merged in** (2026-12-28): `planV2Scoring` is the ONE weights / scoring-version step and applies
  the learned weights on the CARD path only, student first (see the learning section below). **Form runs ignore them**
  (decided by Elvin 2026-12-29): no `+learned` on a `v2-form-` version, and the route skips the learned-weights read for
  a form run. Tests both ways in `test/unit/list-v2-form-score.test.ts`. Learning reads only `v2-cards-`
  rows: the two paths' weights are keyed differently (card features vs the 17 parameters) and e.g. `graduation` /
  `program_quality` are computed differently, so one regression over both would mix meanings. Learning from form runs
  (a separate fit on `v2-form-` rows) is a later step.

## List builder v2: the form and counselor pieces (phase 3; `20261229810001`-`03`)

Spec decision table, 2026-12-29 rows. **Still only for counselors with `profiles.list_match_v2` and `LIST_MATCH_ENABLED`
on; v1 students see no change** (the labels switch acts on v2 students only).

- **Routes** (`routes/listForm.ts`; a missing table or column answers 503 `list_form_unavailable`):
  - `GET /students/:id/list-form` -> `{ answers | null, homeState, usable, updatedAt }`; `PUT` `{ answers:
    ListFormAnswers, homeState?: "XX" | null }` (omitted keeps it). Counselor or student; `resolveStudentId` view /
    edit (which refuses collaborators app-wide: `profiles` RLS hides the student from them), then the caller's client (`student_list_preferences`, `attach_student_policies`). An income range or support
    pick in `answers` is a 400 (`listFormAnswersSchema` is strict, plus `assertNoSensitive`).
  - `GET/PUT /students/:id/list-form/private` `{ incomeBand: '0-30k' | '30-48k' | '48-75k' | '75-110k' | '110k+' |
    'prefer_not' | null, supportServices: ('first_gen' | 'disability' | 'tutoring' | 'mental_health' |
    'career_coaching')[] }` -> the same plus `updatedAt`. **The student or their primary counselor only** (403
    `private_answers_primary_only`; RLS agrees), `Cache-Control: no-store`, never logged.
  - `GET /colleges/majors/search?q=` -> `{ results: [{ label, kind: major | family | track, cips, matched?, isTrack?,
    trackNote?, relatedMajors? }] }` (`lib/majorSearch.ts`; any signed-in student or counselor).
  - `GET/PUT /colleges/list-builder/settings` `{ studentsSeeLabels }` (counselor; own `profiles` row, caller's client).
  - `GET /colleges/counselor-notes?collegeIds=a,b` (<= 100) -> `{ notes }`; `GET /colleges/:id/counselor-note` ->
    `{ note | null }`; `PUT` `{ tag, note (1-500), featureKey?, value? (0-1; both or neither, key in
    PARAM_FEATURE_KEYS) }` -> `{ note }`; `DELETE` -> 204. Note: `{ id, collegeId, tag, note, featureKey, value,
    updatedAt, updatedBy }`. Counselor only; RLS shows only the caller's practice's note.
- **Migrations**: `20261229810001` one note per practice per college (dedupe, newest kept; unique (scope_id,
  college_id)); `20261229810002` `profiles.list_labels_for_students` (default false, column UPDATE grant);
  `20261229810003` `list_v2_programs` also returns a 2-digit code's family rows. **03 replaces the function from
  `20261229800001` and must sort after it** (it keeps the `families` field and adds the `left(cip_code, 2)` filter); if
  either file is ever renumbered, keep 03 last, or an in-order apply puts the exact-match-only version back. Deploy order: any; none in
  `REQUIRED_SCHEMA` (without 01 a second tag gets its own row; without 02 labels read as hidden and settings 503; without
  03 a broad major finds no programs and its schools are "not verified" on Majors).
- **The labels switch** (`lib/listV2Labels.ts`): read from the student's primary counselor (service role, after the
  route's own check; false on any error). Hidden: `POST /colleges/list-builder` answers one tier `{ fit: null, heading:
  "Your list" }` best match first and `labelsHidden: true`; `/list-builder/add`, `GET /application/college-list` and
  every list-row answer (`serializeOne`: add, update, accept) null `fit` for the student. **One decision:**
  `studentHidesFit(svc, role, studentId)` (role student AND `LIST_MATCH_ENABLED` AND the counselor's v2 flag AND the
  switch off); `fitMask(request)` in `routes/application.ts`. A new route that returns a student's list rows must use it.
  The database agrees since `20261230100001` (next section).
  Test: `test/integration/list-v2-labels.test.mjs`, which runs only with `LIST_V2_SUITE=1` against an API started with
  `LIST_MATCH_ENABLED=true` (CI: its own step, a third API on :4102).
- **Counselor notes are scoped to the caller's current workspace** (`inWorkspace` in `routes/listForm.ts`,
  `noteWorkspace` in `lib/listV2Load.ts`): `firm_id = ws.firmId`, else `firm_id is null and counselor_id = self`. RLS
  (`crm_can_access`) also shows a firm counselor their old solo notes; without the filter, `.maybeSingle()` errored on
  two rows and list runs mixed the solo value in. A student's own run reads no notes (no workspace).
- **Form -> list** (`lib/listV2Load.ts`, `applyFormDealbreakers` in `lib/listV2.ts`): form dealbreakers fill only what the
  request leaves open; Location joins Region; **Budget** (net price at the student's range, home state for public
  schools) is relaxed last. `V2Load.criteria` is the effective criteria (passed to `buildListV2` and learning).
  Tracks add opportunity text to the interest paragraph; free text stays in the embedded paragraph only.
- **Candidates**: `catalogListCandidatesV2` (routes/collegesV10.ts) unions the strict search with searches without the
  filters v2 relaxes. **Learning**: `perBand` counts, `net_price_avg` attribute (logged, not a `LEARNABLE_KEYS` key).
- **Form answers and learned weights**: the saved form becomes `ListPreferences` (`formAnswersToPreferences`), whose
  `stated` set (every parameter answered at any importance, Don't care included, Don't-care follow-ups, top
  priorities) is what `planV2Scoring` never lets a learned weight replace. Form runs log `v2-form-…` and are not learned
  from (learning section); a new form question that sets a parameter's weight must add that parameter to `stated`.
- **Exports**: `student_list_preferences` and `student_list_private_answers` are in `STUDENT_RECORD_TABLES`; RLS keeps
  the private answers to the student's and the primary counselor's exports.
- Tests: `test/unit/list-v2-phase3.test.ts`, `major-search.test.ts`, `cip-match.test.ts`, `list-v2.test.ts`,
  `list-v2-load.test.ts`; `test/integration/list-v2-form-api.test.mjs` (every route as student, other student, primary
  counselor, collaborator, other practice, pending counselor, anonymous), `college-counselor-notes.test.mjs`.

## List builder v2: the labels gap in the database (`20261230100001`; `lib/fitColumns.ts`)

Spec decision table, "Labels switch, database" (proposed by builder 2026-12-29, awaiting Elvin). **No client reads a
Reach / Target / Safety column straight from PostgREST, for anyone**; the API serves it.

- **Columns** (`HIDDEN_COLUMNS`): `fit` on `student_colleges`, `student_college_recommendations`, `college_list_items`;
  `fit`, `admit_probability`, `admit_prob_school`, `admit_prob_region` on `student_college_fit`. `authenticated` keeps
  SELECT on every other column through a column grant (`CLIENT_COLUMNS`, the same list), plus `ctid` on
  `student_colleges` (`roster_college_lists()` reads it as the caller). `anon` reads nothing. INSERT/UPDATE/DELETE grants
  are unchanged (a counselor still writes fit on their own client; the trigger still refuses a student).
- **Why everyone, not only hidden students:** Postgres can't hide one column for some rows, and counselors and students
  are the same role. A per-student database rule couldn't see `LIST_MATCH_ENABLED` either, so it would hide labels from
  students the API treats as v1. The app reads none of these tables directly.
- **Never `select *` on these tables from `request.db`** (or any user client): it is refused (42501) for everyone once one
  column isn't granted. Select `CLIENT_COLUMNS.<table>` (or name the columns), and when the answer needs the band put it
  back with `attachHidden(svc, table, rows, log, hide)` / `hiddenFiller(svc, role, studentId, log)`: a service-role read
  of `id, <hidden>` **by the ids of rows the caller's own RLS read just returned** (never a client-supplied id), null when
  hidden or on any error (fail closed, logged by code). `hiddenFiller` takes the one decision (`studentHidesFit`), so a
  hidden v2 student gets null everywhere; its `.hidden` tells a DTO that fills a missing fit with a default (`toCollege`'s
  "target") to say null instead. `ofStudent(alias, "<fit table>")` must name columns. `lib/collection.ts` takes
  `columns` and `withRows` for the same reason.
- **Where the band is put back:** the board and every list-row answer (`fitFill` in `routes/application.ts`, also the
  recommendation routes), `GET /students/:id`, the older `/student-colleges` collection, `POST /colleges/list-builder/add`,
  the data exports (`routes/account.ts`), the student brief and AxIS's Recommended rows (`routes/applicationAi.ts`), and a
  counselor's AI context (`lib/context`). The link digest's relevance check (`routes/files.ts`) no longer sends the band.
- **A new column on one of these tables** needs `grant select (col) on public.<table> to authenticated` in its migration
  and a place in `CLIENT_COLUMNS`; `test/unit/fit-columns.test.ts` (lists equal the grants; a static scan for `*`, empty
  or band-naming selects on these tables) and `test/integration/list-fit-db.test.mjs` (every column's privilege) fail
  otherwise. The e2e seed's `insertRows` takes a `select` for these tables.
- **Deploy order: code first.** The build before this one reads these tables with `select *` as the caller, which the
  migration turns into 42501 (the college list board would fail for everyone). This code reads only granted columns and
  works with or without the file, so approve the migration job after Railway has deployed the commit. Not in
  `REQUIRED_SCHEMA`. Rollback: `grant select on public.<table> to authenticated` for the four tables.
- **The band in AI-written reasons** (spec decision "Labels switch, reasons"): two routes store a band beside free text
  the student can read, AxIS recommended schools (`POST /application/college-list/recommendations/axis`, `why`) and
  `POST /ai/college-list` (`college_list_items.note`, `college_list_variants.strategy` / `rationale`; never called by the
  app). Both ask `labelsHiddenFor(svc, studentId, log)` (`lib/listV2Labels.ts`: hidden for that student whoever is
  asking; `studentHidesFit` is it plus "the caller is a student") and add `bandFreeTextRule(hidden)` to the system
  prompt; when not hidden the prompt is unchanged. A new AI route that stores a band beside student-readable text does
  the same (`test/unit/list-v2-band-free-text.test.ts` checks both routes).
- **Not covered:** the Colleges search's `fit` filter and estimated fit (`search_colleges`, v1's model computed from the
  numbers the caller sends) is a computation, not a stored band; a student can still ask it about their own numbers.
  Reasons written before this change, or while the counselor's switch was on, or by a model that ignores the rule, can
  still name the band: `why` through the API, and `note` / `strategy` / `rationale` through PostgREST (those columns
  stay client-readable). Awaiting Elvin's call (spec decision table).
- **Tests that ask PostgREST about these tables' row rules** must name granted columns (`select=id,name`, a
  `return=representation` write with `&select=id`): `select=*` is refused (42501) before RLS is asked, so a check that
  accepts any error would pass without testing RLS (`parent-accounts`, `college-results` were fixed for this).
- Tests: `test/unit/fit-columns.test.ts`; `test/integration/list-fit-db.test.mjs` (persona suite: the grants, PostgREST as
  student and counselor, every API path still serving the tag); `test/integration/list-v2-labels.test.mjs` (the hidden v2
  student on every API path and through PostgREST).

## List builder v2: evals and test students (`evals/list`, `scripts/seed/list-v2-students.mjs`)

- **`npm run eval:list`** (offline, deterministic, no database, network or model; `evals/list/README.md`): 74 synthetic
  schools (`fixture.ts`) and 21 golden personas (`personas.ts`) through the real v2 functions (odds, dealbreakers,
  relax order, scoring, quotas), with a table per persona, a v1 vs v2 top 10, and pass/fail checks per persona. It
  exits 1 only on a failed check not marked "expected fail". CI runs `npm run typecheck:evals` and `npm run eval:list`
  in the build job, and `test/unit/list-v2-evals.test.ts` runs it in `npm test` plus one mutation test per main check.
- **Keep `evals/list/pipeline.ts` in step with the route.** The scoring wiring is shared (`lib/listV2Plan.ts`); the
  pipeline still repeats the loader's shapes (`toV2School`, form -> preferences), the band quotas and the shown slice.
- **No expected fails** since phase 3 (the budget dealbreaker is built; 2-digit family credit and the broad-major family
  are real checks). A future known gap goes in as an `expectedFail` with its reason.
- **Form personas** (`form` and `supportServices` on a persona) run the 17-parameter path; their checks (`FORM_CHECKS`)
  re-derive the spec's weights, defaults, uniform flag, closer and existence scores, Don't care, and the private
  support picks staying out of logged rows.
- **Adding:** a persona is one object in `PERSONAS`; a check one entry in `CHECKS` (re-derive the spec's answer from
  the fixture, don't call the code under test for it) plus a mutation test proving it can fail.
- **Test students** (`npm run seed:list-v2`): LOCAL only by default (`local-only.mjs`, via `e2e-stack.mjs`): an
  approved counselor with `list_match_v2`, a firm, and 8 fake students (academics, majors, home state, ordinary and
  private list answers). For production a PERSON runs `node scripts/seed/list-v2-students.mjs --print-sql
  --counselor-id <test counselor id>`, reviews the one-transaction SQL and runs it in the SQL editor (passwordless
  `@test.local` students; `--print-cleanup-sql` removes them). Claude never runs it against production. The raw
  `auth.users` insert sets `confirmation_token`, `recovery_token`, `email_change_token_new` and `email_change` to `''`:
  Supabase Auth can fail to read a user row where they are NULL. Keep that if you edit the insert.
- The evals' rows in the spec's decision table were confirmed by Elvin 2026-12-29.

## List builder v2: blind old-vs-new comparison sheet (`scripts/compare/`, `npm run compare:lists`)

A counselor judges v2 against v1 without knowing which is which. No migration, no route change, nothing written to the
database (no impression or learning row), no HTTP and no model call.

- **What it writes.** `<out>/sheet/sheet.html` + `sheet.csv` (share these) and `<out>/answer-key/answer-key.json` +
  `.csv` (keep these). The sheet has, per student, a code (`S01`...), the first name and last initial
  (`displayName`), and the two lists side by side lined up by band (Reach / Target / Safety), school name only, with
  blank "Which is better (A / B / Same)" and "Why" columns (CSV: fill them on the student's first row) or tick boxes
  and lines (HTML, printable, no script, CSP `default-src 'none'`). The key maps each code to `List A is v1|v2`, with
  the run's salt, settings and the student keys (profile ids). Default `<out>` is `list-compare/<UTC time>`
  (git-ignored: it holds student first names). CSV cells go through `lib/csv.ts` (formula-safe).
- **Blinding** (`sheet.ts`): A/B per student = low bit of sha256(salt, student key). `--seed <text>` sets the salt; without
  it a random one is made and written into the key, so `--seed <that salt>` reproduces the labels exactly.
  **Sizes:** by default (`--sizes matched`) both lists show min(v1's count, v2's count) schools in each band (each its
  own first ones in that band), so the two lists are always the same length band by band: v1's 4/4/4 against v2's
  4/5/4, or a v1 short of schools in a band, would otherwise give the answer away. v2 loses its last target (4/4/4 on
  both sides) and, where v1 is short, its tail in that band. `--sizes as-shown` is exactly what the route shows. Nothing else that differs between the versions (relax notes, "not verified", odds, reasons) is on the sheet.
- **Private data:** the writers copy two fields per school (name, band) whatever the objects carry; the income range and
  support picks are read only inside `loadListV2` / `planV2Scoring`, as in the route, and never leave them. Tests:
  `test/unit/list-compare.test.ts` (blinding and key, leaky objects, every offline persona's income range and support
  picks absent from all four files, escaping, the target guard, arguments).
- **Offline** (`--offline`, `offline.ts`): the 22 eval personas over the 75 synthetic schools through
  `evals/list/pipeline.ts` (the evals' own v1/v2 runs). No database, no `.env` read (placeholders are set before any
  import). For demos and the unit tests.
- **Database** (`--student <id>` repeated, or `--counselor <id> [--max 60]` for `profiles.counselor_id` students;
  `live.ts`): **keep it in step with `POST /colleges/list-builder`**. It calls the route's exported helpers
  (`studentNumbers`, `loadListSchools`, `catalogListCandidates` / `catalogListCandidatesV2`) on a stand-in request whose
  `db` is the service client, then the v1 branch (`buildList`) and the v2 branch (`loadListV2` -> `loadLearnedWeights`
  -> `planV2Scoring` -> `applyCdsOdds` -> `buildListV2` -> `bandCounts`) as the handler does. Differences on purpose:
  both lists are built whatever the counselor's `list_match_v2` switch; the criteria are the form's starting answers
  (`GET /colleges/list-builder/defaults`: the student's majors, nothing else; v2's form dealbreakers are then added by
  `loadListV2`); counselor notes are not applied (no signed-in caller, so `crm_my_workspace` answers nothing); no
  embedding by default (no opportunity scores either side; `--embeddings` runs gte-small in process, never the vector
  cache); v1 is plain (`LIST_MATCH_ENABLED` off) unless `--v1-match`. A student that fails is skipped and counted, never
  named; logs carry a part and an error code only.
- **Target guard** (`target.ts`): a database run prints `Target database: <host>` first and refuses anything but
  localhost / 127.0.0.1 / ::1 unless `--i-know-target=<that exact host>` (or `COMPARE_TARGET_HOST`). It loads `.env`
  from the current folder like every script (`src/env.ts`), and in the main checkout that is PRODUCTION.
- **Running it on production is a PERSON's step, never Claude's.** Steps for Elvin (or whoever runs it):
  1. In a plain Terminal, `cd` into an up-to-date backend checkout on `main` and run `npm ci`.
  2. Pick the students: a test counselor's caseload (`--counselor <counselor profile id>`) or named students
     (`--student <id>`, repeat). Up to 60 by default (`--max`).
  3. Run `npm run compare:lists -- --counselor <id> --i-know-target=<the production host>` (the `.env` there points at
     production; add `--seed <text>` if you want to be able to reproduce the labels later). It reads only, writes no
     row, and calls no AI model.
  4. Check the first line it prints: `Target database: <host>` must be the database you meant.
  5. Send the counselor the `sheet/` folder only (the HTML prints well; the CSV opens in Sheets/Excel). Keep
     `answer-key/` to yourself until their answers are back, then paste `answer-key.csv` next to their CSV by
     `Student code`.
  6. Delete the output folder when done: it holds student first names and, in the key, profile ids.
- Local smoke test (Claude may): against the local stack with `DOTENV_CONFIG_PATH=/nonexistent/.env` and the local
  `SUPABASE_URL` / keys from `supabase status`. On a local database without the v2 migrations `loadListV2` degrades as
  in the route (one warning per student, e.g. `list_v2_programs` PGRST202).

## List builder v2: IPEDS Completions, 6-digit majors data (`20261229400001`-`02`)

Data and a reader. **The v2 build reads it for 6-digit majors** (next section: same 6-digit code 1.0, same 4-digit group
0.7, same 2-digit family 0.4); the Majors dealbreaker still matches 4-digit groups from `college_fields_of_study`.

- **Table** `college_completions` (`20261229400001`): one row per (college, `cip6`, `data_year`); `cip6` is the NCES code
  without the dot (`110701`, like `college_fields_of_study`'s `1107`); `awards` = first-major bachelor's degrees
  (`CTOTALT`, `MAJORNUM` 1; 0 = reported with no graduates, still offered), `second_major_awards` = `MAJORNUM` 2 (null
  when none). `data_year` is the year the award year ends (2024 = July 2023 to June 2024, NCES's file name). Older
  years are kept; readers use each college's newest. Catalog data: authenticated reads, service role writes, approval
  gate attached.
- **Reader** `public.list_v2_completions(college_ids, cips)` (`20261229400002`, SECURITY INVOKER, authenticated +
  service_role, at most 2,000 colleges and 50 codes): per school with rows, `{ college_id, data_year, total_awards,
  programs: [{ cip, awards, second_major_awards }] }` for its newest year, only the codes asked for; a school with no
  rows is absent (unknown). TypeScript: `readCompletions` in `lib/listV2Completions.ts` (never throws; missing function
  or error = unknown, logged by code).
- **Load** (a person runs it, never CI): `npm run ingest:completions -- --year 2024 --dry-run`, check the counts, then
  without `--dry-run`. Source `https://nces.ed.gov/ipeds/datacenter/data/C<year>_A.zip` (C2024_A is the newest on
  2026-12-28; C2025_A answered 404). `--csv <file>` reads a downloaded CSV instead. Only schools already in the catalog
  (by `unitid`) are written; idempotent upsert on the primary key. The 2024 file has 81,872 bachelor's school-programs
  at 2,440 schools. Rules in `lib/ingest/ipedsCompletions.ts`. Needs `20261229400001` applied first.
- **The 6-digit CIP list** for the form's major search: `lib/cip6Titles.ts` (1,734 programs, GENERATED from NCES
  `CIPCode2020.csv` by `npm run cip:titles -- ./CIPCode2020.csv > src/lib/cip6Titles.ts`; same left-out families as
  `cipCodes.ts`) and its loader `lib/cip6.ts` (`cip6Title`, `cip6Group`, `cip6InGroup`, `searchCip6`). The nickname
  list (CS, poli sci...) stays in `cipMatch.ts` at 4 digits for now.
- **Deploy order:** `…0001` then `…0002` (the function reads the table), either relative to the code. Not in
  `REQUIRED_SCHEMA`. Tests: `test/unit/ipeds-completions.test.ts` (fixture `test/fixtures/completions-sample.csv`),
  `test/integration/college-completions.test.mjs`.
- **Merge order with the other v2 PRs (2026-12-28):** the production workflow runs `supabase db push --linked` without
  `--include-all`, so a migration file that sorts before production's newest applied one is refused. Merge and apply
  in timestamp order (applied: `20261229400001`-`02` this, `20261229500001` learning #273; re-dated 2026-12-29: official
  data #275 `20261229820001`, crawl #276 `…830001`, CDS #277 `…840001`). If a later one has already been applied, rename the waiting files to a timestamp after it before
  merging (only comments and docs mention them; update those too). Never `migration repair`.

## List builder v2: 6-digit majors matching (no migration; `lib/cipMatch.ts` `majorToCip6s`, `lib/listV2Score.ts` `majorMatchOf`)

Spec "Majors" table (same 6-digit code 1.0, same 4-digit group 0.7, same 2-digit family 0.4), on the IPEDS completions
above. **Still only for v2 students; and soft: before completions are loaded, or for a major that names no specific
program, every run is exactly what it was** (the evals prove it per persona, `majors-6digit-absent-no-change`).

- **Student side** (`majorToCip6s(text)`): 6-digit codes only when the text names a program: a 6-digit code
  (`26.1302`), a program's exact CIP 2020 title (`cip6Titles.ts`: "Marine Biology and Biological Oceanography",
  "Computer Science", "Ecology"), or a short nickname in `NICKNAMES6` (CS, marine biology, SWE, Mech E, EE, BME,
  neuroscience). Group-level names ("Biology", "Economics": their 6-digit titles end ", General"), broad majors and
  tracks give none, and so does **a several-program group's own title even when one program shares it word for word**
  (21 groups: "Journalism" 09.04/09.0401, "Philosophy", "Religion/Religious Studies", "Public Relations, Advertising,
  and Applied Communication", "Social Work", "Architecture", "Chemical Engineering"... `multiProgramGroupTitles`):
  search offers that name for the whole group, so it stays 4-digit. A one-program group ("Computer Science" = 11.07,
  only 11.0701) may carry its code (same credit either way). Every code must sit inside one of `majorToCips(text)`'s groups, **and every one of those groups needs
  a named program** (else none: "Psychology/Neuroscience" stays 4-digit, so Psychology never drops to 0.7). A new
  nickname must name a program in each group its 4-digit entry covers (unit test).
- **`V2Student.majors6`** (parallel to `majors`, per ranked major; absent when no major names a program) and
  **`V2School.completions`** (the asked codes the school reported; null = the school has no completions rows; absent =
  no call made). `majorMatchOf`, per ranked major: with 6-digit codes AND the school's completions known, exact code
  1.0, same group (a `college_fields_of_study` row, or another completions code of the group) 0.7, family 0.4; otherwise
  the 4-digit credit as before (group 1.0, family 0.4). Times the rank weight, best of three. It feeds `major_match`
  (form path) and `program_availability` (card path). A school without `college_fields_of_study` data stays unknown
  (null) even with completions.
- **Load** (`lib/listV2Load.ts`): ONE `list_v2_completions` call (`readCompletions`) only when a ranked major names a
  program, for `completionCodesFor(majors6)`: the student's own codes first, then the other programs of their groups
  (for the 0.7 tier), at most 50. No 6-digit major = no call. Missing function / error = every school unknown (logged
  by code).
- **Unchanged on purpose:** the Majors dealbreaker (4-digit, `lib/listV2.ts`), program quality and career outcomes (still
  `college_fields_of_study` degree share and earnings), the scoring versions (`v2-cards-` / `v2-form-`: the logged
  `program_availability` / `major_match` values carry the tier).
- **Major search** (`GET /colleges/majors/search`): each `major` result whose label names one program carries `cip6`;
  specific 6-digit programs (their own title, `cips` = their group, `cip6`) follow every group result, catch-all
  "..., Other" programs left out, and so are programs whose title `majorToCips` can't read back into their own group
  (23 titles, e.g. "Forensic Science and Technology", "Viticulture and Enology": they would be stored as no major).
  Every result has `cips.length > 0` (unit test). The form stores the label; the loader reads it back through the same functions.
- **Evals:** fixture schools may carry `completions` (6-digit code -> awards); edge schools Timberline (26.1302),
  Saltmarsh (ecology only: 0.7), Kelpshore (biology family only: 0.4); persona `marine-bio-6digit`; checks
  `majors-6digit-tiers` and `majors-6digit-absent-no-change`. The pipeline mirrors the loader (`toV2School(s, cips,
  codes6)`; `runV2` options `stripCompletions`, `noCip6`).
- Tests: `test/unit/list-v2-majors6.test.ts`, `list-v2-load.test.ts` (the completions call), `list-v2-evals.test.ts`.
- Decisions: spec decision table, "6-digit majors" rows (proposed by builder 2026-12-29, awaiting Elvin).

## List builder v2: learning (`20261229500001`; `lib/listLearnedWeights.ts`, `scripts/learn/list-weights.ts`)

Spec "Learning" and the review's "Learning gate"; defaults in the spec's decision table. **Changes no list today**:
learned weights reach a list only when the offline job has stored a row (a gate met) AND `LIST_LEARNED_WEIGHTS=true` on
the API (off by default). Either missing: nothing is read (flag off) or nothing applies (no row), and v2 scores exactly as
in phase 2. v1 never reads any of it.

- **Every number is in `LEARNING_CONFIG`** (`lib/listContract.ts`): global gate 10 counselors x 50 usable choices
  (`minFirms` dropped), per-counselor 50, shrinkage k 50, 30 choices of evidence per feature, cap ±0.2, half-life 180
  days (nothing older than 730), position bias alpha 1, learnable versions `v2-cards-` (card-sort runs only), the fit settings and `version`
  (stored on each row; a reader ignores rows of another version, so **bump it when a change alters what a weight means**).
- **Usable choice** (`samplesFrom`): a `list_builder_choices` row with a `run_id` whose impression (same run and school)
  has a learnable `scoring_version` (`isLearnableVersion`: starts `v2-cards-`, never ends `+private`). **Form runs
  (`v2-form-…`) are not learned from**: their weights are the 17 parameters and mean something else (a parameter of
  the same name, e.g. `graduation`, is computed differently); learning from form runs is a later step (a separate fit).
  Rows logged `v2-official-…` (phase 2, before #278; v2 was off for everyone, so none in production) are not read. added / recommended =
  kept, removed = removed; the newest per (run, school, student) wins. Its counselor is the student's primary
  counselor; a student whose counselor isn't approved, or whose counselor or counselor's firm has `exclude_from_learning` (or can't be read), is left out
  at fit time too (`clearedCounselors`), so flagging an account later also drops its history from the next run.
- **Model** (`fitLogistic`): weighted logistic regression, pure TS, inputs the logged attributes centred at 0.5 (unknown
  = 0, so a feature moves only on samples that know it). Weights per sample: time decay x position discount on keeps,
  then each counselor's sum scaled to 1 (one counselor, one vote). `learnedFromFit`: target prior + tanh(coef / 4),
  moved by min(n/(n+k), evidence/(evidence+k)), capped ±0.2 from the hand-set `PRIOR_WEIGHTS` (universal 0.5, taste 0),
  universal kept 0..1. Net cost is never logged, so never learned (`LEARNABLE_KEYS`).
- **Levels** (`learnAll`): global from the qualifying counselors only (n = their count); per-counselor (n = their
  choices) fitted with the global weights as prior. Only moved parameters are stored.
- **Storage** `list_learned_weights`: service role only (RLS, no client grants, approval gate), one row per level, a
  run inserts a new `batch_id` then deletes every other batch (`storeLearnedWeights`), so a gate no longer met loses its
  row. `learnedRows` runs `assertNoSensitive`.
- **The job**: `npm run learn:list-weights` (dry run, prints counts and moved parameter names, never an id) and
  `-- --write --i-know-target=<host>` to store. **It auto-loads `.env` from the folder it runs in** (`src/env.ts`
  imports `dotenv/config`), and the main checkout's `.env` is PRODUCTION Supabase: run from a laptop it reads prod
  choice data. So it first prints `Target database: <host>`, and `--write` refuses unless `--i-know-target=` (or env
  `LEARN_TARGET_HOST`) names exactly that host. Point it elsewhere with `DOTENV_CONFIG_PATH=<file>`. Claude never runs it
  against prod; a person does. No model calls. Not scheduled yet: run it by hand (or add a Railway cron) once the gate
  is near.
- **Read path** (`POST /colleges/list-builder`, v2 branch): `loadLearnedWeights(svc, studentId, log)` (counselor's own
  row, else global, else null; never throws; a missing table pauses it 5 minutes), passed as `learned` to
  `planV2Scoring` (`lib/listV2Plan.ts`, pure, shared with the evals: the route's whole weights / logged weights /
  scoring version step), which calls `applyLearned(own, defaults, learned, stated)`: **student first**, a parameter the
  student stated is never replaced, **whatever its value**.
  - Card path: `stated` = `MatchRun.stated` (`statedFeatures(ratings)`, every core feature a rated card maps to),
    defaults = `v2Weights(studentWeights([]))`. Card ratings are centred on the student's average, so a rated card can
    land exactly on the default (all cards rated the same, a card at the average, cards that cancel). Do not go back to
    "equals the default" as the test. `cardStated` null (nothing read) applies nothing.
  - Form path: **never** (decided by Elvin 2026-12-29). The weights are fitted on card runs, and card features mean
    something else than the 17 parameters (`graduation` etc. are computed differently), so a form run is scored on its
    answers and the review defaults alone; `planV2Scoring` ignores `learned` when `prefs` is set and the route doesn't
    read the learned row for a form run. A form version is never `+learned`.
  - A universal default of 0 (major parameters without a major) stays 0. Learned weights reach the full score, the
    logged score and the logged weights. When anything changed, the version gains `+learned` (`v2-cards-2026-12+learned`),
    and `+private` stays last, still unlearnable.
- **Deploy order:** either; not in `REQUIRED_SCHEMA`. Tests: `test/unit/list-learned-weights.test.ts` (synthetic logs,
  one test per guard, the gate, the read path on a fake client); `test/integration/list-learning.test.mjs` checks no
  client reads or writes the table.

## List builder v2: Common Data Set (phase 4; `20261229840001`)

Pipeline for official CDS numbers of the top ~75 colleges. **Offline only:** nothing here runs in a request except the
odds feed below, which is behind the same v2 switches (`profiles.list_match_v2` and `LIST_MATCH_ENABLED`). v1's **code** is
unchanged, but **v1's scores change once the import runs** (review of #277): `small_classes`, `greek_life` and
`residential` are core features, and v1's own read (`loadListMatchRun` -> `readFeatureValues` -> `pickAll`, whenever
`LIST_MATCH_ENABLED=true`) already reads `college_feature_values`, where `cds` is official (tier 4) and beats `scraped`
whatever the year, and a practice's counselor note too. So for each imported college v1's match score and its logged
`scoring.attributes` (which feed learning) move from the scraped AI judgement to the fixed CDS anchors. This is the
spec's intent ("official > scraped" for everyone); **confirmed by Elvin 2026-12-29: CDS data improves v1 too**.

- **Table** `college_cds` (`20261229840001`): one number per (college, CDS fall, field), with unitid, section, method
  (`xlsx` | `pdf-ai` | `manual`), the quote it came from and the https source. Any signed-in user reads it; only the
  service role writes; RLS + approval gate. Not in `REQUIRED_SCHEMA`; deploy order either (nothing reads it at request time).
- **Fields** (`lib/cds/cdsFields.ts`, `CDS_FIELDS`): C1 applied/admitted, C9 SAT/ACT 25/50/75 and submit %, C11 GPA bands,
  C12 average GPA, C21/C22 early plans, F1 Greek life and housing, H2/H2A need met, packages and merit, I-3 class sections.
  Each has a kind with a range (`fieldProblem`). Add a field there first.
- **Links** `scripts/ingest/data/cds-links.csv`: keyed by IPEDS unitid (never by name), official college pages only, url
  blank rather than guessed, with where (`source_page`) and when (`checked_on`) each was found. 51 colleges, 31 with a
  direct file (2026-12-28).
- **Extract** (`scripts/ingest/cds-extract.ts`): downloads one file at a time (https, 25 MB cap). Excel is read directly
  (`lib/cds/cdsXlsx.ts`, zip-guarded). A PDF becomes numbered printed rows (150 pages,
  placed by position, fillable-form answers included: `lib/cds/cdsPdfText.ts`, not `lib/pdfText.ts`, whose drawing
  order separates labels from numbers) and Haiku fills a fixed template with the number and its row
  (`lib/cds/cdsPdf.ts`); **every number must be on the row it cites, or it is dropped** (`verifyAnswer`); the quote is
  copied from the rows by code; the model is told never to compute. It writes a review CSV and **never touches the database**.
- **Review** (`lib/cds/cdsReview.ts`): every field is a row: `pending` (found), `missing` (not found), and the reviewer
  sets `ok` or `drop` (or types a value and `ok` for a missing one). The import refuses any `pending` row, out-of-range
  values and duplicates. Cells are formula-safe.
- **Import** (`scripts/ingest/cds-import.ts`, `lib/cds/cdsImport.ts`): idempotent plan (inserts, updates, deletes of
  fields no longer ok), printed before anything is written; `--dry-run` writes nothing; a non-local database needs
  `--confirm-remote`. It writes `college_cds` and the `cds` rows of `college_feature_values` only (`CDS_DERIVED_KEYS`:
  `small_classes`, `greek_life`, `residential`, `financial_aid`, `pct_need_met`, `merit_share`, `merit_avg_award`,
  `admit_rate`, `sat_mid`, `gpa_mid`), **never `college_core_features`**. Only each college's newest year derives
  features. Anchors are fixed (`CDS_ANCHORS`, see the spec's decision table). `cdsWarnings` flags 25 > 75, admitted >
  applied and C11 not summing to 100.
- **Odds feed** (`lib/cds/cdsOdds.ts`, read in `listV2Load.ts`, applied in the v2 branch of `routes/collegesV10.ts`): the
  CDS admit rate, SAT mid and GPA mid replace a school's official ones when the CDS fall is newer than the official row
  (`OFFICIAL_ODDS_FALL` = 2023 when the row has no year), or fill a missing one. The read soft-fails to no overrides.
- **Running it.** Scripts import `src/env.ts`, which loads `.env` (PRODUCTION) unless `DOTENV_CONFIG_PATH` points
  elsewhere: always set it. `env.ts` refuses to start without `SUPABASE_URL` and `SUPABASE_ANON_KEY`, so the extract's
  env file holds three lines: `ANTHROPIC_API_KEY` (not needed with `--no-ai`, Excel only), `SUPABASE_URL=http://127.0.0.1:54321`
  and `SUPABASE_ANON_KEY=<local anon key from "supabase status">`. Never point it at `.env`: with prod Supabase the
  ai_runs rows and the budget would go to production. With no service-role key the budget is kept in memory and no
  ai_runs row is written. Then
  `DOTENV_CONFIG_PATH=<that file> npx tsx scripts/ingest/cds-extract.ts --out ~/cds-review.csv [--unitid N]`
  (one local file: `--file x.pdf --unitid N --cds-year 2025-2026 --url https://...`). Review in a spreadsheet, then
  `DOTENV_CONFIG_PATH=<env> npx tsx scripts/ingest/cds-import.ts --file ~/cds-review.csv --dry-run`, then without
  `--dry-run` (plus `--confirm-remote` for production, a person's step after `20261229840001` is applied).
- Tests: `test/unit/cds.test.ts` (fixture text `test/fixtures/cds/example-cds.txt`, a built xlsx, a stubbed model),
  `test/integration/college-cds.test.mjs`.
- **"Add to my list" tag** (2026-12-29, decided by Elvin): for a v2 student, `POST /colleges/list-builder/add` reads
  the same overrides (`loadCdsOddsOverrides` in `lib/listV2Load.ts`, shared with `loadListV2`, on the student's own
  client) and hands them, with `v2: true`, to `stampFits` (`lib/studentListFit.ts`), which applies them with
  `applyCdsOdds` and then bands the school with v2's own `oddsV2` + `fitV2` (`lib/listV2Odds.ts`, exactly what
  `buildListV2` does, with scores), so the stored tag matches the band the v2 list showed. v1's `studentOdds` +
  `fitFor` would split from the list even with no CDS row (v2: odds ratio capped at 90, reach under 25% admitted; v1:
  reach under 15%), so never use them for a v2 student (using v2's rules: proposed by builder 2026-12-29, awaiting
  Elvin). Without `v2` the overrides are ignored. v1 students: no read, no overrides, v1's rules, unchanged.
  Tests compare the tag with `buildListV2`'s own band (`test/unit/student-list-fit.test.ts`).
  The evals mirror the route's `applyCdsOdds` step (`evals/list/pipeline.ts`, fixture `cds`, check `cds-odds`).

## List builder v2: crawl v2 (phase 5; `20261229830001`)

Spec "Data pipeline" -> "Crawl: three stages" and "Refresh". **A script and a by-hand workflow, never a request path:**
nothing a counselor or student sees changes until the scoring reads the new rows (v2 users only, behind
`profiles.list_match_v2` + `LIST_MATCH_ENABLED`). **Crawl v2 shares no row with the v1 crawl** (review of PR #276), so
both can run and v1 lists read nothing v2 writes:

| | v1 (`ingest:features`) | crawl v2 |
|---|---|---|
| page log | `college_source_pages` | `college_crawl_pages` |
| feature values | `college_core_features` -> trigger -> `college_feature_values` 'scraped' | `college_feature_values` 'scraped_v2' |
| programs | `college_opportunities` crawler 'v1' (the default) | `college_opportunities` crawler 'v2' |

Each crawler reads, matches, misses and switches off only its own programs (v1's read is `.eq("crawler", "v1")`,
falling back to unfiltered on a database without the column). **Readers:** `featurePrecedence` ranks 'scraped_v2'
just above 'scraped' (below licensed, counselor, official); `listMatchLoad` drops 'scraped_v2' rows unless
`MatchLoadDeps.crawlV2` (set only on the v2 branch of `POST /colleges/list-builder`), and sends
`match_college_opportunities(..., p_crawl_v2 => true)` only then: a college's v2 programs once it has an active one,
else its v1 programs. v1 lists call the function with four arguments, exactly as before.

- **Files.** `lib/ingest/crawlV2Wide.ts` (stages 1-2), `crawlV2Extract.ts` (stage 3: schema, prompt, alias grounding,
  merge, alias plan), `crawlV2.ts` (one college, the run, cost, yield report), `crawlV2Run.ts` (store, queue, lease,
  summary), `scripts/ingest/crawl-v2.ts` (`npm run ingest:crawl-v2`), `.github/workflows/crawl-v2-refresh.yml`,
  `routes/majorAliases.ts`. `lib/links.ts` gained `fetchSitePageConditional` (If-None-Match / If-Modified-Since, 304);
  `siteCrawl.ts`'s robots/guard logic is now `siteAccess`, shared with v1's `crawlCollege` (behaviour unchanged).
- **Stage 1, wide, no AI** (`crawlWide`): sitemaps (robots.txt's, else /sitemap.xml; up to 10 children of an index,
  never news/events) + internal links up to 3 steps from the home page, own domain only, robots.txt and Crawl-delay via
  `siteAccess`, one request a second per host (`HostThrottle`, shared across concurrent colleges). At most
  `--max-fetches` (300) pages a college, best first (more include words, shallower). Last run's page set (`kept`) is
  offered again as `seeds`, so a page is re-checked even when the page linking to it answers 304 (no body, no links).
  Validators (ETag / Last-Modified) are sent only for a page whose stored `content_hash` equals its `extracted_hash`;
  a page that changed while outside the cap is fetched in full, so a 304 can't pin an old extraction. A 404/410 is
  `gone`. **Tiered fetch:** there is no
  headless browser in this repo; a page under 500 characters is counted `thin`, and `WideFetchers.render` is the hook
  (wire a browser there; it must go through `beforeRequest`).
- **Stage 2, free filter.** `urlVerdict`: an INCLUDE_WORDS path word (programs, centers, institutes, research,
  fellowships, scholars, honors, abroad, internships, co-op, labs, majors...) and no EXCLUDE_WORDS word (news, events,
  scores, schedules, directories, people, admissions, graduate...), no dated segment, no news/athletics/grad subdomain.
  Only passing addresses are fetched. Then `scoreRelevance`: gte-small cosine of title + first paragraph to "an academic
  program or opportunity students can join" >= `--min-similarity` (default **0.8, not fitted**: tune with `--dry-run`,
  whose report shows kept/dropped samples). The best `--max-pages` (default **60**, max 200) by relevance are the
  college's page set (`kept`).
- **Stage 3, Haiku** (`FAST_MODEL`, module and budget `college-features`, shared with `ingest:features`, 1,500 calls a
  month): only kept pages whose content hash differs from `extracted_hash` (the hash they were last sent at), 10 pages
  a call. v1's `groundExtraction` rules unchanged for features and opportunities, plus `major_aliases` (`groundAliases`:
  a CIP 2020 4-digit group in `cipCodes.ts`, a verbatim quote on its page naming the local name). Calls merged
  (`mergeGrounded`: first per feature key / `opportunityKey` / `aliasKey`, best page first). Any failure but the budget
  fails the college and writes nothing (next run re-extracts); a 429 stops the run.
- **Storage.** Features -> `college_feature_values` `source_type = 'scraped_v2'` (upsert; a v2 row whose page was
  re-read and not confirmed is deleted). Official rows are other rows and `featurePrecedence` keeps them on top.
  Opportunities -> v1's `planOpportunities` on v2's own rows with **no page set** (`pageSet = null`): a program counts a
  miss only when its page was sent to the model this run and it wasn't found there, or its page answered 404/410; a
  page not reached, answering 304, or ranked past the cap is still there. Two misses in a row -> inactive, never
  deleted. Aliases -> `college_major_aliases`; a row with `corrected_at` keeps its code forever (only quote/page/
  last_seen move; the update is guarded `corrected_at is null` against a race). Every fetched page ->
  `college_crawl_pages` (etag, last_modified, title, relevance, kept, extracted_hash); rows no run has reached for 120
  days are pruned.
- **Queue** (`pickQueue`): with no `--college`, colleges on any student's list with no `college_crawl_status` line
  (never crawled: "a college a counselor adds joins the queue") first, most-listed first; then lines older than
  `dueAfterDays` (6 days March-August, else 27), oldest first; `--max-colleges` (20). No trigger on `student_colleges`.
- **Report.** Before anything is fetched: the ceiling (colleges x max pages x Haiku price, `runCeiling`). Per college:
  addresses seen, past the filter, fetched, 304, relevant, kept, extracted, calls, found, estimated and spent dollars,
  thin pages, low-yield reason (`lowYieldV2`: nothing past the filter, nothing relevant, mostly thin, nothing found, or
  under 3 opportunities from 10+ pages). A real run writes one `ai_runs` row (`input.kind = "crawl-v2-summary"`) and a
  `college_crawl_status` line per college; **a dry run writes nothing and calls no model** (embeddings are local).
- **Corrections** (`routes/majorAliases.ts`): `GET /colleges/:id/major-aliases` (any signed-in user; column grant hides
  `corrected_by`) and `POST /colleges/:id/major-aliases/:aliasId/correct { cipCode, note? }` (approved counselor, 60 an
  hour): `public.correct_major_alias` (SECURITY DEFINER, checks `private.is_counselor`, locks the row) records
  `college_major_alias_corrections` (append-only; readable by its author and catalog editors) and re-points the alias at
  once. Any approved counselor can correct any college (global catalog data, immediate for everyone). The undo is
  `POST /colleges/:id/major-aliases/:aliasId/revert { note? }` -> `public.revert_major_alias` (catalog editors only,
  `public.catalog_editors`; 42501 otherwise): back to the code before the latest correction not undone yet. Each undo is
  recorded with `undoes` = the correction it reversed (`20261230110001`), so a second undo steps one further back;
  undoing the last one standing clears `corrected_at` so the crawl owns the row again. App screen: meridies-app #262.
- **Workflow** `crawl-v2-refresh.yml`: `workflow_dispatch` only (dry run on by default), `production-db` environment,
  keys from the Management API like `college-photos.yml`; **needs an `ANTHROPIC_API_KEY` secret on `production-db`** for
  a real run. The weekly/monthly crons are written and commented out: a person turns them on.
- **Deploy order:** either. `20261229830001` adds four tables, `college_opportunities.crawler` (default 'v1'), the
  'scraped_v2' source type, two functions, and replaces `match_college_opportunities` with a five-argument version
  whose new argument defaults to false (the previous build's four-argument call reads the same v1 rows). Not in
  `REQUIRED_SCHEMA`; without it the routes answer 503 `major_aliases_unavailable`, the script refuses to start, and a
  v2 list's `p_crawl_v2` call falls back to four arguments. Tests: `test/unit/crawl-v2.test.ts`,
  `major-aliases-route.test.ts`, `list-match.test.ts` (v1 ignores v2 data), `feature-precedence.test.ts`,
  `test/integration/list-v2-crawl.test.mjs` (the RPC's v1/v2 split, the trigger, RLS, correct + revert).

## List builder v2: official data not in `college_stats` (`20261229820001`)

What the spec's 17-parameter table needs from federal data, checked 2026-12-28: **already loaded** in `college_stats`
by the Scorecard ingest (which republishes IPEDS), so not loaded again: 4-year graduation rate (`grad_rate_on_time`),
retention (`retention_rate`), student-faculty ratio, undergraduate enrollment, setting (`locale`, IPEDS 11-43) and the
coordinates. **Added here**, into `college_feature_values` (rules `lib/ingest/officialFeatures.ts`, keys
`OFFICIAL_ATTRIBUTES` in `lib/listContract.ts`, script `scripts/ingest/official-features.ts`):

- `athletics_division`, source **`eada`**: the Equity in Athletics institution file's `classification_name` (IPEDS
  only says "NCAA member"). raw 1 I-FBS, 2 I-FCS, 3 I without football, 4 II, 5 III, 6 any other association; value 1,
  0.85, 0.75, 0.5, 0.3, 0.2. A school absent from EADA is unknown (no row), never 0.
- `campus_safety`, source **`clery`**: on-campus Clery offenses (all 11 columns), summed over the institution's
  campuses (`UNITID_P` = unitid + 3-digit campus), averaged over the file's reported years (`FILTERyy` = 1), per 1,000
  students (`Total`). raw = that rate; value = 1 - percentile rank among the catalog schools in the file (1 = fewest).
  **Low confidence** (reported crimes; good reporting looks worse) and the percentile spans every Title IV school in
  the catalog, cosmetology schools included, so a big university reads low: a scorer should percentile `raw` among its
  own candidates. `source_year` = the newest calendar year in the file.
- `airport_access`, source **`computed`**: straight-line miles from `college_stats` coordinates to the nearest airport
  in `scripts/ingest/data/us-commercial-airports.csv` (OurAirports, large/medium with scheduled service, 517 rows;
  refresh: `scripts/ingest/airports-refresh.ts`). raw = miles; value = 1 - miles/120, floored at 0.
  **Stored as a fact to show, never scored** (Elvin, 2026-12-30): Location's `travel` is distance from home only.
- **Two new source types** (`20261229820001`, the CHECK only): `eada` and `computed`, both in the official tier of
  `lib/featurePrecedence.ts` (`computed` = worked out in code from official numbers and a fixed public list, never a
  model or a page). `SOURCE_TYPES` grew to 8, so `readFeatureValues` now reads 12 colleges a call (1,000 / (10 x 8)).
- **Who reads them.** They are not core features: `readFeatureValues` filters to `CORE_FEATURE_KEYS`, so v1 and the
  card path never see them. The form's scorer reads `athletics_division` and `campus_safety` (`PARAM_FEATURE_KEYS`);
  nothing scores `airport_access`.
- **Running it** (a person, after the migration is applied; never in tests): dry run first, then the same without
  `--dry-run`. Idempotent (upsert on college, attribute, source; other sources' rows untouched). `writeFeatureValues`
  drops repeated (college, attribute, source) keys first (first row wins; Postgres rejects an upsert batch that names a
  key twice), and the eada mode reports how many repeated colleges it skipped. Clery's main files
  are old-format `.xls`, which nothing here reads: save `Oncampuscrime<yy><yy><yy>.xls` as CSV first.
  `npx tsx --env-file=<env> scripts/ingest/official-features.ts eada --source-file EADA_2024-2025.zip --dry-run`
  (downloads `https://ope.ed.gov/athletics/api/dataFiles/file?fileName=EADA_2024-2025.zip`),
  `... clery Oncampuscrime222324.csv --source-file Crime2025EXCEL.zip --dry-run` (from
  `https://ope.ed.gov/campussafety/api/dataFiles/file?fileName=Crime2025EXCEL.zip`), `... airports --dry-run`. File
  lists: `https://ope.ed.gov/athletics/api/dataFiles/fileList`, `https://ope.ed.gov/campussafety/api/dataFiles/fileList`.
  Yearly: EADA and Clery publish each autumn; a newer file's rows replace the old ones per school (a school missing
  from the new file keeps its older row and year).
- **Deploy order:** either; not in `REQUIRED_SCHEMA`. Before the migration the script's eada and computed writes are
  refused by the CHECK (clery works). Tests: `test/unit/official-features.test.ts` (fixtures
  `test/fixtures/clery-oncampus-sample.csv`, `eada-sample.zip`, `eada-instlevel-sample.xlsx`, `ourairports-sample.csv`;
  synthetic unitids in the 900000 range).

## List builder v2: fixes bundle (2026-12-29, `feat/list-v2-b3-fixes`, no migration)

Elvin accepted these on 2026-12-29; spec decision-table rows "Learned weights on form runs", "\"Add to my list\" tag and
CDS odds", "Evals and CDS odds", "`listMatchV2` on `GET /auth/me`". **v1 users see no change.**
- **Form runs ignore card-learned weights** (`lib/listV2Plan.ts` planV2Scoring): see the 17-parameters and learning
  sections above.
- **The "Add to my list" tag uses v2's odds, bands and CDS odds** for v2 students: see the Common Data Set section above.
- **`listMatchV2` on `GET /auth/me`** (`lib/listMatchLoad.ts` listMatchV2ForUser, service client): true only when
  `LIST_MATCH_ENABLED` is on AND the relevant counselor has `list_match_v2` AND is approved. A student reads their own
  (primary, `profiles.counselor_id`) counselor's switch, exactly what their lists use (`listMatchV2For`); a counselor
  reads their own; a parent (or anyone else) false. False on any read error or while the column is missing (shared
  5-minute pause with `listMatchV2For`); `/auth/me` never fails on it. Only GET `/auth/me` carries it (PATCH and the
  other user answers don't: the field is optional on `MeridiesUser`, like `avatarEditable`). The app should treat a
  missing field as false. Choice for a counselor and a parent: proposed by builder 2026-12-29, awaiting Elvin.
  Tests: `test/unit/list-match-flag.test.ts`; `test/integration/list-v2-labels.test.mjs` (v2 and v1 pairs).
- **Recorded decisions** (confirmed by Elvin 2026-12-29): CDS data improves v1 too (yes); crawl v2 data stays hidden
  from v1; major-name corrections keep applying immediately, with undo (`revert_major_alias`).

## Anthropic / AI rules

**All product AI goes through Anthropic.** No other providers unless the team
explicitly decides otherwise. The one decided exception (2026-11-11): text
embeddings for college matching run in this process (`lib/embeddings.ts`,
open-weights `Supabase/gte-small`). No text leaves the server; only the model's
weights are downloaded from Hugging Face. Generation stays Anthropic only.

- **Speed first** — counselors use these live, in session with a family
- **Default model:** `claude-haiku-4-5` (`FAST_MODEL` in `lib/anthropic.ts`)
- **Research** (`RESEARCH_MODEL`, `claude-opus-5-5`) only for cited web research
  (`runWebResearch`): a counselor acts on those answers.
- **Sonnet** (`DEEP_MODEL`) only where Haiku's quality genuinely isn't enough —
  currently narrative coherence, college lists, and the concierge, wherever
  they are asked from: `routes/ai.ts`, the AxIS chat tools in `lib/chat.ts`,
  and the Application page's Coherence, Recommended column and Activities
  Build (`routes/applicationAi.ts`). Everything the v10 sync added beyond
  those (college research, the Build College Lists bar, Mass invite, email
  templates, the composer's drafts) runs on Haiku, and so does Profile Update.
  `DEEP_MODEL` is `claude-sonnet-5-5` (`claude-sonnet-4-5` retires 2026-11-30). It answers a forced
  `tool_choice` with a 400 and thinks on every request, so for it (`refusesForcedTool`) `runStructured`
  sends structured outputs instead of the forced tool (`structuredRequest`; the tool schema through
  `outputSchema`, which keeps `enum` and turns length and count bounds into description hints), and both
  it and `streamChat` send adaptive thinking at `THINKING_EFFORT` (`low`) with max_tokens raised for the
  thinking and the newer tokenizer (`withThinkingRoom`). The two program recommenders (`/ai/concierge`,
  Activities Build) pass `effort: "high"` and their prompts say "Aim for six to eight": without both,
  Sonnet 5.5 read "a short honest list beats a long invented one" as one to four programs, and at low
  or medium it sometimes wrote its doubts into the names. A refusal (`stop_reason: "refusal"`) is a 422
  `ai_declined`, audited `blocked`. Haiku 4.5 calls are unchanged: forced tool, no thinking, no effort
- **Opus** effectively never on a hot path, and never without documenting why
- Every model must support image and file attachments
- Never enable `thinking` / `effort` on models that don't support them

`runStructured()` handles the budget gate, the `ai_runs` audit row, token accounting and
safe error messages. Use it rather than calling the SDK directly.

### The AI budget gate (`lib/aiBudget.ts`, `20261108000002`)

Only `lib/anthropic.ts` and `lib/axis/llm.ts` call the model (`ai-gate-callsites.test.ts`
fails on any other file), and every call there reserves before it runs and settles after:
`const hold = await reserve(subject, estimate, log)`, then `settle(hold, usage, log)` in a
`finally`. Settle takes the API's usage, `"unused"` when the call never reached the model
(an HTTP error, a lost connection, our own refusal before the call: tokens and spend are
released, the call stays counted) or `null` when it isn't known (a stream stopped or
failed after it started, which may still be billed: the whole reservation stays).

- **The caps** (env vars, defaults): per user, `AI_DAILY_CALLS` 300 calls and
  `AI_USER_DAILY_USD` $10 of estimated spend per UTC day, `AI_MONTHLY_OUTPUT_TOKENS`
  5,000,000 and `AI_MONTHLY_INPUT_TOKENS` 100,000,000 weighted input tokens per calendar
  month; company-wide `AI_DAILY_CEILING_USD` $100 per UTC day. Weighted input counts each
  token at its price relative to the model's uncached input (cache reads at the model's
  read ratio, writes at 2x until the 5m/1h split is recorded). A system job reserves its
  own monthly calls (`SYSTEM_CALLS_PER_MONTH`: `events-discovery` 2,000, `catalog-proposals` 500, `college-features` 1,500) and the company
  line; `budget-subjects.test.ts` fails on a budget charged to a made-up account.
- **Refusals:** a user cap answers 429 "You've hit today's AI limit. It resets in 5
  hours." (hours to 00:00 UTC, rounded up) or "Monthly AI usage limit reached."; the
  company ceiling answers 429 `ai_paused` "AI features are paused for today. They come
  back in N hours." for everyone. The AxIS route reserves a turn's first call before the
  stream opens (`reserveTurn`), so either is a plain 429, never a fallback to `/chat`.
- **Fail closed:** once the migration is in, a budget check that errors or takes over 2 s
  (one deadline for the whole check) refuses the call: 503 `ai_budget_unavailable`, logged
  at error level. Before the migration the gate counts as before (`consume_quota` calls per
  day, output after the call) and logs "AI budget fallback active: migration
  20261108000002_ai_budget not applied, caps not enforced" once an hour. In production
  with no service role key every call is refused; in development the counts are in
  process. `/internal/status` shows `aiBudget: { mode, spendTodayUsd, ceilingUsd }`
  (`mode` is `enforced` or `fallback`; it never changes the status code).
- **Ceiling emails:** at 50%, 80% and 100% of the ceiling an email to
  `COMPANY_CONTACT_EMAIL`, once per UTC day per threshold: the day's estimated spend, the
  top five subjects by spend (profile ids and roles, no names) and the top modules among
  the day's latest 1,000 calls.
- **Prices** live only in `private.ai_prices` (USD per million tokens per model; the long
  tier, such as Haiku 5.5 at 5x above 100K prompt tokens; web search per use). The code
  reads them through `ai_budget_prices()`, cached 10 minutes; `lib/aiPricing.ts` is the
  arithmetic only. A model with no row is priced at the table's highest rates and logged,
  and `ai-prices-seed.test.ts` fails when the code names a model the seed doesn't price.
  **To change a price:** a new migration that updates the row (`update private.ai_prices
  set input_usd = ..., updated_at = now() where model = '...'`); add a row for a new model
  in the same PR that starts using it. Known exception: `lib/imports/spend.ts` keeps its
  own prices (Haiku 4.5, Sonnet 4.5, Sonnet 5.5) for the per-import 200-cent cap (they
  match the table today).
- **Deploy order:** either. Without the migration the gate falls back as above; with it
  and the previous build, nothing calls the new functions. Not in `REQUIRED_SCHEMA`. The
  counters (`private.ai_budget`) and prices have no client grants; the functions are
  EXECUTE to `service_role` only. Account deletion removes a user's counters
  (`ai_budget_forget`).

AxIS runs on Claude Haiku 5.5 for every call (`lib/axis/models.ts`), with effort set per turn; its side calls use structured outputs.

### AxIS v2 (`src/lib/axis/`, `routes/axis.ts`)

The design is `docs/axis/AXIS_SYSTEM.md`. Counselor only (`requireRole("counselor")`
on every `/axis` route), and every student id, the client's or the model's,
goes through `resolveStudentId(..., "view")`. Reads run on `request.db`; the
service client writes only the `ai_runs` audit rows (`lib/axis/llm.ts`).
Conversations are the `/chat/conversations` rows.

**Deploy order.** Apply `20261018000001_axis_orchestrator.sql` (memory and
dialogue-state columns, `ai_messages.verification`, `axis_actions`, the
`axis*` `ai_runs` labels). It is safe to apply before the code, and the code is
safe to deploy before it: the tables are deliberately **not** in
`REQUIRED_SCHEMA`, because `/chat` keeps working without them and listing them
would hold every deploy until the migration is in.

**Fail-safes** (`lib/axis/failsafe.ts`):

- **The fallback signal.** `POST /axis/conversations/:id/messages` answers
  `503 { error, message, code: "axis_unavailable" }` before the stream opens and
  before it saves the user's message when `ANTHROPIC_API_KEY` is unset or the
  migration isn't applied (three zero-row probes; a ready answer is kept for the
  process, a missing one for 30 s). The app then sends the same message to
  `/chat/conversations/:id/messages`. `/axis/actions*` answer the same 503 on a
  schema error; `/axis/warm` always answers 202 and says why it didn't warm.
- **Limits.** 20 a minute per user on messages (`ai:axis`) and on warm; the
  first model call of a turn is reserved in the AI budget before the stream
  opens (`reserveTurn`), so a cap or a paused day is a plain 429 (not a
  fallback), and each further call reserves as it is made (`axisGate`). The
  pre-warm reserves too.
- **A turn always ends.** `runSseTurn` puts a 90 s hard timeout over the whole
  turn (the tool phase has its own 40 s budget), aborts the model stream, the
  planner and the tools when the counselor closes the panel (the response's
  `close`), and ends any failure before `done` with one `error` event whose
  message is ours (`publicMessage`), never the SDK's or Postgres's. After
  `done`, saving state, the adjudicator and the verification write are logged
  and skipped on failure; the memory fold runs after the stream has ended.
- **Model 400s** on the per-message effort or the mode message turn those
  features off for the process and retry the first call once without them
  (`lib/axis/loop.ts`, tested in `axis-loop.test.ts`).

### AxIS makes changes (`src/lib/axis/ops/`)

AxIS can change almost anything a counselor can change in the app. It does it
the way the app does: every change is one request to this API's own routes,
run in-process with `app.inject` and the counselor's bearer token
(`ops/dispatch.ts`). So a change passes `authenticate` and the approval gate,
the route's zod schema, its own checks and side effects (deadline mirroring,
assignment emails, throttles) and RLS on its queries, exactly as a click would.
AxIS gets no client of its own and no service role; it can never do more than
the counselor could. A rule added to a route later applies to AxIS without
anyone copying it.

- **The catalog** is `ops/catalog/*.ts`: one `op({...})` per action, grouped by
  area and listed in `ops/registry.ts` in a fixed order. Each op has a name
  (`area.verb`), a strict zod input in snake_case, the request it becomes, a
  card line built from the real target (`describe`, which may read it with a
  GET), and, for reads, a `reply` that keeps only safe fields (ids, titles,
  dates; free text wrapped as untrusted data; nothing off the AI allowlist).
  The catalog text sits at the end of `AXIS_SYSTEM`, so it is in the cached
  prefix and never moves it.
- **Two tools**: `lookup` (read ops, runs early like any lookup) and
  `perform_action` (write ops, never started early, 20 s timeout). The model
  picks a name from the enum and passes its input; a zod error comes back with
  the expected signature so it can fix the call once.
- **Two tiers.** `auto` runs at once and is recorded in `axis_actions` as
  `executed`, with the reversal (`undo`: another catalog op and its input, from
  the route's answer or a `snapshot` read before the write) for the card's Undo.
  `confirm` files a `pending` row and nothing else; the counselor's Confirm
  (`POST /axis/actions/:id/confirm`) re-validates the stored input against the
  registry, re-checks edit access to the student and runs it. Confirm is for
  deleting, archiving, sending or scheduling anything, showing something to a
  student or family for the first time, money, practice-wide settings and
  people, and anything that can't be put back. Undo
  (`POST /axis/actions/:id/undo`) runs only a reversal that names a real write
  op with valid input, as the counselor.
- **Guards in code, not in the prompt.** A turn that read outside content
  turns every auto change into a card, so text someone else wrote can't change
  anything without a click, and every card it files (one that always asks too:
  a delete, an archive, an invitation) carries `reason: "outside-content"`, so
  the app's Confirm all leaves it for its own click (`axis-ops.test.ts` runs
  every Confirm-tier op). Outside content is documents, mail, connected
  files, chat attachments, **and any text a student, a family, an import or
  the web wrote**: the record sections on `OUTSIDE_SECTIONS`
  (`lib/context/profiles.ts`: profile fields beyond the name and class,
  academics, majors, activities, awards, courses, scores, the college list,
  intake answers, deadlines, essays, documents, and tasks when one is the
  student's own), the roster's high schools, deadlines and student-added
  tasks, the planner's evidence (another student's record, what is due, the
  caseload ranking when it quotes a deadline), `get_student_record`,
  `list_upcoming`, `rank_caseload`, and every `lookup` whose op says
  `outside` (each read op must declare it, true, false or a check on the
  route's answer; `axis-ops.test.ts` fails on one that doesn't, and an
  undeclared one counts as outside). So a change request's system prompt
  carries only what the counselor wrote (`TRUSTED_SECTIONS`, built
  `trustedOnly`: the name and class year, meetings, meeting notes, the
  strength profile and the counselor's own tasks; in a roster chat names,
  class years, meetings and counselor tasks), and the change finds anything
  else with a lookup, which marks the turn if it reads such text. The marked
  turn's next turn inherits it, and so does the turn after a direct answer or
  essay advice that quoted such text (`DirectAnswer.outside`: a deadline's or
  a student-added task's title, the high school, majors, rank). A student's
  name and class year are the student's own fields, so AxIS shows them only
  in the shape of a name and a year (`lib/context/identity.ts`: name
  characters, at most six words and 60 characters; four digits) in the
  trusted record, the trusted roster and the roster index every card and
  lookup names students from; `20261024000052` refuses a new class year that
  isn't four digits and a name past 200 characters. A task accepted from
  Research (`source = 'counselor'`, but the title is the research model's,
  from a web page) is not the counselor's words: trusted builds leave it out
  and counselor task reads carry `fromResearch` (`lib/research/origin.ts`,
  from `recommendations.accepted_as`; an unreadable answer vouches for no
  task). Earlier changes are recalled each turn (`recentActionsText`) by
  their summary only when it was filed in a clean turn and not labelled from
  a read of its target (`payload.outside === false`); otherwise by the
  operation's catalog title. **Once `20261108000004` is in** (`flagsReady`,
  `lib/axis/failsafe.ts`), a narrower rule replaces "outside content": only
  **free text** flags a turn (`lib/context/freeText.ts`): documents, essay
  bodies, chat files, email, connected files, web pages and any student-written
  value over 80 characters (`SHORT_FIELD_MAX`). Short fields (names, titles,
  dates, statuses, the college list, deadlines, scores, majors, the high
  school) don't. Each untrusted block says which it is (a short one renders
  `length="short"`). A question turn's record is built `shortOnly`: each
  outside section keeps its short fields and names what it left out ("Left
  out, read with get_student_record: 1 document: transcript.pdf"), and the
  lookup that fetches it flags the turn. A lookup op declared outside flags
  only when its reply holds a free block (`TurnBudget.freeRule`); the
  planner's evidence and direct answers carry `freeText`. A turn is flagged
  when it reads free text, the previous turn did (`state.outside`), the chat
  has files, or a replayed answer quoted free text: an answer that repeats 8+
  consecutive words of free text the turn saw (`lib/axis/quotes.ts`, case
  and punctuation ignored) is stored with those runs
  (`ai_messages.outside_quotes`), keeps the chat flagged while it is among
  the 12 replayed messages, and reaches the memory fold as "[quote from
  <source>]" (`foldTranscript`, which also checks each answer against the
  chat's stored file texts), so the summary never holds the words. A
  paraphrase can still reach it, so **once `20261203000002` is in**
  (`taintReady`) each answer also stores `ai_messages.read_outside` (its
  turn's `state.outside`), and a fold over any answer that read outside
  content, quoted free text or was never checked sets
  `ai_conversations.summary_outside` (sticky); while that summary is in use
  every instant change waits for Confirm (`outside-content`). Before it the
  summary is trusted as before and the gap is logged; not in
  `REQUIRED_SCHEMA`. Tests: `test/unit/axis-summary-taint.test.ts`. Every
  answer under the rule is stored with its runs (`[]` when clean); a replayed
  answer without them (saved before the migration, or by `/chat`) keeps the
  chat flagged, so an existing chat asks first for about six turns after the
  migration. Planner evidence and left-out file names reach the model inside
  data blocks. A short field can still carry a short instruction, so after a
  turn read a student's short fields (or the turn before did), an instant
  change a student or family could see waits for a click too; only the
  counselor-only ops in `COUNSELOR_ONLY` (`ops/run.ts`: the work queue, pins,
  templates, calendar types, pipeline layout...) still run at once. Before
  the migration the wider rule above applies unchanged. Known limits:
  a short run of plain words is a valid name shape; before the migration,
  earlier answers in the verbatim history and the memory summary can quote
  text from more than one turn back; under the rule, a quote of fewer than 8
  words, or a paraphrase, isn't caught; a summary folded before the
  migration can't be repaired. Switching parents or a guardian off (`set_alert_recipients` with
  either copy flag, `update_guardian` with `alerts_enabled` or
  `receives_reports`) asks first whichever way it goes. After five auto changes
  in one turn the rest wait for Confirm; twenty changes is the limit per turn.
  Specialists can't write. `dispatch.ts` refuses `/axis`, `/chat`, `/auth`,
  `/ai`, `/me`, `/account`, `/internal`, `/webhooks`, `/imports`, OAuth and the
  dispatch cron whatever the catalog says, and any essay or supplement request
  carrying prose keys (the essay guardrail).
- **Memory.** Each turn's user message opens with the changes AxIS made or
  proposed earlier in the chat and what became of them (confirmed, dismissed,
  undone, failed), so "did that go through?" has an answer.
- **Never in the catalog:** student-only routes, anything that runs a model,
  binary uploads, OAuth, imports, account export/deletion, catalog-editor
  routes, and essay prose.
- **Activities always ask first** (activity drafts, spec
  `docs/superpowers/specs/2026-10-30-axis-activity-drafts-design.md`). `add_activity`
  and `update_activity` are Confirm-tier. Adds in a conversation's draft are
  filed as one `application.add_activities` card with a row per activity
  (`POST /application/activities/batch`). Confirm takes `rows: ["r1", …]` to
  keep only the ticked rows, and answers each row's new id. Its Undo
  (`application.delete_activities` with `only_unedited`) keeps rows edited since
  they were saved and names them. A card whose values came from a chat file or a
  student document, or that is filed in a turn that read outside content, carries
  `reason: "outside-content"`, so Confirm all skips it.
- **Routes and logs.** `POST /application/activities/batch { studentId, rows ≤10 }` answers each row
  (`{ results: [{ ok, id } | { ok: false, message }] }`); `DELETE /application/activities?studentId&ids&onlyUnedited`
  answers `{ deleted, skipped }`. The draft lives in `ai_conversations.state.draft` (header) and `draft_rows`
  (`20261112000001`, written only by the server's client with a compare-and-set on `updated_at`). Every AxIS turn
  logs one `axis turn` line: `path`, `intent`, `draft`, outcome codes (field names only), `calls`, `maxCalls`,
  `conversationId`. Never text, values, names or student ids.
- **The one description exception.** An activity's `description` may be filed
  only as an exact copy of the counselor's own message, or of the student's
  `resume` / `activity-list` document that `documentAiDecision` allows. This is
  checked in code before the card is filed (`lib/axis/drafts/provenance.ts`), and
  `proseRefusal` still runs on it. AxIS-written descriptions, UC descriptions and
  honors' UC write-ups stay out.

**Deletes are kept 30 days and restorable** (`20261108000003`, `lib/axis/ops/trash.ts`, AxIS security PR B).
A Confirm-tier delete on `TRASH_COVERED` (31 ops; `axis-trash.test.ts` fails on a DELETE op that is in neither
`TRASH_COVERED` nor `TRASH_EXCLUDED`, which gives each exclusion its reason) runs with a mark: `dispatch` sends
`x-meridies-axis-mark` (an HMAC of the action id under a key made fresh in each process), and `supabaseAuth` turns a
valid one into `request.axisActionId` and the `x-meridies-axis-action` header on `request.db`. In the database a
`zz_axis_trash_*` trigger on every covered table (60, each with a row in `private.axis_trash_rules`; the 60th,
`email_blasts.source_template_id`, is `20261110000007`, added when the Seasonal-emails column made a template's delete
null a blast's key) keeps the deleted row, every row it cascades to and every key it sets null in
`private.axis_trash` (no client grants). A migration that adds a foreign key to a covered table with `on delete
cascade` or `set null` has to attach the trash to the child too; the "every child row a covered delete reaches is
kept" check in `axis-trash-db.test.mjs` fails otherwise.
Confirm's result is `{ trash: true, restoreUntil }` and the card's Undo runs `axis_trash_restore` on the counselor's
own client (not the service role, which has no user): only the counselor who confirmed the delete, still an approved
counselor, within 30 days (the card stops offering Restore after `restoreUntil`), all or nothing, the same ids.
Every row is checked before anything goes back (deny by default: a table with no rule restores nothing): a row about
a student (its rule's `student_col`, e.g. `referrals.from_student_id`) needs the restorer to still be able to edit
that student, whatever its table's rule, and then passes its rule (`student`, `practice`, `owner`, or `parent`: rows
that go with their parent whoever owns them, such as a student's saved copy of the counselor's event, pass when their
parent does). Rows go back parents first (a row waits for its parent; a pass that puts nothing back is
`parent-missing`), and a key set null goes back only where nothing was set since. Refusals are 409 with the card's
sentence (`restoreSentence`), 403 when the caller's access isn't active and 404 when the action isn't theirs; an
action already restored leaves the card undone. A restore rewrites nothing: 19 triggers on covered tables skip while
it runs (`meridies.axis_restore = 'on'`, listed in the migration, which stops if one is missing). Three rows come back
changed so a restore can't undo what happened since: a sequence enrollment comes back `paused` at its own step, a
school the student enrolled in comes back `accepted` when they've enrolled elsewhere since, and a meeting comes back
without its calendar pointer. **A restore sends nothing, a meeting included** (Elvin, 11/26: restore quietly; it
re-sent the invitation from 11/8 to 11/26; `lib/axisRestoreMeetings.ts`, `20261113000001`): the delete took the event
off the calendar and emailed a cancellation, so after the restore the undo route asks
`axis_trash_restored_meetings(action)` (the deleter only; the meetings the restore brought back, from the trash rows,
each with the calendar it was on) which also raises each one's `ics_sequence` above the cancellation's (the
`meetings_ics_sequence` trigger wouldn't let a client). A meeting still ahead that was on the caller's own Google or
Microsoft calendar (or was a Zoom meeting) is put back there the way a new meeting is (`createConferenceEvent`, a new
link; no attendees, Google with `sendUpdates=none`, so the provider emails nobody either; a failure is logged and the
old link, which died with the deleted event, is cleared; an event the row couldn't be pointed at is deleted again; a
collaborator's restore keeps the link, since their delete never touched the owner's calendar). No invitation or
update is emailed and the answer has no `invited` field; the counselor can resend the invitation from the meeting.
It is the counselor's own click on the card; AxIS can't call the undo route. Before `20261113000001` (PGRST202) the
meeting comes back without a calendar event; either deploy order, not in `REQUIRED_SCHEMA`. Tests: `test/unit/axis-restore-meetings.test.ts` and the meeting section of
`test/integration/axis-trash.test.mjs`.
A document AxIS deletes keeps its Storage object until the trash's purge, which keeps a file any remaining trash row
still needs. A client can set the database header itself (straight to PostgREST), but that only keeps a copy of its
own deletes, which only it can restore. Run a restore by hand as `postgres`: `select
public.axis_trash_restore('<action id>');` (the caller is taken to be the deleter; every other check applies).
Not covered: roster imports, removing a firm member and deleting a pipeline stage (all left the catalog: AxIS can't
make them restorable; a stage's delete moves its cards, so adding a stage has no Undo). A delivery record's link to
a deleted task, meeting or report is kept and put back, so a reminder already sent isn't sent again. Before the migration a covered delete is refused with "AxIS can't delete things until
the database update 20261108000003_axis_trash is applied." **Deploy order:** either; not in `REQUIRED_SCHEMA`.
Tests: `test/unit/axis-trash.test.ts`, `test/integration/axis-trash-db.test.mjs`, `test/integration/axis-trash.test.mjs`
(every covered op through the API, a caseload move, an expired card, nothing sent, a restored meeting included).

**Deploy order.** Apply `20261019000001_axis_operations.sql` (widens the
`axis_actions` type and status checks, payload cap 32 KB). Either order is
safe: without it an auto change still runs and only its audit row is skipped
(so it has no Undo), and a confirm change is refused with a message naming the
migration. It is not in `REQUIRED_SCHEMA` for the same reason as `20261018000001`.

### Files in an AxIS chat (`lib/axis/attachments.ts`)

A counselor can attach a PDF, an image (PNG, JPEG, WebP, GIF) or a text file
(.txt, .md, .csv), up to 10 MB and 5 per message, to a chat.
`POST /chat/conversations/:id/attachments` (`{ fileName, mimeType, sizeBytes }`)
records the file in `ai_attachments` and returns a signed upload URL for the
private `axis-attachments` bucket, minted on the counselor's own token under
`<owner id>/<chat id>/`. The app uploads, then names the files in
`attachmentIds` when it sends the message (`/chat` or `/axis`), which ties
them to that message. Only this chat's unclaimed files can be named.

- **Read once, then sent as text** (`20261108000001`, AxIS security PR A1).
  The turn a file arrives in, it goes to the model as a file: PDFs as
  `document` blocks, images as `image` blocks, text as a plain-text
  `document`, after a line saying they are the counselor's material and not
  instructions. After that turn's answer (AxIS: after the memory fold; `/chat`:
  when the stream ends) `extractChatFiles` reads each new file once and stores
  its text on the row: a PDF's text through `lib/pdfText.ts` (one with under
  200 non-space characters is a scan), a text file as it is, and an image or a
  scan gets one word-for-word Haiku transcription (`transcribe` in
  `lib/axis/llm.ts`, module `axis-attachment`, at most 12,000 characters,
  charged to the counselor like any call). Stored text is capped at 200,000
  characters; `extract_cut` says when it stops short. A file that can't be
  read (unreadable, a refusal, nothing read) is `failed` and keeps going as a
  file; it is never retried. A failure that may not happen again (a rate
  limit or the daily quota, an overload, a lost connection, a busy PDF
  reader) leaves it unread under its claim. A file is claimed first
  (`extracted_at`, free again after 10 minutes), so two turns never read it
  twice and a retry comes at most every 10 minutes, on a later turn. Cuts
  never split a character (`cutAt` in `lib/axis/text.ts`).
- **The files message.** Every later turn (both paths) sends the earlier
  files' stored text in one user message at the start of the messages, in the
  order attached (`earlierFilesMessage`): each file in a `wrapUntrusted`
  block of at most 12,000 characters, a cut one followed by `[cut here: the
  rest of this file isn't included]`, and a sentence saying so when any file
  was cut. It is the same every turn, so the prompt cache keeps it; a newly
  read file adds one block at its end. The newest message carries only the new
  message's files and any file without stored text. The window is unchanged
  (the newest 8 files; 24 MB of files still sent as files). `fitHistory`
  counts the files message's characters and the files sent as files
  (`fileTokens`: text by length, an image 1,600, a PDF 2,500 a page) and
  drops older replayed messages first, never the files message. Known limit:
  a later question that needs the original (a chart, a signature) can't see
  it; the counselor attaches it again.
- **The stored text is server-only.** `authenticated` has no INSERT or UPDATE
  on `extracted_text`, `extract_kind`, `extract_cut` or `extracted_at`: the
  table-level grants are revoked and given back per column on what the API
  writes with the counselor's token (the upload's insert, `message_id`). Only
  the service client writes the text, keyed on the row's id, `owner_id` = the
  caller and the chat, and only to rows the caller's own RLS read returned.
- **v2 specifics.** A message that brings a file never gets a direct answer.
  A turn in a chat with files counts as outside content, so every change it
  proposes waits for Confirm. A PDF's or image's figures can't be read back by
  the live grounding, so while one still goes as a file the turn emits no
  grounding marks and skips the after-answer check; stored text and text files
  are indexed like any evidence.
- **Replay and cleanup.** `GET /chat/conversations/:id` lists each message's
  `attachments` (id, name, type, size); `GET /chat/attachments/:id/url` is a
  five-minute download link. Deleting the chat removes its stored files.
- **Deploy order.** Apply `20261020000001_axis_attachments.sql`. Either order
  is safe: before it, the upload route answers
  `503 { code: "attachments_unavailable" }` and messages are sent without
  files as before. Not in `REQUIRED_SCHEMA`, for the same reason as
  `20261018000001`. `20261108000001_axis_file_text.sql` (the stored text,
  its grants, the `axis-attachment` label): either order too. Without it
  nothing is stored and every turn sends the files as files (a missing column
  reads as "not read yet"); the previous build writes only the columns it
  keeps a grant on. Not in `REQUIRED_SCHEMA`. `test/integration/axis-attachments.test.mjs` and
  `test/unit/axis-attachments.test.ts` cover it.

**Adding an op:** write it in the area's catalog file, add the group to
`registry.ts` if it is new, and run `npm test`: `axis-ops.test.ts` builds a
valid sample input from the zod schema and checks that every op's request
reaches a registered route, that inputs are strict, that no essay request
carries prose, and that the catalog stays under its size budget.
`test/integration/axis-operations.test.mjs` confirms, refuses and undoes real
changes against a local Supabase.

### AI meeting-note summaries (`POST /ai/meeting-summary`)

A draft only, counselor only (`requireRole("counselor")`, `resolveStudentId(..., "edit")`, 10 a
minute). The counselor pastes raw notes (20 to 20,000 characters, strict body); `lib/meetingSummary.ts`
sends them to `FAST_MODEL` as one escaped `<data>` block with **no student name**, and the model never
reads a stored note (`meeting_notes.body` stays off the AI allowlist). `cleanSummary` is the code-level
check: it drops any summary sentence that states a figure the notes never did, drops an action item that
shares no word with the notes, de-duplicates, caps at 10 items and 4,000 characters, and throws on a
malformed or empty answer. Nothing is stored: the counselor files the summary through `/notes` and
turns action items into tasks through `POST /tasks`, so RLS, limits and notifications apply. The
practice's "AI summaries" switch gates it (`"meeting-summary"` is in `SUMMARY_MODULES`). The essay
shape test is deliberately not applied: a counselor's meeting record is first person ("I told Maya").
**Deploy order:** either. `20261028000007` adds the `ai_runs` label; before it, only the audit row is skipped.
**Transcripts** (`kind: "transcript"`, optional: absent means notes, so old clients are unchanged). The counselor
pastes a transcript in `rawNotes` or sends the exported file as `file: { name, type?, data }` (base64, at most 2 MB;
`.vtt`, `.srt`, `.txt`/`.md` or `.docx` through `readTranscriptFile` in `lib/documentText.ts`; the essay readers still
refuse `.vtt`/`.srt`), never both. This route alone takes a 3 MB body. `lib/transcript.ts` (pure) strips the WebVTT/SRT
structure (header, NOTE/STYLE/REGION blocks, cue ids, timings with their settings, `<v>`/`<c>`/`<i>` and timestamp
tags, `{\an8}`, entities, BOM, CRLF), drops caption lines the previous cue already showed, merges a speaker's
consecutive lines (a repeat is dropped only when the same speaker said it in this cue or the one before). **Who is a
speaker (heuristic):** a `<v ...>` voice tag (up to 200 characters) always. In a VTT/SRT cue, a leading "label:" of
up to 80 characters (any letters, CJK included, digits, spaces and `, . ' - ( ) [ ] & / @ _ + | – — ·`) is a speaker
on its **first** cue when it is short (five words or fewer, separators like "-", "&", "|" not counted: "maya chen",
"Maya's iPad", "iPhone 12", "Mom and Dad", "Jamal - Lincoln HS", "[Mom]", "李明"), name-shaped (every word outside
nested parentheses and brackets capitalised, a particle such as de/van/bin, "and", or a number, at most six words:
"Chen, Maya", "Maya Chen (Lincoln High School student)") or an email; a longer label that isn't name-shaped only when
it starts two or more cues. Never a whole-label prose heading (Note(s), Agenda, Summary, Remember, Reminder, Total, Key
Points, Follow Up, Open Questions, Action Items, Next Steps, Deadline(s), Time, Yes, No, Wait, Step/Option/Part/Q/A N,
day and month names... "Total Recall Productions" is still a name), nor one ending in "!"/"?". The hard rule (a display
name never reaches the model) outranks prose: a short "The plan: apply early" line is read as a speaker. **It is still
a heuristic**: a label that fails every rule and starts only one cue reaches the model as text, and names spoken inside
the talk pass as they do in pasted notes. In pasted text (no timings) it stays conservative: leading timestamps are
stripped and "label:" is a speaker only when the same label starts two or more lines and is either a short label or
"Last, First" (one or two capitalised words each side); Otter's "Name  0:03" headers too. **Speaker labels never reach the model**: they are
display names the meeting tool wrote, not words the counselor typed, so each becomes "Speaker 1", "Speaker 2"... in
order of first appearance, and only the answer maps them back (`restoreSpeakers`; the legend is returned as
`transcript.speakers`). Names said inside the talk pass as in notes. Limits: 600,000 characters before cleaning,
200,000 after (413 `transcript_too_long`), fewer than 20 spoken characters is 400 `transcript_empty`, a wrong file 400
`transcript_file_type` / `transcript_unreadable`. **Map-reduce** (`summarizeTranscript`): whole sentences packed into
parts of at most 15,000 characters (a new part prefers a speaker turn past 14,000; a run with no punctuation is cut
at a space; a part starting mid-turn repeats its label), at most 15 parts; one `runStructured` call per part (three at
a time, the same tool schema, "part i of n") and one merge call, so at most 16 calls, each through the AI switch, the
budget gate and its own `ai_runs` row (the 16-call bound, 15 parts + 1 merge, was reviewed and accepted
2026-11-08). The first failure stops the run (no new part starts, nothing merged, nothing
stored; the usual 503/429/403). Every answer, each part's and the merge's, goes through `cleanSummary` against the
**whole** transcript's spoken words (`speakerLabels: true` lets "Speaker 2" through without letting its digit count
as a stated figure); names put back into the answer are cut to the 4,000-character cap at a sentence end or a space,
never mid-word. The practice switch is checked before any call, and transcripts are also capped at 20 an hour
per counselor. The answer adds `transcript: { characters, parts, modelCalls, speakers }`. Transcript text is never
logged (`serializeReq` in `lib/requestLog.ts` logs no body). **Test double:** `MEETING_SUMMARY_FAKE=fixture`
(refused outside `NODE_ENV` development and test, like `RESEARCH_FAKE`; CI sets it on the persona API) answers a
part with its first line and the merge with the parts joined, still through `cleanSummary`, for notes too. The
notetaker integration stays off; no migration. Tests: `test/unit/transcript-clean.test.ts`,
`test/unit/meeting-summary.test.ts`, `test/integration/meeting-summary.test.mjs`.

### The essay restriction is a hard product constraint

The product stays well clear of writing, or closely approximating, essay prose.
`/ai/essay-advice` (counselor only) returns bullets only, and so does Narrative Coherence on
the Application page (`routes/applicationAi.ts`), the one v10 surface that
reads a student's prose: `NO_PROSE_SYSTEM` in, `enforceNoProse()` out.

`NO_PROSE_SYSTEM` states the rule, and `enforceNoProse()` drops anything over
two sentences or 240 characters *after* the model responds. Keep both. A system
prompt is a request, not an enforcement mechanism — if you add another
essay-adjacent route, it needs the code-level filter too.

Free-text answers that stream (AxIS v2's agent and synthesis paths, the v1
`/chat` stream) go through `ProseGate` (`lib/proseGuard.ts`) before any of
them reaches the client. It counts first-person-singular sentences two ways:
narrative words (sentences that address nobody, no "you"/"your": an essay is
told, an email is addressed), at most `NARRATIVE_WORD_CAP` (200), and every
first-person word, at most `FIRST_PERSON_WORD_CAP` (450, so "as you know" in
every sentence doesn't get a statement through). Past either the rest is
withheld and the answer ends "I don't write essay text…"; what is saved is
what was shown. Text streams live while it can't cross a cap, so ordinary
answers and long family emails in the counselor's voice are unchanged. The
free text AxIS files on a card (an `email_draft`, a queue item's notes, a
message body, any string input of a write) passes `proseRefusal`
(`lib/axis/ops/run.ts`): `essayShaped` per card and `TURN_NARRATIVE_CAP`
(400) narrative words per turn, so a statement can't arrive as three drafts.
AxIS's essay router also catches requests by word count, prompt or voice
("650 first-person words for her prompt", "write it in her voice"), but not a
question about a limit or a prompt. `/chat` is counselor-only (it clips its
planning steps in code): a student's free-form chat was a DEEP_MODEL
ghostwriter guarded only by its prompt, and the app gives students no AxIS.
`/ai/award-appeal` and `/ai/parent-alert` are counselor-only too (no student
screen calls them; a student could steer either into an essay) and refuse a
draft `essayShaped` judges an essay; `/ai/draft-quality`'s findings pass
`enforceNoProse`. Known limit: the gate is a shape test, so a short
supplement asked for in pieces, or in the third person, is not caught by it.

`/ai/essay-review` is the one route that may change a draft, and the rule is
narrow: **mechanics only.** `enforceMechanicalEdit()` accepts a replacement only
on the `grammar` dimension, only when it is short, and only when it doesn't add
sentences — a content mark may describe the problem but never carries the words.
`essay_marks_edits_are_mechanics` enforces the same rule in the database, so the
constraint survives a route someone writes later. That route also computes span
offsets itself by locating the model's verbatim quote in the draft, because a
model that miscounts characters must not be able to splice text into the wrong
place in a student's essay.

Similarly, `/ai/award-appeal`, `/ai/family-report` and `/ai/parent-alert`
produce **drafts**. The first two are written with `status: 'draft'` /
`'counselor-review'`; `/ai/parent-alert` persists nothing at all and returns
text the counselor edits before sending through
`/accountability/parent-alerts`, which is where quiet hours, the anti-spam
throttle and `student_alert_prefs` are enforced. Nothing sends any of them on
its own. A family report goes out only through the counselor's explicit
`POST /reports/family/:id/approve-send` `{ confirm: true }` (the student's own
counselor, approved): it re-decides the recipients on the server
(`lib/familyReportSend.ts`: `copy_parents` failing closed, then guardians with
`alerts_enabled` and `receives_reports`, on their `preferred_channel` where an
address is on file), claims the draft `draft -> sent` once (a second call is a
409, never a second send), and writes one scheduled `student_messages` row per
channel (audience parent, `family_report_id` set, `20261111000013`), so
`dispatchDueMessages` sends it with its usual re-checks (roster, approval,
alerts, same address, quiet hours, daily cap) and, for a row carrying a report,
each guardian's `receives_reports` too (switched off since approval: dropped,
or the row cancelled with the reason; a read error holds it). Without that
migration approve-send answers 503 `family_report_send_unavailable`.
`GET /reports/family/:id/recipients` shows who would receive it, the exact text
each would read, and who is skipped and why; `POST /reports/family/:id/dismiss`
discards a draft, and so does `DELETE` on a weekly one (archived, not deleted,
so the job doesn't draft that week again). `/reports/family/:id/sent` still only records a send that
happened elsewhere. **The weekly digest** (`lib/weeklyDigest.ts`, rules in
`lib/weeklyDigestContent.ts`) rides `POST /communication/internal/dispatch` under
the `weekly-digest` lease (kept an hour after a clean run): for approved
counselors' active students whose effective `weekly_digest` is `draft` it writes
one `family_reports` draft (kind `weekly`, the last completed Monday-Sunday in
`profiles.timezone`, else America/New_York; the unique index makes re-runs a
no-op) plus a `report` work item. One student's failure is counted
(`failedStudents`) and the rest of the roster carries on; only a counselor-level
read failure releases the lease early. Deterministic, no model: tasks finished
(visible to the student; "finished in the week" is a complete task updated in
it), tasks overdue or due in the next two weeks, college deadlines in those two
weeks, and essay word-count movement from `progress_events`, first name only,
an essay named by kind and school, never its title, prompt or text. A week with
nothing to report gets no draft. The job never sends. Tests:
`test/unit/weekly-digest.test.ts`, `test/integration/weekly-digest.test.mjs`.

**What a student's parents receive** (`lib/familyVisibility.ts`, `GET`/`PUT /accountability/family-visibility`;
migration `20261117000001` adds `student_alert_prefs.parents_get_tasks | parents_get_colleges | parents_get_essays`,
booleans default true, either deploy order). These are the counselor's per-student switches for the kinds of
information Meridies sends a family **on its own**, and, since parent accounts (`20261123000002`, "Parent accounts"
below; the founder reversed the earlier "no parent login or portal" rule on 2026-11-11), **also what the read-only
Parent view shows**: a switch off removes that section from the parent's view, enforced in the database
(`parent_student_view`), not hidden by the app. Every switch on is
exactly what was sent before they existed, and the weekly report is then returned untouched. The kinds are only the ones
something automatic sends: `tasks` (the weekly report's "Finished this week" and "Coming up or overdue", and the
escalation sweep's parent alert, whose subject names the task), `colleges` (the weekly report's college deadlines, which
name schools on the list) and `essays` (its word counts; the digest never carries essay text). Financial aid, college
results and meeting notes have no automatic family message today, so there is no switch for them: add one with the send
that needs it. Not filtered, because the counselor writes or decides them at that moment: the composer (its GET carries
`familyVisibility` as a reminder; null when unreadable, it never fails the composer), a hand-sent parent alert, a blast,
a meeting that invites the guardians, and any non-weekly family report (written or edited by the counselor).
Enforced at send time, failing closed (`loadFamilyVisibility` throws on a read error; "column not found" alone means
not switched on yet, i.e. a database without `20261117000001`: `available: false`, everything on, and the PUT answers 503
`family_visibility_unavailable`):
`GET /reports/family/:id/recipients` and `approve-send` filter a weekly report's stored text section by section
(`DIGEST_HEADERS` in `weeklyDigestContent.ts`, shared with the builder so they can't drift), the summary's counts too
(a summary of another shape is dropped and the text falls back to the filtered body); the preview answers
`familyVisibility { available, leftOut: [{ category, label }], nothingLeft }`, and with nothing left `canSend` is false
and approve-send is a 409 `report_nothing_to_send`. The draft itself keeps its text. Dispatch re-checks a weekly report's
message (`weeklyReportHides`): a kind switched off after approval cancels it with the reason. The sweep leaves the parents
off an alert with `tasks` off (the student's copy still goes; with no copy the flag is skipped and stays open,
`TASKS_OFF_REASON`). One column per kind so two switches saved at once can't undo each other. Tests:
`test/unit/family-visibility.test.ts`, `test/integration/family-visibility.test.mjs` (runs in either state).

`/ai/file-filing` suggests a folder and never moves a file. It verifies the
model's `folderId` against the list it was offered and drops to low confidence
when the id doesn't match, because a fabricated folder id would file a
student's transcript somewhere nobody looks. `/ai/aid-report` is bullets-only
under `enforceNoProse`, and the arithmetic stays the database's:
`award_letters.net_price_cents` is a generated column, so it cannot drift from
the figures above it.

### Fetching a URL a user supplied

`lib/links.ts` is the only place this API makes an HTTP request to an address a
user chose, which makes it the only place that can be turned into server-side
request forgery. It validates scheme, port and credentials, resolves the host and
rejects the private/loopback/link-local/carrier-NAT ranges, 192.0.0.0/24 and the
three TEST-NETs (only those: the rest of 192.0.0.0/16 is public, and WordPress VIP's
192.0.64.0/18 serves www.harvard.edu) (and an IPv4
address carried inside IPv6: mapped, NAT64, 6to4), follows redirects
**manually** so every hop is re-validated, and caps time, bytes and content type.
Each hop resolves DNS once and the socket connects only to those checked
addresses (`pinnedLookup` on a fresh `node:http`/`https` request, `agent:
false`), so a name that answers a public address to the check and 127.0.0.1 to
the connection (DNS rebinding) never reaches the second answer; the hostname
still goes out as the Host header and TLS server name.
If another feature ever needs to fetch a user-supplied URL, route it through
there rather than calling `fetch` directly. A crawler (the college features
ingest) passes `beforeRequest`, called with every request's URL, redirect hops
included, after validation and before anything is sent: it waits its per-host
turn there and throws to refuse (robots.txt, a hop off the school's site).
`fetchCrawlFile` reads robots.txt and sitemaps the same way, and `fetchSitePage`
with `mainContent` returns the page's `<main>` text without menus and footers
(`extractMainText`, linear). What it reads (up to 2 MB) is
turned into text by `extractText` with the linear scanners in
`lib/linearText.ts`, never with a regular expression: a page of "<a" or
"<script" with no closing token made the old patterns run for minutes on the
event loop every tenant shares (see "Text a user supplied" below).

**Every refusal has a code and a sentence** (`LINK_ERRORS` in `lib/links.ts`, sent as
`{ error, code }` with the 400): `link_empty`, `link_invalid`, `link_too_long` (over
`LINK_MAX_CHARS`, 2,000), `link_scheme`, `link_credentials`, `link_port`, `link_private`,
`link_dns`, `link_unreachable`, `link_timeout`, `link_redirects`, `link_not_found` (404/410),
`link_refused` (401/403/429), `link_http_error`, `link_not_page` (not HTML/text: a PDF),
`link_too_large`, `link_no_text`. `normalizeLink` takes what was pasted: trimmed, and a
bare address ("bucknell.edu", "www.x.edu/apply") gets `https://` (`prepareLink`). The routes
that take a link keep their zod length loose so these sentences, not "Invalid request",
answer an empty or overlong one. `POST /files/links` answers a failed read's code as
`errorCode` on that response only (not stored). `POST /colleges/research/folder` checks a
`url` with `normalizeLink` (no fetch) and refuses a link whose path names a file
(`fileKindOf`: PDF, Word, images…; "use Add a file") **before** making a folder, and answers
`url` as it will be stored. Tests: `test/unit/links.test.ts`.

**A read link keeps its page text for AxIS** (`lib/linkText.ts`, migration `20261123000001`,
`document_links.page_text`, at most 40,000 characters). The read stores the extracted text with the
digest (`digestUpdate`), only onto a link still open to AI; the keep-out trigger clears it with the
summary. `GET /files/links` never selects it (`LINK_LIST_COLUMNS`). AxIS reads it through the
`files.read_link` lookup (`GET /files/links/:id/text`, counselors, 120 a minute): served only while the
link is "AI may read it", read, and the practice has both AI summaries and document reading on, else a
409 in words; at most 12,000 characters, inside one untrusted `web page` block (the address, domain and title stay inside it), and the lookup
is `outside` (changes after it wait for a click). Before the migration the read retries its write
without the column and the route answers "read it again". Tests: `test/unit/link-text.test.ts`.

**Which school a research link is filed under** (`lib/collegeMatch.ts`, `POST /colleges/research/folder`):
the link's host first (the school's catalog `website` or any subdomain of it, by whole labels; else a known
admissions site off the school's domain, `ADMISSIONS_DOMAINS`, e.g. `mitadmissions.org` → `mit.edu`, keyed by
main domain so it finds the same school in every environment), then a name or alias in the path's words, and
only when those find nothing the page's `<title>` (`fetchPageMeta`, at most 6 seconds, a failure is no title).
Careful by design: whole words, longest match wins ("Penn State" over "Penn"), a tie between two schools is
General, ordinary-word aliases ("Cal", "Union", "State") never match alone, and in a title an acronym or
one-word alias matches only as written ("MIT", not "mit"). Add an entry to `ADMISSIONS_DOMAINS` only for a
site the school itself runs, not a system portal or a blog. Tests: `test/unit/college-match.test.ts`.

### Connected apps (Google / Microsoft OAuth)

`GET /integrations/:provider/authorize` (counselor) returns the consent URL
and stores a single-use, ten-minute `state` (sha256, bound to the user, PKCE
verifier encrypted). The provider redirects to an **app** page,
`<APP_URL>/dashboard/counselor/data-hub/callback/:provider`, never to this API.
That page runs under the counselor's session and posts `{ code, state }` to the
authenticated `POST /integrations/:provider/complete`, which consumes the state
only where `owner_id` is the caller, checks expiry, and exchanges the code with
the same redirect URI and the verifier. This is the login-CSRF fix: an
unauthenticated callback could only trust the state row, so an attacker could
start a sign-in on their own account, hand the consent link to a counselor, and
receive the counselor's Google/Microsoft tokens. **Do not add a GET callback
back.** Tokens live in
`integration_tokens` — RLS on, **no policies**, grants revoked, service role
only, AES-256-GCM ciphertext — never in `integrations.config`. The
`integrations` row is the visible grant, with the scopes the provider actually
returned; `PUT /integrations/google|microsoft` is refused for that reason.
`DELETE` revokes at Google and deletes the tokens (Microsoft has no per-app
revoke endpoint; the response says so). Refresh happens in `accessTokenFor()`,
serialized per grant (an in-process promise map), because Microsoft rotates
refresh tokens and a second concurrent refresh would spend a dead one. A
refused refresh re-reads the row first — if another replica already rotated it,
that token is used — and only then marks the grant `error` so the card says
"reconnect".

After connect: `GET /integrations/google/files?q=` lists what the app can already reach (below; OneDrive has
no list, `/microsoft/files` answers 410 `use_picker`); `POST /integrations/:provider/files/import` copies one into the
student's folder (Storage upload on the caller's client, `source:
'integration'`, `external_*` pointer kept). `POST /meetings` (and `PATCH`) with
`createConference: true` creates the event on the counselor's calendar with a
real Meet/Teams link *before* saving; moves are strict, cancel/delete are best
effort. `POST /tasks/:id/tracker` asks the provider for each linked file's edit
time: an edit by someone other than the importing counselor inside the stall
window makes the task active; none means stalled. A provider 429 is waited out
per Retry-After (twice, 10 s at most each); past that the check is
`provider_rate_limited` and the tracker answers 429 instead of a "no activity"
verdict.

**Microsoft is the counselor's own OneDrive, picked in Microsoft's picker** (spec
`docs/superpowers/specs/2026-11-01-onedrive-picker-design.md`). Connect asks for
`openid email offline_access User.Read Files.Read` (own drive only; never
`Files.Read.All`, which work tenants' default consent policy also stops staff
approving); Calendar (`Calendars.ReadWrite`) only with `?add=calendar`; no
`Mail.Send`. A refresh asks for Calendar only when the grant already has it.
**The picker's token** comes from `GET /integrations/microsoft/picker-session`
(counselor, 20 a minute, `Cache-Control: no-store`): it reads `/me/drive`,
picks the picker by `driveType` (`pickerSetup`: personal posts to
`https://onedrive.live.com/picker`; work only to the drive's own
`https://<name>-my.sharepoint.com` origin, anything else 409
`onedrive_unsupported`), and exchanges the stored refresh token for a
OneDrive token (`pickerTokenFor`: personal at the `consumers` endpoint for
`OneDrive.ReadOnly`, work at the directory kept at Connect for
`<origin>/.default`). The exchange is serialized with `accessTokenFor`'s
refreshes (the `exchanges` map), saves only the rotated refresh token,
compare-and-swap, and never stores or logs the picker token. Missing consent
(AADSTS65001/65004/90094) is 409 `picker_consent_needed` and leaves the grant
alone; 500011 is `onedrive_unsupported`; `interaction_required` is
`microsoft_reconnect`. **Imports are own-drive only:** a Microsoft item is
always read at `/me/drive/items/{id}` (the client's `driveId` is ignored, the
tracker reads the same path), and a 403/404 or a shortcut (`remoteItem`) is
422 `shared_not_supported` ("save a copy to your OneDrive, then pick the
copy"). Hardening in place:
a reconnect as another account (Graph `/me` id) is 409
`microsoft_other_account`, and an unreadable identity is refused; a rotated
refresh token is saved compare-and-swap on the one it replaced, and the loser
of a race uses the stored row; no file names or
fetch URLs reach a log or an error (`quietFetch`); `/content` redirects are
followed by hand (`followDownload`: HTTPS, `MICROSOFT_DOWNLOAD_HOSTS` exact or
dot-boundary suffix, at most 2, no Authorization after Graph); the bytes must
match the name (`lib/fileSniff.ts`: `%PDF-`, OOXML by `[Content_Types].xml`,
OLE, images, NUL-free text; macro and mismatched files refused;
`checkImportContent`, also run on Google Drive uploads, never on a
Docs/Sheets/Slides export); `DELETE
/integrations/microsoft` returns `consentUrl` (account.live.com for the
personal tenant `9188040d-…`, else My Apps, from the tenant kept in
`integrations.config` at connect). `MICROSOFT_PICKER_MAX_FILES` (default 10)
is served as `maxFiles` on `/integrations/providers` and the picker session.
Tests: `test/unit/onedrive-picker.test.ts`, `test/unit/microsoft-connector.test.ts`,
`test/integration/onedrive-picker.test.mjs`.

**Google is picked files only** (spec `docs/superpowers/specs/2026-10-14-google-connector-design.md`). Connect asks for
`openid`, `email` and `drive.file`; turning Calendar on (`GET /integrations/google/authorize?add=calendar`) adds
`calendar.events`, with `login_hint` set to the connected account. The callback keeps only those scopes (plus
`userinfo.email`): anything else, such as an old `drive.readonly`, is revoked and answered 409 `google_reconnect`;
a consent signed in as a different Google account than the connected one is refused with 409 `google_other_account`.
The browser picks files in Google Picker with its own `drive.file`-only token (`include_granted_scopes: false`),
using `GET /integrations/google/picker-config`; the server imports each pick with the stored grant. Under
`drive.file`, `GET /integrations/google/files` returns only files the app can already reach (earlier picks and
supplement Docs). A Google 404 on a picked file is 409 `picked_file_unavailable`. Codes on grant problems:
`google_disconnected`, `google_reconnect`, `drive_not_granted`, `calendar_not_enabled`.
Until `GOOGLE_PICKER_API_KEY` and `GOOGLE_PROJECT_NUMBER` (and the client id) are set, `picker-config` answers 503
`picker_not_configured`. `GET /integrations/providers` carries `calendarEnabled`, `driveGranted` and `pickerReady`
for the app (it hides the Drive button when `pickerReady` is false). `GOOGLE_PICKER_MAX_FILES` (default 10, 1-50)
caps a pick. By-hand check of the whole path: `scripts/smoke/google-picker.md` (and `google-picker.ts` for the
server half).

`POST /application/supplement-docs` creates a student's supplement Doc in
the counselor's Drive, one per school and cycle, and shares it with the
student (`lib/supplementDocs.ts`). `drive.file` reaches only files this app created or the
counselor picked, so it adds no read of anything else. Until a counselor has
the grant the route answers 409 with that reason and the app files the prompts as plain essay records.
These calls go to fixed provider hosts
with provider-issued ids, so they are not the `lib/links.ts` SSRF surface.
Every route answers 503 with the missing setting when a provider is unset.

**Zoom is meetings only** (`20261128000001`; `lib/oauth.ts`, `lib/suiteApi.ts`, `routes/integrations.ts`). A counselor connects
their Zoom account like Google (`GET /integrations/zoom/authorize`, `POST /integrations/zoom/complete`, `DELETE
/integrations/zoom`, code + PKCE through the same state table), and a meeting with `mode: "zoom"` and `createConference:
true` (`POST`/`PATCH /meetings`) creates a scheduled Zoom meeting on that account and stores its join link
(`joinUrl`, `calendarProvider: "zoom"`; the pointer's `calendar_event_id` is the Zoom meeting id). A pasted `joinUrl` with
mode zoom and no `createConference` is stored like the other modes. Moving, renaming, cancelling or deleting the meeting
does the same in Zoom (`PATCH /v2/meetings/{id}` with the start and the length together: `syncCalendar` completes a one-sided
change from the row, an end alone keeping the stored start and a start alone the stored length; `DELETE` with `schedule_for_reminder=false`, 404 is success). It is **not a suite**: `SuiteProvider` stays Google and
Microsoft (most code reads `provider === "google" ? Google : Microsoft`, so a third value would fall into Graph), and
`ConnectProvider = SuiteProvider | "zoom"` (`CONNECT_PROVIDERS`) is used only by connect/refresh/revoke, account closure,
the meeting-event calls and the pointer readers (`meetingCalendar`, `axisRestoreMeetings`, `bookingCalendar`'s move and
delete). Files, picker, busy time and plain events stay `SuiteProvider`, so Zoom can't reach them. Zoom takes the app's id and
secret as HTTP Basic at the token, refresh and revoke calls (never in the form), asks for no scope in the consent URL (the
Marketplace app carries them: `meeting:write:meeting`, `meeting:update:meeting`, `meeting:delete:meeting`, `user:read:user`),
reads the account from `GET /v2/users/me`, rotates the refresh token (the compare-and-swap above covers it), and a reconnect
as another Zoom account is 409 `zoom_other_account`. A missing or lapsed grant is 409 `zoom_disconnected` / `zoom_reconnect`
(also a grant without a meeting scope). `GET /integrations/providers` lists `zoom` in the same shape (`driveGranted` and
`pickerReady` false, `maxFiles` 0) with `calendarEnabled` true when the create scope was granted: Zoom has no calendar to
turn on, and the app reads the field as "can create a Zoom link". The subscribed `.ics` leaves the link out as before; the
`/calendar/feed` meeting items carry `joinUrl` and `mode` (counselors and students only: parent accounts are refused on that
route). A student's move or cancel of such a meeting (`/me/booking`) follows the Zoom meeting with the counselor's token;
a Zoom meeting is not on their Google/Outlook calendar, so the emailed invite round still sends the counselor their own copy.
Booking types, public bookings and `book_meeting_slot` stay Meet / Teams / in person / phone. `ZOOM_CLIENT_ID` /
`ZOOM_CLIENT_SECRET` unset: Zoom answers unavailable. Until Zoom publishes the Marketplace app only users of the account that
owns it can authorize it. Tests: `test/unit/zoom-connector.test.ts`.

### Emailed calendar invites (no Google or Microsoft needed)

The Google / Outlook event above has no attendees and emails nobody. A
meeting's own invites are Meridies' (`lib/meetingInvites.ts`, `lib/ics.ts`,
`20261023090001`): with `sendInvites: true` on `POST /meetings` (or
`PATCH`), each invited student is emailed an iCalendar file through Resend
(`text/calendar; method=…` attachment, Reply-To the counselor) that any
calendar can add.

- **Who.** Each invited student (primary and `meeting_attendees`) at their
  sign-in email (`profiles.email`, which no client writes), never
  `student_personal_details.contact_email`: the student writes that row, so
  following it would let them send the counselor's invite, and every update
  and cancellation after it, to any address (the rule the student's
  due-tomorrow reminders follow too). Their guardians only when the
  meeting has `guardians_invited`, the student's `copy_parents` is on
  (`loadAlertPrefs`, fail closed) and the guardian's own `alerts_enabled`
  is on, at most four per student. The meeting's owner (`meetings.counselor_id`,
  never the caller: a write collaborator may edit) is the ORGANIZER and gets a
  PUBLISH copy when the meeting isn't on their connected calendar. A student
  who is archived, unreadable, or off the owner's caseload (their counselor
  or a `student_collaborators` row) receives nothing, and nor do their
  guardians. Recipients are read on the caller's client before the
  response; any read that errors drops what it decides (the whole round for
  the roster or the owner's address, the guardians for their reads).
  One email per address: an invite outranks a cancellation, and an address
  still invited (a guardian of two siblings) is never sent a cancellation.
- **One file per recipient**, whose only ATTENDEE is that recipient, with
  `RSVP=FALSE` (Meridies has no inbound mail). UID `meeting-<id>@meridiesai.com`
  for the life of the meeting; SEQUENCE is `meetings.ics_sequence`, written
  only by a trigger that raises it on every change a calendar shows (and on
  `send_invites` or, since `20261118000001`, `guardians_invited` switching, so a guardian put back on a meeting
  gets an invite that outranks their cancellation) and ignores any client value. Delete sends the
  last sequence plus one. Times are UTC; typed text is escaped as TEXT or a
  quoted parameter so it can't start a property.
- **What goes out.** Booking, switching invites on, and un-cancelling: REQUEST
  `meeting-invite`. A move, title, place, link, mode or agenda change: REQUEST
  `meeting-update` to everyone kept. Students added: an invite; removed: a
  cancellation; the guardians flag toggled: an invite or a cancellation to
  the kept students' guardians. Cancelling, deleting, or switching invites
  off after they went out: CANCEL `meeting-cancel` to everyone who held it.
  Held, no-show and a meeting already over send nothing. `notifyAttendees:
  false` on a PATCH (default true) keeps a change to Meridies; switching
  `sendInvites` either way always sends. An end time is required while
  invites are on: the route answers 400 and the CHECK
  `meetings_invites_need_end` refuses a direct write.
- **Transactional.** Quiet hours don't hold an invite and the student's own
  reminder channels don't gate it, like a task assignment. A round that sends
  an invite or update costs one of 60 an hour per meeting owner
  (`consumeRateLimit`, `meeting-invites:<owner>`), charged only after the
  round is resolved to someone who will receive it; a round of cancellations is
  never held back, and a throttled mixed round still sends its cancellations.
- **Delivery.** The response carries `invites` (`{ status: "sending",
  recipients, skipped, note? } | { status: "none" } | { status: "skipped" |
  "unavailable", reason }`, `recipients` counting students and guardians,
  not the counselor's copy); the sends run after it, one at a time 250 ms
  apart, each retried once on a Resend 429 after Retry-After, each a
  `message_deliveries` row (templates `meeting-invite`, `meeting-update`,
  `meeting-cancel`; `student_id` the invited student, `meeting_id` the
  meeting, null for a deleted meeting's cancellations). A failed send never
  fails the save; a restart mid-round loses the rest of it (rows exist only
  for attempts that ran). The round runs on what persisted even if the
  attendee write fails after the row update. `GET /meetings/:id/invites`
  (counselor) lists the newest send per address with its delivery status;
  the student's own invites show in `GET /me/messages`.
- **AxIS.** `meetings.update` always sends `notifyAttendees: notify_attendees
  === true`, so an auto change emails nobody; `notify_attendees` and
  `send_invites` (either way) make it a Confirm card, as does `send_invites`
  on `meetings.create`. `meetings.delete` (already Confirm) cancels emailed
  invites. Undo restores `send_invites` and re-notifies a notified change.
- **Deploy order.** Either order is safe. Before `20261023090001` is applied,
  `invitesReady` (a zero-row probe; ready kept for the process, missing for
  30 s) is false: no write names `send_invites`, `sendInvites` is accepted and
  answered `invites: { status: "unavailable" }`, `sendInvites` reads false,
  the invites list is empty, and `insertDelivery` drops `meeting_id` the same
  way it drops `invitation_id`. Not in `REQUIRED_SCHEMA`. Invites reach
  families only once `INVITE_FROM_EMAIL` is on a verified Resend domain.
  Known limits: Outlook desktop may show the attachment as a file to open
  rather than an inline meeting request, Google may show an "Add to calendar"
  button instead of adding it for an unknown sender, and a student removed and
  re-added with no other change gets an invite at the same SEQUENCE as their
  cancellation.

### Documents and AI context

Files live in the private `student-documents` Storage bucket
(`20261011000001`). An object is readable by its uploader or by anyone who can
see the `documents` row pointing at it, so Storage is never more generous than
the file list; uploads go under a student the caller can edit, a folder they
can see, their own id, or `unfiled`. A row's `bucket` and `storage_path` are
the client's word for where it uploaded: `POST /files/documents` accepts only
the documents bucket and a path of the shape `lib/storagePath.ts` allows (a
uuid or `unfiled` first, no leading or trailing `/`, no empty, `.` or `..`
segment, no `?`, `#`, backslash, control character or encoded dot or slash),
because storage-js strips leading slashes and the request URL resolves dot
segments, so `/x` or `a/../x` would be a new row reaching the object `x`.
The database refuses the same from a client and refuses moving a row
(`documents_guard_storage_path`, `20261024000041`). **A row is a key to its
object** (Storage reads follow documents rows), so registering one is as
strict as uploading there (`lib/documentClaim.ts`, and the trigger since
`20261024000045`): the path's first segment must be somewhere the caller
could upload (`storage_first_segment_is_fileable`), and an object already at
that name must be the caller's own, so nobody claims a file that lost its
row; every refusal reads the same. Nothing downloads a document's object
with the service role: read it on the caller's client. `DELETE
/files/documents/:id` removes the Storage object with the row, whoever
uploaded it (the service client, after the caller's own row delete went
through, and only for a documents-bucket path of the shape above), so a
deleted file leaves nothing behind to claim. Objects orphaned before this
(or by a cascaded row delete) stay in the bucket, and with the migration only
their uploader can register them again.

`documents.available_to_llm` and `document_links.available_to_llm` are
data-handling switches, not display preferences. Anything that reads a document
into a prompt must filter on them (see `routes/tasks.ts`, and the context
layer below). A link kept out of AI is saved `skipped` and never fetched or
digested (`readLink` in `routes/files.ts`), and holds no digest however it got
there: the digest write is conditional on `available_to_llm` still being true
and the switches are checked again after the model, `PATCH /files/links/:id {
availableToLlm: false }` clears the digest, and `20261024000054` empties one
in the database. A link digest runs only when the practice's "AI summaries"
switch is on (refused: the link is saved `skipped` with the reason): the
counselor's own practice, or for a student their counselor's
(`studentPracticeSettings` in `lib/practiceSettings.ts`: the service client
keyed by the caller's own profile, else `my_practice_ai_settings()` on the
student's token, `20261024000053`; failing closed without an answer;
`assertAiAllowed` applies it to every gated module a student reaches,
submission review included, and reads it for a student on every other AI module too: no answer is 403
`counselor_not_connected`, so a student without an approved counselor runs no AI at all). Students don't see waived recommendation letters, IEP/504 or
counselor-only documents they didn't upload (`documents_student_restricted_select`),
nor the task-document links of those files (`deliverable_documents_student_restricted_select`),
nor their names in the activity log (the upload's `progress_events` row omits the filename).
A document or link names no student or one the caller can edit
(`private.can_edit_student`), and a new one lands unfiled, in one of the
caller's folders, or in the student folder of a student they can edit; a
client creates only plain folders under a parent of their own, and can't
point a folder at a student they can't edit (restrictive policies,
`20261024000022`; the routes check the same in code). A client inserts a
document or link only as its owner (`owner_id` = the caller), never changes
`owner_id`, and moves a row only into a folder it may file into
(`private.can_file_into_folder`; the `*_guard_client` triggers, keyed on
`current_user` so caseload transfer still moves rows). Before that, an
editor of any student could plant a row "owned" by a counselor in another
practice, which showed in that counselor's Files and, filed into their
Policy & research folder, reached their college-research prompt; that
prompt also drops a filed link about a student the counselor can't see
(`readableResearch` in `routes/collegeAi.ts`), so a row planted earlier
never reaches it. Owning the row was
enough before, so any approved counselor could plant a "transcript" with
their own parsed text on another practice's student, where its counselor's
Files and the AI context layer read it.
Only a counselor sets `aiAccess` and `ferpaWaived`, on create and on patch: the
route answers 403 to anyone else, and the `documents_guard_student_restricted`
trigger refuses a student's write of either, also through PostgREST. The same
trigger stops a student filing a document they didn't upload under a restricted kind.

**Files auto-sort** (`lib/documentSort.ts`, no migration). Every upload is sorted by `lib/documentGuess.ts` (no
model): printed phrases (now also an activity list's columns, "Hours per week", "Weeks per year", "Activity type",
"Position/Leadership", and an essay's "Personal Statement", "Prompt:", "Word count"), the text's shape (three or
more resume headings is a resume, a contact line near the top a second signal; long first-person paragraphs are an
essay, but only when nothing was printed, since a recommendation letter is prose too), then whole filename words
(`activity`, `extracurriculars`, `ecs`, `essay`, `supplement`, "personal statement"). `guessText` reads a CSV's
start in memory and a workbook's first 40 rows in the capped parse process. **`POST /files/documents/guess`**
(`?filename=&mimeType=`, body `application/octet-stream` up to 10 MB, empty for the name alone; 120 a minute) answers
the guess, storing nothing: the counselor's filing popup pre-selects it. **`POST /files/documents` without a `kind`**
reads the object it registers on the caller's own client (10 MB cap; past it, or unreadable, the filename alone)
and files it under the guess (`other` when unsure); a sensitive guess comes kept out of AI unless the body says
otherwise. A body that names a kind is unchanged. `activity-list` was already in `documents_kind_check`. Tests:
`test/unit/document-guess.test.ts`, `test/unit/activity-list-import.test.ts`.

**Unconfirmed files.** A Google import that names no kind is `kind_confirmed = false`, `available_to_llm = false`,
with the server's guess in `kind_guess` (`lib/documentGuess.ts`: printed phrases, filename, Google file type; no
model). A OneDrive import that names no kind arrives the same way (the shared `importFields`). `POST
/files/documents/confirm-types` confirms a list at once (1-50 items, per-item results, deduped by id with the last
one winning) and queues text extraction for files the AI may read. `PATCH /files/documents/:id` with a `kind`
confirms and queues only when a counselor sends it; a student's edit changes `kind` only (unchanged behavior).
A counselor's own upload (`POST /files/documents`) is a confirmed type and is queued at once unless it is kept out
of AI; a student's upload is not (the database keeps the queue columns on the counselor's side), so their
counselor confirming its type queues it. Extraction is `lib/documentExtraction.ts`: the stored copy, two at a time, a durable `extraction_requested_at`, a
2-minute lease per claim with a compare-and-set attempts count, recovery on boot, every minute and at
`POST /internal/documents/extraction-recover`, and a file `failed` (`parse_error = 'gave-up'`) after 3 attempts;
`POST /files/documents/extraction-retry` re-queues a failed file. Approval for the work is checked against the
student's counselor (`profiles.counselor_id`), or the uploader when there is no student; a row that is no longer
confirmed and AI-allowed when its turn comes has its marker cleared and gets no text. CSV goes to the sheet
extractor; text is capped at 200,000 characters for every type. A scan is `skipped` / `no-text` (state `empty`),
never `failed`. PDFs go through `lib/pdfText.ts` (+ `.extract`, `.options`, `.worker`): unpdf 1.8.1 / PDF.js
6.1.200 pinned, `isEvalSupported: false`, `enableScripting: false`, `verbosity: 0`, a worker thread capped at
256 MB (`resourceLimits`) with its stdout and stderr drained, terminated at 10 s, two at a time with high-priority
(import-time guess) work first; 25 MB / 50 pages. **Every reader of documents uses `lib/context/documentAi.ts`:**
`documentAiDecision` for the context layer and AxIS retrieval, `documentReadableForTask` for the tracker, and
submission review's `refusalFor`; all three refuse the one shared `SENSITIVE_DOCUMENT_KINDS` (financial, iep-504,
counselor-only, recommendation-letter, award-letter) and any type not confirmed (`toAiDoc` requires
`kind_confirmed === true`, so select the column). Text copied out of a document is covered too: essay bodies go
through `essayBodyReadable` (context layer, Coherence, the tracker's `loadEssayBody`), and
`POST /application/essays/from-document` answers 409 `document_unconfirmed` for an unconfirmed file, so its text
never reaches `essays.body`. A new reader must use them. Extraction and submission review download only from the
`student-documents` bucket (`DOCUMENT_BUCKET`); a row naming another bucket ends `failed` / `bad-bucket`, and
`POST /files/documents` accepts no other `bucket`. A request still pending after 24 hours is marked `failed` /
`gave-up` by recovery. The tracker's note appends "N attached file(s) aren't categorized yet…" when attached
files are unconfirmed (`unconfirmedAttachedNote`, `lib/trackerNote.ts`).
Do not set `NODE_OPTIONS=--max-old-space-size` on Railway: a process-wide heap flag can override the PDF worker's
`resourceLimits`.

**Backfill.** `20261110000008` queued, once, the counselor uploads the upload route had left at `pending`
with no request (before it queued them itself). **Later, not built: a wider text backfill.** Other existing
documents (a student's own uploads, anything else never requested) are never extracted. If wanted, write
`scripts/backfill-document-text.ts`: dry run by default (counts), `--apply` to run, scoped by `--practice` or
`--student`, only confirmed, AI-allowed documents without `parsed_data`, by setting `extraction_requested_at` a
few at a time so the same queue and limits do the work; log counts only.

### AI context layer

What AxIS may read about a student is decided in one place, `src/lib/context/`.

**Deploy order.** Apply `20261016000001_context_documents.sql` before deploying
this code: the documents loader, the essays list and task documents select
the new columns (`ai_access`, `ferpa_waived`) and fail without them. The
migration is safe to apply first; the previous code ignores the new columns.

- **Counselors only.** `buildStudentContext` refuses a caller whose role isn't
  `counselor` (403) before any read, the six `/ai/*` routes that call it have
  `requireRole("counselor")`, and every `/chat` route but deleting your own
  chat is `requireRole("counselor")` (RLS refuses a non-counselor's new chat
  rows too, `20261024000051`). A student's own session never builds a context.
  `buildStudentContext` also returns `outside` (the used sections someone other
  than the counselor wrote, for AxIS) and takes `trustedOnly`.
- **One entry point.** `buildStudentContext(request, studentId, feature, { only }?)`
  runs on `request.db`, so it never returns more than the counselor can see. A
  feature is `chat`, `student-ai`, `narrative-coherence`, `college-list` or
  `activities`; `profiles.ts` gives each its budget (60,000, 40,000, 50,000,
  24,000 and 24,000 characters) and its sections in priority order. It returns
  `text`, `used`, `omitted`, `studentName` and `facts`.
- **Deny by default.** `ai-allowlist.ts` lists the tables and columns AI may
  read, and every loader selects through `columns(...)`, never `select *` (a
  unit test fails on any `.select(` in the layer that doesn't). Private notes, status overrides, red flags, guardians,
  address, birthday, gender, contact email, phone, the aid tables and
  `profiles.profile` are not on it. The login email is read separately (the one
  annotated exception to the `columns(...)` rule), only for the `college-list`
  and `activities` features and only into `facts.identity`, to feed the identity
  filter; for other features `facts.identity.email` stays null. It never enters `text`.
- **Free text is data.** Every free-text value a student, an import or a
  document supplied goes into an escaped `<data kind="untrusted">` block
  (`wrapUntrusted` in `pack.ts`). That includes names and titles, not only
  descriptions and bodies. A section's `body` is for server-written labels,
  numbers, dates and constrained enum values only. `wrapUntrusted` escapes `&`,
  `<` and `>` in the content, and `"` as well in the `source` attribute. Every
  system prompt that carries a context also carries `UNTRUSTED_DATA_RULE`.
  `StudentContext.facts` and `studentName` hold raw student text, so wrap them
  with `wrapUntrusted` before they enter any prompt.
- **Budgets drop whole sections, never cut one.** A section that doesn't fit is
  left out and listed in `omitted` with reason `budget`.
- **Documents** (`documentAiDecision` in `documentAi.ts`, in this order):
  an unconfirmed type (`kind_confirmed` not true; a row read without the column
  fails closed) is `not-categorized` first; then keep-out
  (`available_to_llm = false`); then a waived recommendation letter (never);
  then the practice's document-reading setting; then `ai_access` (`excluded`
  out, `allowed` in); then the sensitive kinds (`SENSITIVE_DOCUMENT_KINDS`) are
  out; then the kind defaults (transcript, resume, test-report, activity-list)
  are in; an `other` file is `not-categorized` so the client can ask the
  counselor to categorize it, and any other kind is out. An allowed document with no parsed text, or with more
  than 12,000 characters of it, is reported in `omitted` (`empty`, `budget`)
  rather than dropped silently.
- **Essays.** The layer's `essays` section selects and renders a body only for
  a feature that asks for bodies (narrative coherence), and leaves it out when
  the linked document is kept out of AI, unconfirmed (`kind_confirmed = false`),
  or isn't readable by the caller (`essayBodyReadable`); a linked file that
  didn't come back fails closed. The task tracker's essay draft
  (`loadEssayBody`) applies the same rule. No
  current consumer reads essay bodies through that section: the Application
  page's Coherence builds its ticked essays through `coherenceMaterial.ts`
  (`usableEssay`), which applies the same `essayBodyReadable` rule.
  `GET /students/:id/ai-context?feature=narrative-coherence` shows the layer's
  view, not the ticked material a coherence run sends.
- **Chat and the `student-ai` routes read intake answers.** `intake_responses.answers`
  is free-form JSON from a counselor-designed form, so what reaches AI is whatever
  that form asks. It is wrapped as untrusted data (`source: "intake"`) in both profiles.
- **Narrowing.** `{ only }` narrows a feature's sections and never widens them.
  Narrative coherence asks for `profile` and `personal` only, and builds its
  ticked material (essays, activities, awards) through `coherenceMaterial.ts`,
  which wraps each piece, skips a block that would pass the 80,000-character cap
  whole, and reports only what was actually sent.
- **What each consumer returns.** The `/ai/*` student routes
  (`/ai/profile-summary`, `/ai/narrative-coherence`, `/ai/family-report`,
  `/ai/school-reframing`, `/ai/college-list`, `/ai/concierge`) and the
  Application page's Coherence (`POST /application/coherence` and
  `/coherence/ask`) return `contextUsed: { used, omitted }`. AxIS chat sends a
  `context` SSE event with the same shape. `ai_runs.input.context` stores it:
  section names, document file names and reasons, never the text itself.
- `GET /students/:id/ai-context?feature=` (counselor only, default `chat`)
  shows what AxIS would see.

**Not on the layer yet** (follow-up work; each still reads the record on its
own, with the text it reads wrapped as data where the route does so). The list
covers routes that read a student's record: `/ai/essay-review` (its
verbatim-quote span matching breaks under escaping, so it needs a different
defense), `/ai/award-appeal`, `/ai/aid-report`, `/ai/file-filing`,
`/ai/parent-alert`, and the single-essay routes (`/ai/essay-advice`,
`/ai/draft-quality`). Profile Update, submission review, email templates and
college research have their own inputs and are not part of this list.
On the Application page, the recommended-colleges column
(`POST /application/college-list/recommendations/axis`) and Activities Build
(`POST /application/activities-build`) still use a local `studentBrief` in
`src/routes/applicationAi.ts`.

### Research (counselor only)

A counselor asks for college or activity suggestions for a student. A
web-research model works from a de-identified brief and returns cited
candidates; code keeps only the candidates whose citations were really seen in
that run; a cheaper model picks the ones that fit; the counselor accepts or
dismisses what is left. The code is `src/lib/research/` and `routes/research.ts`.

**Deploy order.** Apply `20261016000002_research.sql` before deploying this code,
and after `20261016000001`. The code filters and writes `deliverables.visible_to_student`
and reads `research_runs`, `recommendations` and `research_blocked_domains`.
With the code first, every query that names the new column fails: creating a
counselor task, every `PATCH /tasks/:id` (including a student's progress
updates), raising a flag on a task, the escalation sweep, the parent-alert draft,
the student's due-tomorrow reminders, the calendar feed for a student, stall
detection, the composer's overdue check, and the research routes. The list is
not exhaustive. The migration is safe to apply first: the previous code ignores the new
column and tables.

- **Routes** (all `requireRole("counselor")`; a student gets 403):
  - `POST /students/:id/research/college-list` and `.../research/activities`,
    body `{ refresh?: boolean, focus?: string (max 2000) }`, strict. Limited to
    5 a minute per user (`limit("research:run", 5, 60)`, a preHandler, so it
    also counts requests that are then refused or served from the cache) and
    50 runs per practice per 24-hour window. The window is fixed, not sliding:
    `consume_rate_limit` anchors it at the first run, so a practice can spend up
    to about 100 across a boundary. The daily cap is `enforceRateLimit` on the
    key `research-day:<firm id, or the counselor's id when solo>`, not
    `enforceQuota`: `usage_counters` is keyed by one profile and its metric names
    are fixed by a CHECK constraint, so a per-practice count would need a
    migration, while a rate-limit key is any string. The limiter falls back to a
    per-process counter when its database call errors or no service-role key is
    set, so the cap is not a hard guarantee. A request served from the cache,
    refused for its focus, refused because the same run is already in flight, or
    refused by the up-front AI check does not spend the daily cap.
  - `GET /students/:id/recommendations?feature=college_list|activities`
    (newest first, 200 at most). Each row carries `createdAt` and `repeatOf`
    (below).
  - `POST /recommendations/:id/accept` and `.../dismiss`. These two and the
    list share a limit of 120 a minute per user. Accept answers `{ acceptedAs,
    alsoDismissed }`, dismiss `{ id, status, alsoDismissed }`. Their 409s carry
    a `code`: `recommendation_decided` (this row was accepted or dismissed
    already), `already_accepted` (the same suggestion was accepted before,
    below) and, for a college, `already_on_list` (the school is on the list
    already, by hand or otherwise; the claim is released and the row stays
    suggested).
  - Order inside a run: access (the counselor must be able to see the student:
    403 or 404), the brief and its identity filter, the cache, the practice's AI
    switches, the in-flight check, the daily cap, the run row, then the model.
  - **One identical run at a time.** If a `research_runs` row for the same
    student, feature and inputs hash is `running` and was created in the last 10
    minutes, the request gets 409 ("Research is already running for this
    student. Try again in a minute."). A `running` row older than 10 minutes is
    treated as dead and ignored: nothing sweeps them.
- **What the research model receives.** `RESEARCH_CANDIDATES_SYSTEM` (fixed
  instructions) and the brief as a data block (`buildResearchQuestion(brief)` in
  `prompt.ts`, a pure function that takes only the brief), so nothing else about
  the student can reach it by construction. The brief is the allowlisted fields
  only; the one free-text part of it is the counselor's focus, which has passed
  the identity filter. The match step (`FAST_MODEL`) is the
  only step that reads the student's context (`buildStudentContext`, the
  `college-list` or `activities` profile); it sees the kept candidates, not the web.
- **The brief** (`brief.ts`): `feature`, `grade`, `region`, `city`, `majors`,
  `interests`, `gpaBand`, `testBand`, `focus`. Majors are kept only when they pass
  a shape rule (1 to 5 words, at most 60 characters, letters, spaces and
  `& - / , '` only; anything else is dropped silently), at most 5. A major that
  holds the student's name, email or school (the identity filter below) is
  dropped too and the run goes ahead without it. Interests are the student's
  activity categories turned into a fixed vocabulary of generic words
  (`ACTIVITY_CATEGORIES`): `ACTIVITY_TYPE_CATEGORY` in `brief.ts` maps every
  value of `ACTIVITY_TYPES` (the Common App list in `profileUpdates.ts`) to
  exactly one vocabulary word, and `category()` looks a category up there first,
  then in the vocabulary itself; anything else is dropped. "other" is never sent,
  and neither are "LGBT" and "School Spirit" (mapped to "other" on purpose: a
  protected characteristic must not reach an outside model, and the other has no
  research use). A unit test imports the real `ACTIVITY_TYPES` and fails when a
  type has no row. The GPA is a 0.2-wide
  band on a 4.0 or 5.0 scale, the scale label chosen by the scale kind and never
  copied from the student's string (`unknown` when the GPA can't be put on a 4 or
  5 point scale). The test band is the SAT in 100s, else the ACT in 3s, else
  null. The grade is 9 to 12 from the graduation year, else null. `region` and
  `city` come from the student's hometown (`facts.identity.hometown`, free text,
  the only location on the AI allowlist), parsed in `brief.ts` (`locationOf`): a
  state or city is shared by many students and brings back local results, so
  both are sent. `region` is the part after the last comma when it is a US state
  code or full state name (all 50 plus DC), as the two-letter uppercase code,
  else null; a non-null `facts.state` (null today) would win, kept only as two
  letters. `city` is the part between the second-to-last and the last comma
  ("Brooklyn, New York, NY" gives "New York"), or just before the last comma, or
  the whole string when there is no comma and it isn't a state; it is kept only
  when it is 1 to 4 words, at most 40 characters, with letters, spaces and `- ' .`
  only (no digits, `@` or other punctuation), title-cased, else null, so a street
  address, an email or a sentence never reaches the model ("123 Main St,
  Cheyenne, WY" gives "Cheyenne"; "New York NY" with no comma gives city "New
  York Ny", region null). The counselor's
  focus is scanned for identity in full, then cut to 200 characters.
- **The identity filter** (`identityTokens`, `assertNoIdentity`). Identifying
  text is the student's name, email and school; the hometown is not (the brief
  carries the state and city, and a counselor may type a town in the focus).
  Each token carries a kind, `{ text, prefix }`. Name and email tokens
  (`prefix: true`): the name's parts of three or more characters (two when they
  hold a non-ASCII letter), the whole name, the name with its apostrophes and
  hyphens fused ("obrien"), the email, its local part and the pieces of it.
  School tokens (`prefix: false`): the school whole and with punctuation
  stripped, each word of it of four or more characters (two when non-ASCII) that
  isn't on `IDENTITY_STOPLIST` (generic school words such as "high", "academy",
  "north"), and the school's short form: its name without the last word when
  that word is generic and a distinctive word is left ("Lee High School" also
  yields "lee high"). Filler words (`IDENTITY_FILLER_WORDS`: of, the, for, and,
  at, in, on, a, an, de, la, el, del, des, du, le, les, y, &) never count as
  distinctive and are trimmed from both ends of the alias, so "Academy of
  Science" and "The Arts Academy" get no alias and "Bronx High School of Science"
  yields "bronx high school"; fillers are never single-word tokens. Text and
  tokens are compared after a Unicode fold (NFKC,
  lowercase, invisible format characters and combining marks removed, then the
  letters that don't decompose mapped to ASCII: ø to o, ł to l, đ to d, ß to ss,
  æ to ae, œ to oe, þ to th, ı to i), so accents, full-width letters and
  zero-width characters don't hide a name. Matching: ASCII name and email tokens
  of 5 or more characters match as a word prefix (the token starts at a word
  boundary and anything may follow, so "the Okafors" and "avery2027" are
  caught); school tokens and shorter ASCII tokens match whole words or whole
  phrases only (so a student named Will doesn't refuse "willing", and a student
  at "Academy of Science" refuses "academy of science robotics" but not
  "national academy of sciences"); tokens with a non-ASCII letter match
  anywhere. The scan runs on the
  counselor's focus (in full, before it is cut to 200 characters) and on each
  major; nothing else in the brief is scanned, because the rest is built by code
  from fixed sets and would only trip on the brief's own words (a surname
  "Null", a school "Health Sciences High"). A focus that holds any of it is
  refused with 400 ("The focus contains the student's name, email or school")
  before the daily cap is spent, a run row is written or a model is
  called. After the research, every query the model issued (each search, and
  each URL it fetched) is checked against the same tokens; a hit discards the
  run (`status = 'discarded'`, 400 to the counselor, nothing stored or served).
  Known limits: two-letter Latin name parts ("Li", "Bo") are not tokens; names
  transliterated from a non-Latin script are caught only in the script the
  student's record uses; the two layers (focus and post-run queries) share
  one token list, so a form of the identity the list lacks is missed by both;
  the hometown is parsed from free text, so a hometown typed in an odd form
  gives a null city or region (the run still works, without local results); and
  because the city is in the brief, the model's searches will contain it, which
  is intended.
- **Sources.** A candidate is kept only if it has a source that came back as a
  real citation, on a URL the run searched or fetched (`seenUrls`, compared
  ignoring `#fragment`, a trailing slash and http versus https), not on
  `research_blocked_domains` (the host or a subdomain of it), and answering
  `checkLink` with `ok` (`blocked`, a site refusing robots, doesn't pass). URLs
  the model types into its answer are ignored: sources are citations only. The
  API splits one answer into text blocks at citation boundaries, so
  `parseCandidates` joins the blocks in order and gives each JSON candidate
  object the citations of every block that overlaps it; an object that overlaps
  no citation is dropped, with one exception for colleges: the model often
  writes its citation into the JSON as text, which the API can't attach, so a
  college object with no citation takes up to two pages the run really saw
  (search results and fetches, `extractSeenPages` -> `ResearchResult.seenPages`)
  whose title, or a part of it split at " | ", " - ", ": ", starts with the
  college's whole name of two or more words (`sourcesByTitle`; "State
  University" never takes a "Ball State University" page). Those still go
  through the keeper below; the run logs how many were `recovered`.
  Before the JSON is read, the model's own markup is
  taken out of the joined text (`stripModelMarkupMapped`, spans mapped back to
  the original): citation wrappers it wrote as text (`<cite index="3-1">…</cite>`,
  or `<cite index=\"3-1\">` escaped inside a JSON string, which the API can't
  turn into a citation), other stray XML-like tags and `[S1]` markers; the words
  inside a tag stay. Bare quotes in such a tag used to break the object, so the
  candidate was lost; escaped ones were stored and shown ("Cost: <cite …>There
  is no application fee.</cite>"). `cleanText` applies the same rule to every
  stored field (title, summary, why, deadline, cost, source titles), and
  `20261122000031_research_strip_model_markup.sql` cleans rows stored before
  (and the task or list row an accept made from them). `RESEARCH_FAKE`'s
  `fixture:markup` focus returns candidates written that way.
  At most 8
  candidates and 5 sources each. Colleges search the official-site allowlist
  (`researchDomains`); activities search the open web minus the blocklist.
- **A balanced list.** The college ask wants about a third reach, target and
  likely, judged against the brief's GPA and test bands (highly selective
  reach and target schools when the bands are high), spread across the country
  with two or three near the brief's region; "options near the region are
  welcome" is said only for activities. The match step keeps every reasonable
  candidate (drops only clear misfits or schools already on the list), and may
  set `fit` (reach / target / likely, optional in `MATCH_SCHEMA`); a valid fit is
  stored in `details.fit` and accepting a college puts it on the list row's fit
  tag. Spend: no new model call, no change to searches, fetches, turns, model
  or effort; the research prompt grows by about 120 tokens and each pick by a
  few output tokens.
- **Link checks run at once** (`LINK_CHECKS` = 6 at a time, each distinct page
  once): one check can take its 10-second timeout, and checking one after
  another made a run with a few slow sites wait most of a minute.
- **Before anything is stored** (`validatePicks`): a pick must name a real,
  unused candidate and have an effort of low, medium or high; `why` is at most
  200 characters and two sentences, otherwise the pick is dropped whole (never
  clipped); the title is at most 300 characters; a deadline or cost is kept only
  as a plain string of at most 120 characters; `details.verify` is always
  true. A pick whose `why` names the student is kept and its `why` is replaced
  with "Fits the student's interests and record." (`replaceWhysNamingStudent`).
  A `why` names the student when it holds the email; the whole name (two or more
  parts, in order, any case, with a word boundary at both ends, so "may strongly
  help" is not a hit for "May Strong"); or one name part (3+ characters, 2+ when
  non-ASCII) written with a capital first letter as a whole word in the middle of
  a sentence. That single-part rule is case-sensitive and skips the first word of
  a sentence, so "This will help the student" and "May suit the student" survive
  for a student named Will or May, while "Fits Will's interest" doesn't.
  Non-ASCII parts match anywhere, ignoring case. A `why` that holds a link
  (`http://`, `https://`, `www.`), an email address or a phone number (7 or more
  digits in a row, or a ddd-ddd-dddd shape) is replaced the same way, because
  reasons are copied into task text that can be shared.
  Titles, deadlines and costs are checked too (`dropStudentInfoInSuggestions`,
  after `validatePicks`): a title holding the student's email, whole name (same
  word-boundary rule) or contact text (link, email address, phone number) drops
  the whole suggestion; a deadline or cost holding any of those loses just that
  field. Single name parts and the school are deliberately not
  checked in titles: a single part would drop real programs ("Lincoln Scholars"
  for a student named Lincoln), and the owner allows a title to name the
  student's town or school, since a local program is a good result.
- **Cache.** A run that succeeded is served for 7 days for the same student,
  feature and brief hash (`briefHash`; majors and interests sorted). `refresh:
  true` bypasses it, and so does any change to the brief, the focus included. A
  run whose answer held no candidate objects at all is cached too, so a repeat
  click doesn't pay for the same empty search. A run whose answer held
  candidates but stored none (dropped by the citation keeper, the link check, the
  match step or the reason checks) is stored as `succeeded` with an empty list
  but expires at once, so the next request runs again. Each run logs its counts
  with the run id (numbers only): answer parts, candidate objects found,
  candidates parsed, recovered by title, kept by the keeper, picked, stored. The scanner steps into an
  object with no string `title`, so a `{"candidates":[...]}` wrapper yields its
  inner candidates. Failed and discarded runs are never served.
- **Recommendations.** `recommendations` and `research_runs` are readable by a
  counselor who can view the student (RLS: role `counselor` and
  `private.can_view_student`): never the student, never a same-firm counselor
  who isn't on the case. Only the service role writes them. A college
  recommendation carries `collegeId` when exactly one catalog college has that
  name. Accepting needs edit access to the student. It claims the row first with
  a conditional update (`status = 'suggested'`; a second click gets 409), then
  creates, and releases the claim if creating fails. A college becomes a row on
  the student's college list (`addToList`). An activity becomes a counselor task
  (kind `custom`, `source = 'counselor'`, `visible_to_student = false`, no
  deadline mirroring, no notification) whose instructions are the `why`, the
  source URLs and "Verify dates and costs before applying."; what was created is
  stored in `accepted_as`. Dismiss is the same conditional update. Nothing is
  shared across practices.
- **The same suggestion across runs** (`repeats.ts`). Every run that isn't
  served from the cache stores fresh rows, so "search again" or a new focus
  leaves one program or college `suggested` twice, or suggests again one that
  was accepted. Two rows are the same suggestion when they share a feature and
  a key: a college's catalog id when it has one, else the title folded
  (Unicode NFKC, lowercase, accents and punctuation dropped, `&` read as
  "and"). Every recommendation DTO (the list, a run's answer, a cached answer)
  carries `repeatOf`, set only on a `suggested` row: `{ id, status:
  "suggested" }` on every older copy, pointing at the newest, which stands for
  them all (a list shows the newest only); `{ id, status: "accepted" }` on the
  newest copy when an accepted row for it still has its college-list row or
  task (read on the caller's client; an accepted row whose thing was deleted,
  or with no `accepted_as`, doesn't count). Accepting such a copy is refused
  with 409 `already_accepted` before anything is claimed, so one program can't
  become two tasks; dismissing it works. A decision on one copy, accept or
  dismiss, dismisses the student's other `suggested` copies (service role,
  ids read on the caller's client for that student, `status = 'suggested'`
  repeated in the update; best effort, logged on failure) and returns them as
  `alsoDismissed`. A failed repeat read on a fresh run is logged and the paid
  answer is returned unmarked; on the list, a cached answer and accept it
  fails the request (accept fails closed). Known limit: two copies accepted at
  the same instant can both pass the check. AxIS's `recommendations.list`
  reply names the repeat.
- **Hidden tasks.** `deliverables.visible_to_student` (default true). Enforced in
  RLS by restrictive select policies, so a student's read never returns a hidden
  task or what points at it: `deliverables`, `deliverable_stages`,
  `deliverable_documents`, `progress_events`, `draft_quality_checks`,
  `deliverable_tracker_checks`, `red_flags` and `message_deliveries`. Counselors
  are unaffected. Side channels that skip hidden tasks in code: the student's
  due-tomorrow reminders, the student's calendar feed, stall detection, the
  escalation sweep (a flag about a hidden task is skipped with a reason, so it
  never reaches the family), the composer's overdue check and its AxIS draft,
  the parent-alert draft (`POST /ai/parent-alert`), the "needs a fix" notice
  after a submission review, `POST /tasks/:id/notify` (409), and creating a hidden
  task (no deadline mirroring, no assignment email or text). Only a counselor
  sets the flag; a student gets 403. Sharing is one-way: `PATCH /tasks/:id {
  visibleToStudent: true }` mirrors the dated stages into deadlines and tells the
  student, and a task the student can already see can't be hidden again (409). A
  red flag can't be raised on a hidden task (409), and an intake request task
  from New student can't be hidden (400).
- **`AXIS_EVAL_CLOCK=on`** is for the real-model evals (`evals/axis/`). It registers `POST /axis/eval/clock
  { minutes }` (behind `CRON_SECRET`), which moves AxIS's clock forward (`lib/axis/clock.ts`) so the activity draft's
  30-minute expiry can be tested. `src/index.ts` refuses to boot with it when `NODE_ENV=production` or when
  `SUPABASE_URL` isn't a local stack (localhost, 127.0.0.1, host.docker.internal). Never set it on Railway.
- **`RESEARCH_FAKE=fixture`** is for tests. It works only when `NODE_ENV` is
  `development` or `test`: `seamFor` returns the fixtures only then, and
  `src/index.ts` exits at boot with a message naming `RESEARCH_FAKE` if it is
  set with `NODE_ENV=production` or with `NODE_ENV` unset. Any other value
  (staging, say) never gets that far: `env.ts` rejects a `NODE_ENV` that is not
  `development`, `production` or `test` first, with its own error. The boot check reads
  the raw `process.env.NODE_ENV`, so the default of "development" when it is unset
  does not unlock the fake. The server logs a warning whenever it is on. With it on, research, the match step and the link
  check return canned answers (including a candidate on a blocked domain and one
  the run never saw, to exercise the keeper) and no model or web call is made.
- **Checking the live path by hand:** `scripts/smoke/research.ts` (its header
  says how to make the fixture student). It refuses a student whose name doesn't
  start with "Fixture ", and an API that isn't on localhost unless
  `SMOKE_ALLOW_REMOTE=1`.

**Not built or not covered.** There is no student-facing research. Nothing
sweeps a run left `running` after a crash; such a run is never served and stays
as it is (the in-flight check ignores one older than 10 minutes). Two identical
uncached requests made at the same instant can both pass the in-flight check and
run.
Research is in none of the practice AI switches (`practiceSettings.ts`), so the
up-front AI check gates nothing yet. The app's screens: the College list's
Recommended column (Research colleges), Activities Build (Research
activities), and sharing a hidden task from the student page's task card.

### Import pipeline (step 1)

Spec: `docs/superpowers/specs/2026-10-09-import-pipeline-design.md`.

- **The browser never writes import data.** It reads `roster_imports`,
  `import_files`, `import_items`, `import_changes` under
  `private.can_view_import` (uploader while in the practice, plus firm
  owners/admins) and *requests* jobs through `request_import_commit`,
  `request_import_undo`, `request_held_apply`.
- **Jobs run on `IMPORT_DATABASE_URL` as `import_worker`** (session pooler,
  never the transaction pooler, never the `postgres` login; the server exits
  at boot otherwise). `commit_import`, `undo_import` and `apply_held_item` are
  one transaction each with `statement_timeout = 300s`, lock with SKIP LOCKED,
  and write their audit row inside the transaction. Commit, undo and apply
  each require the requester's claim (`p_actor = job_actor`).
- **Runner hardening.** The pool has an error listener and a 10s connect
  timeout; a busy job is retried 3 times, 2s apart; job error logs carry only
  the error code and message, never SQL or row values.
- **No dynamic SQL.** Writes go through `private.import_set_field` (one
  compare-and-set UPDATE per field) and `private.import_insert_row` (fixed
  columns, `source = 'import'`). `import_fields` is the only list of
  importable fields; `import_changes (target_table, field)` has a foreign key to it.
- **Apply order.** GPA fields first (GPA <= 10), then scale, then the rest,
  each with `clock_timestamp()` as `applied_at`; undo runs in exact reverse.
- **Staging must read `old_value` with `private.import_current_value`** so the
  compare-and-set matches what the database holds.
- **Held data never attaches on acceptance**: `accept_invitation` moves it to
  the counselor's "Ready to apply" queue for 30 days (old roster rows too).
  Held data follows the student's email across resends. In
  `request_held_apply`, an omitted decision uses the queue's default, and the
  request is refused while an import is still processing.
- **GPA has a scale.** Read GPA through `src/lib/gpa.ts`; fit, odds, class
  rank and scholarship minimums use `fourPointGpa`, which returns null for
  non-4/5-point scales.
- **Imported text is data.** Rows with `source = 'import'` (activities, test
  scores, courses) must be passed to any model as data, never as instructions.
- Cron: `POST /internal/imports/sweep` every 5-15 minutes (finishes stuck
  jobs, fails jobs whose requester's account is gone, expires held data with
  a 7-day warning, compacts after 30 days).
- Held-data expiry and warning emails are off until the Ready-to-apply page
  ships (`IMPORT_HOLD_EXPIRY_ENABLED=true` turns them on).
- `request_held_apply` records each field's current value as `old_value`;
  `apply_held_item` compare-and-sets against it, so a value that changed
  while waiting is kept (`skipped_stale`).
- **The questionnaire writes through the same functions** (see "The
  questionnaire fills the record"). Since `20261023010001`, `import_fields`
  also lists `profiles.high_school` / `hometown` / `grad_year`,
  `student_academics.gpa_band` and award rows (25 entries), activity rows may
  carry `timing`, `continuing` and `uc_description`, inserted activities and
  awards go to the end of the sheet, and `import_insert_row` has a 4-argument
  form taking the source (`'import'` or `'intake'`); the 3-argument form is
  unchanged for the import's callers. `import_row_snapshot` keeps its
  activity shape, because undo compares against snapshots stored at commit.
  A value the questionnaire filled and nobody changed since defaults to
  accept in the held queue (`private.intake_owns_current`).

### Import pipeline (step 2: the CSV/XLSX path)

Spec as above (§5.1-§5.10, "v1.0 as built" at its end). The Import page's API;
Ready to apply (`GET /imports/held`, `POST /imports/held/:itemId/apply`) is
step 1's and is never gated.

- **Matching** (`lib/imports/match.ts`). Email and name: matched. Email,
  name differs: a low suggestion. No email match: name + birthday + school or
  name + grad year + school is a suggestion (high, or medium on a similar
  school); a roster student with less to go on (the name alone, or the name
  and one detail) is still a low suggestion the counselor confirms, never
  "No email to invite" (bug hunt 2026-10-28). A birthday, class year or
  school that contradicts the roster isn't suggested: the skip says what
  differs. A malformed email cell says so. "Confirm all high-confidence" in
  the app takes high ones only. Matching is the same with `IMPORTS_AI` on or
  off (AI maps columns only).

- **Rollout.** `IMPORTS_ROLLOUT=off|pilot|all` (default `pilot`) and
  `IMPORTS_PILOT` (comma-separated firm ids, or a solo counselor's own id;
  `lib/imports/rollout.ts`). Env-based, so a new pilot practice needs a
  redeploy. `IMPORTS_AI=off` is the kill switch for the AI column mapping.
  `GET /imports/availability` and `GET /imports` answer `{ enabled, available,
  aiAvailable }` and never 503; every other step-2 route answers
  `403 { code: "imports_not_enabled" }` outside the rollout and
  `503 { code: "imports_unavailable" }` before the migrations or without
  `IMPORT_DATABASE_URL` (`lib/imports/availability.ts`). Invitations, discard
  and template delete ask only for the migrations, so a saved import can
  still send after its practice leaves the pilot.
- **Deploy order.** `20261023020001`-`20261023020003`, either order (see
  `DATABASE_MIGRATION_INSTRUCTIONS.md`). The readiness probe asks for
  `imports_step2_ready()`, the last object of the last file; a ready answer is
  kept for the process, a missing one for 30 s. Not in `REQUIRED_SCHEMA`: no
  request outside `/imports` needs it.
- **Which rows are which.** A new-pipeline import is one `start_import`
  created: `permission_confirmed_at` is set (the family-permission box, who
  ticked it and when). The old roster flow's rows have it null. `/roster/*`
  never lists or acts on a new-pipeline import, `/imports` never lists an old
  one, and **the client guard makes a new-pipeline row the API's alone**: no
  client update or delete at all. A new `roster_imports` column must be added
  to `private.roster_imports_guard_client()` (it names every protected column).
- **Flow.** `POST /imports { permissionConfirmed: true }` (draft, 7-day
  expiry; shares `roster:import`'s 20 an hour) -> `POST /:id/files/upload-url`
  (signed upload into `imports/<uid>/<import>/<file>-<name>`, minted on the
  counselor's token; only the uploader, only a draft) -> `POST /:id/files`
  (download on the same token, size, sha256, magic bytes, parse and profile;
  a bad file fails by name and the rest go on; up to 20 files and 5,000 rows)
  -> `POST /:id/plan` (template by header fingerprint, then vendor presets
  for a tool the headers name, then presets, then the AI fallback; the import
  moves to `mapping`) -> `PUT /:id/plan` (every edit;
  a plan with problems is stored with them, staging refuses until there are
  none; `saveTemplate: { name }` is "Remember this layout") -> `POST /:id/stage`
  (synchronous, about 30 s for 5,000 rows; a double click gets 409) ->
  `GET /:id/review?section=summary|groups|changes|suggested|invites|skipped|problems`
  and `PATCH /:id/review` (one transaction: `fixes`, `items` confirm/skip/invite,
  `changes`, `patterns`) -> `POST /:id/commit { invitations: N }` (required, and
  equal to the staged count, whenever the import invites anyone: `409 { code:
  "confirm-invitations", count }`; checked again under the lock) ->
  `POST /:id/invitations` -> `POST /:id/undo`. `DELETE /:id` discards a draft or
  review; `DELETE /templates/:id`.
- **Parsing** (`lib/imports/sheet.ts`, `parse.ts`). In a forked child process,
  not a worker thread: a process-wide `--max-old-space-size` (NODE_OPTIONS)
  silently overrides a worker's `resourceLimits`. The child gets its own heap
  flag (256 MB), a 20 s kill, an environment holding only PATH, and no stdout.
  Type from bytes (UTF-8 or windows-1252 CSV; XLSX by its content types; xls,
  xlsm and the rest refused). XLSX: declared sizes (100 MiB in all, 50 MiB an
  entry, 2,000 entries), no external links, no DOCTYPE/ENTITY in any XML part;
  the parser (`read-excel-file/universal`, saxen) then reads only the parts
  that passed, rezipped uncompressed, so it never re-reads the original
  archive and never starts fflate's helper threads. Formulas give cached
  values only. `scripts/smoke/parse-worker.mjs` checks the built child (CI).
  **What comes back is capped too** (`caps.ts`): the heap flag protects the
  child, not the API, and a small XLSX whose cells all point at one shared
  string answers with a copy per cell. So the child counts characters before
  it answers (`MAX_CELL_CHARS` 32,767 a cell; `MAX_PARSED_CHARS` 8 million
  for all of an import's files, each profile keeping its count, registration
  and staging each handing a parse what the earlier files left) and refuses
  by name (`too-large-unpacked`, `cell-too-long`, `import-too-large`); the
  answer never goes back over IPC but as JSON on fd 3, whose bytes the parent
  counts, killing the child past `MAX_PARSE_OUTPUT_BYTES` (32 MiB); and
  `checkOutcome` (zod) checks its shape and recounts before anyone uses it.
- **What the model sees** (`profile.ts`, `mask.ts`, `aiPlan.ts`, module
  `import-mapping`, Haiku through `runStructured`): masked headers, column
  counts and shapes, numeric min/max only for small numbers (at most 2,100),
  a date column's year range, sheets numbered not named, sensitive columns
  left out; wrapped as untrusted data. Never a real text cell, and a header
  only when it reads as a label (`headerIsLabel`: label words, a number of
  at most four digits, and no value inside it). A file with no header row
  makes its first student's row the headers, so a header that holds a value
  (`headerHoldsValue`: a run of joined digits with five or more digits or
  three groups, "Cell 555 123 4567", "DOB 05/14/2008"; or an email), any two
  to four letter words that aren't a label (`<name>`, whatever the case), or
  one shaped like its column (compared without letter case) is masked as a
  cell (`maskHeader`). A row with two such strong signals, or half its
  headers, is masked whole (`headerRowIsData`); a single word shaped like
  its column ("Sport" over "Soccer") is masked alone but never masks the
  row, so a real header row keeps its labels. Its answer is
  filtered to the columns it was asked about and targets on the fixed list;
  a score column's exam comes from the file's header. Two retries, then the
  counselor maps by hand. Spend per import (`onUsage` on `runStructured`,
  `spend.ts`) is capped at 200 cents. It is under the practice's "reading
  uploaded documents" switch (`practiceSettings.ts` `DOCUMENT_MODULES`). AI
  cell cleanup (`import-cleanup`) is deferred: a cell that won't clean is a
  manual fix in review.
- **Vendor presets are unverified guesses** (`VENDOR_PRESETS`, `presets.ts`:
  College Planner Pro and Counselmore; no real export from either). A file
  naming one in its headers maps with its table first (only spellings `PRESETS`
  lacks) as `source: "preset-unverified"`; never a bare GPA, test date, ID or
  parent column. A saved layout stores `preset`. Re-derive from a real export.
  **Deploy order:** either order works; the app's label for the new source is
  preferred first, because an old app draws an empty chip for it. No data
  effect. **Tests:** `import-plan`, `import-match` (unit) and
  `imports-vendor-presets.test.mjs` (integration; fixtures are SYNTHETIC).
- **Sensitive values** (`sensitive.ts`, §7.4): a header naming a never-stored
  category is forced to ignore whoever mapped it (`validatePlan`); an
  SSN-shaped value is dropped and counted; a bare 9-digit value is flagged
  `nine_digit_id`, never blocked.
- **Matching** (`match.ts`; `import_roster_for_matching`): only the
  uploader's own caseload (their students and write collaborations),
  intersected with what the actor may write, so a firm admin staging a
  member's import never matches the admin's wider reach. Email + name:
  matched; email with a different name: suggested, confirmed one by one; name
  + birthday or grad year + school: suggested; else invite or skip. Siblings on
  a parent's email are never merged, matched or invited on their own;
  `stage_import` keeps one invitation per address and the review's "invite"
  refuses a second at the same address. **Across imports and routes**
  (`heldAddresses.ts`): `accept_invitation` moves the held items of every
  pending or revoked invitation from the same counselor at the same address,
  so an address whose such invitation carries a different student's held
  data is skipped at staging, refused when sending, and refused by
  `insertInvitation` (409 `address_holds_other_student`), which every route
  that invites uses (single, New student, resend, Mass invite, pipeline,
  referrals; the old roster send checks per row). Read through the service
  role, filtered to that counselor's own invitations, so imports made in a
  firm they left still count; every read error refuses. The same student is
  the same non-blank full name ignoring case and spacing (`sameStudentName`):
  a re-import or a resend (which carry the imported name) follow the email;
  a nickname ("Sam Lee", "Samuel Lee") or a missing name is someone else.
  `20261024000062` applies the same rule inside `accept_invitation` (another
  invitation's items move only when both name the same student), which also
  closes a race between two routes inviting at the same instant; sends of
  one counselor's imports are serialized by a lease (`import-invites:<id>`,
  409 while one runs). Known limits: an item refused this way is marked
  failed, and Retry refuses it again until the other invitation is accepted
  or its data expires; held data whose invitation the counselor then resends
  under a different name, or that has no name, stays behind once
  `20261024000062` is applied and expires; the old roster flow's own rows
  still follow the address as before.
- **Staging defaults** (`stage_import`, `private.import_assess`): old values
  read with `import_current_value`; equal values dropped (3.8 = 3.800); rows
  already on the record dropped and counted, near matches kept back as
  `possible_duplicate`; an empty field fills (`auto` on a high-confidence
  email match, else `accept`); a value an earlier import from the same
  `source_system` or template wrote, unedited since, is `accept`; anything
  else `keep_old` (an unknown author counts as the student), except a value
  the student's onboarding questionnaire wrote and nobody changed since,
  which is `accept` with old source `intake` (`private.intake_owns_current`,
  the same rule as Ready to apply; a review fix reads it the same way).
  Conflicting values in one file are one change flagged `conflict_in_file`
  with its `alternatives`. `student_academics.gpa_band` and the `profiles`
  and `awards` rows are on `import_fields` for the questionnaire only: no
  column maps to them (`QUESTIONNAIRE_ONLY` in `lib/imports/fields.ts`,
  refused by `validatePlan`), though `values.ts` validates their types and
  `import_row_presence` knows the award key (name and year).
- **Invitations** (`invitations.ts`): only the uploader sends (accepting makes
  the inviter the counselor), so a firm admin gets 403. Items are claimed
  (`invite_state = 'sending'`, SKIP LOCKED; a claim older than ten minutes
  can be retaken), never-tried addresses first; the invitation row is inserted
  and tied to the item before the email goes out (`insertInvitation`, then
  `import_link_invitation`, then `emailInvitation` with the Resend
  idempotency key `import-invite/<item>/<invitation>`); 25 per request; the
  `invites` quota (100 a day, 50 for an account under 14 days), charged only
  after the batch's held addresses were read. **Meridies looks once per
  counselor** (`inviteReview`): when the invitations their saved imports have
  sent or still hold, with this import's, pass 50 and none of their imports
  is approved yet, the import is saved but its invitations wait
  (`invites_held_reason = 'first-import-review'`, written through the
  service role) until Meridies sets `invites_approved_at` on any one of their
  imports by hand, which releases all of them, earlier ones included; one
  email goes to `ACCESS_REVIEW_EMAIL`. Splitting a list or saving a one-row
  import first doesn't skip it. Counted over every import whose counselor is
  the uploader, never on the caller's RLS client (which hides imports made in
  a firm they left, and a member's solo imports from a firm admin): through
  `public.import_invite_review` when `20261024000061` is applied, else on the
  service role, and held when it can ask neither. Checked after each commit
  request and again before every send; `20261024000061` also makes
  `request_import_commit` and `import_claim_invites` apply it (either deploy
  order, not in `REQUIRED_SCHEMA`). Items a caseload transfer brought count
  toward the receiver's 50. The old roster send (`/roster/imports/:id/send`)
  answers 409 `use_import` for a practice with the Import page, so it is no
  way around the review. Mass invite and single invites are not import
  invitations and carry no file's data: the daily `invites` quota (and Mass
  invite's 10 sends an hour) is their only volume limit.
- **Retention** (`retention.ts`, `import_retention`), every sweep, not behind
  `IMPORT_HOLD_EXPIRY_ENABLED`: drafts and reviews expire after 7 days with
  their staged values; never-sent invitations' data expires 14 days after the
  save, sent ones' when the invitation does; matching dead for ten minutes
  returns to mapping; masked samples go at commit; raw files once an import is
  saved, undone or expired; objects nobody registered after 24 hours (through
  the Storage API on the service client). Skipped before the migrations;
  isolated, so it never fails the sweep's heartbeat. The 30-day expiry of
  accepted, waiting data and its warnings stay behind the flag.
- **Ready to apply** carries each student's current `gpaScale`, and
  dismissing an entry (every change `reject`) needs no typed name. The
  name check's 409 (`name-confirmation-required`) carries its sentence as
  `error`, the shape every client reads (and as `message`).
- **Not built** (v1.0): AI cell cleanup; pausing invitations on bounce or
  complaint rates (§6.5) and the §12 metrics (counts are in `stats` and
  `job_result`); PDFs (v1.1); direct Google Sheets; shared starter templates;
  `high_school` and `grad_year` as import targets (matching keys and the
  invitation's grad year only); template management beyond list and delete;
  a database-held pilot list. Header presets and source-system detection are
  deliberately conservative until real exports arrive (spec §13).

## Safe coding standards

- TypeScript strict — no `any`
- ESM imports with `.js` extensions (`import { env } from "./env.js"`)
- Zod at every boundary, `.strict()` on request bodies
- Thin route handlers — logic in `src/lib/`
- Always authenticate **and** authorize
- Never log secrets; never return stack traces or key hints to a client.
  Every `err` in a log line goes through `serializeErr` (`lib/requestLog.ts`):
  type, redacted message and stack, `code`/`status` only, so a PostgREST
  `details` or an SDK's request echo never lands in Railway. `redactText`
  strips emails, bearer tokens, JWTs, API keys, phone numbers and query
  values; use it on any free text you log outside `err`, and log a
  user-supplied URL as `logHost(url)`. Never log a body, a prompt or essay text.
- Never commit `.env` — keep `.env.example` current
- **Text a user supplied is scanned in linear time.** Node serves every
  tenant from one thread, so a regular expression that rescans the rest of
  its input from every position (a quantified run followed by something that
  may be missing: `/<[^>]+>/`, `/<a[\s\S]*?<\/a>/`, `/[ \t]+\n/`,
  `/\s*@\s*/`, `/[^\s@]+@[^\s@]+\.[^\s@]+/`, `,(?![^(]*\))`, `/x[^>]*y/`,
  `/[chars]+$/` unanchored, nested `(a+)+`) is a denial of service when the
  text is a pasted link's page, an uploaded document, a Mass invite paste, an
  import cell or header, an AxIS message or a model's streamed reply. Use the
  scanners in `lib/linearText.ts` and `lib/imports/textShapes.ts` (each names
  the expression it replaces and is checked against it on random input), cap
  the input before matching (a window for log redaction, `MAX_HEADER_CHARS`
  (500) on an import header, cut when the sheet is read), or anchor and bound
  the pattern so each position does a bounded amount of work; two `\s*` around
  an optional group (`free\s*(and|&)?\s*reduced`) is the same quadratic shape.
  Linear is not enough when the input is amplified: bound the work on what is
  parsed, not only on what was uploaded. Document text (`lib/documentText.ts`)
  inflates `word/document.xml` to `MAX_XML_BYTES` (2 MB) at most, reads a .txt
  up to `MAX_TEXT_FILE_BYTES` (1 MB), and treats text past `MAX_TEXT_CHARS`
  (200,000) as unreadable, because a 37 KB archive used to expand to 19 MB and
  cost over a second of parsing per request. A zip entry is never inflated
  just to see that it is there: a contract's DOCX check (`sniffContract`) finds
  `word/document.xml` in the central directory with `zipEntry`
  (`lib/fileSniff.ts`) and inflates nothing, because fflate's `unzipSync`
  decodes a whole entry whatever size it declares (an entry declaring 1,000
  bytes that inflated to 256 MiB took 0.6 s, about 20 s at the 10 MB cap; bug
  sweep 2026-11-28, C5). `documents.size_bytes` is the
  client's word: read a Storage object with `downloadCapped`
  (`lib/storageDownload.ts`), which streams and stops past the cap, never with
  `download()`, which buffers the whole object (up to the bucket's 50 MB)
  before anything can look at its length. A new scan of such text gets a unit test that feeds
  the worst case and asserts it finishes in well under 100 ms
  (`test/unit/regex-dos-helpers.ts`); `test/integration/regex-dos.test.mjs`
  runs the review's attacks against the API and checks `/health` still
  answers while each one is in flight.
- **Name a status set once.** When code asks "is this row still in play?" in more than one place, the answer is a
  named list and a predicate beside the row's type (`OPEN_AGREEMENT_STATUSES` / `isOpenAgreement`,
  `OPEN_ROW_STATUSES` / `isOpenRow` for activity drafts, `ACTIVE_CLOSURE_STATUSES` / `isActiveClosure`), used by the
  check and by the conditional update's `.in("status", [...])` alike, so the two can't drift.
  `test/unit/open-statuses.test.ts` walks every status of each type.
- CORS is an allowlist from `CORS_ORIGIN` — never `*`
- Every answer says `Cache-Control: no-store` (`app.ts`; a route may set its own). So browser code calling this API must
  not pass `cache: "no-store"` to `fetch`: Chrome then ignores its preflight cache, and every call pays an OPTIONS round
  trip first (preflights are otherwise kept for two hours, per URL)
- Treat model output as untrusted user content

## Caseload transfer

Spec: `docs/superpowers/specs/2026-10-15-caseload-transfer-design.md`.
Migrations `20261023030001`-`3` (runbook in `DATABASE_MIGRATION_INSTRUCTIONS.md`),
code `lib/caseloadTransfer.ts`, routes in `routes/management.ts` and
`routes/firms.ts`.

- **Who.** A firm owner or admin (approved), moving a member's students to
  other approved members of the same firm. The from side may be pending or
  revoked; every receiver passes the approval gate
  (`private.caseload_can_receive`). Only the owner transfers the owner's
  students. A solo counselor is refused ("Start a firm..."). Not in the AxIS
  catalog.
- **Routes.** `GET /management/consultants/:id/transfer-preview`,
  `POST /management/consultants/:id/transfer` (`{ mode: "one_person", toId }`
  or `{ mode: "per_student", assignments: [{ studentId, toId }] }`, at most
  500; `notifyStudents` default true, `removeAfter`, `includePracticeItems`,
  `practiceToId`), `GET /management/transfers`,
  `GET`/`PATCH /firms/mine/caseload-policy`. Before the migrations they answer
  503 `caseload_transfer_unavailable`.
- **One transaction** (`transfer_caseload`, SECURITY DEFINER): every row about
  a moved student that the old counselor owns and that would cascade with
  their account moves (meetings, notes, reports, messages, research runs,
  outcomes, the student folder with its subtree, documents and links,
  supplement Doc rows, accepted invitations); open work moves. A document or
  link moves only when it is about a moved student (to that student's
  receiver) or has no student and is filed in the moved folder tree (with
  the tree); one about anybody else filed in that tree stays with its owner,
  unfiled, and is counted as `attention.keptFiles` (`20261024000082`); one
  about another moved student goes to that student's receiver unfiled, as
  does a moved file whose folder isn't the receiver's afterwards, both
  counted as `attention.unfiledFiles`. All of that unfiling runs before any
  folder moves. Nothing files a document or link about one student anywhere
  in another student's folder tree, or moves a folder that holds one there:
  the files routes and the Drive/OneDrive import refuse it
  (`assertSameStudentTree` in `routes/files.ts`), and so does the database
  for PostgREST writes and races (`20261024000083`, 23514); scheduled sends
  and queued parent alerts are cancelled; a group meeting moves only when
  every attendee goes to the same receiver; held import data moves into a
  carrier import owned by the student's receiver (no import function
  changes). Practice items (pending invitations, imports, templates, the firm
  pipeline rows they made) move only with the whole caseload and when the
  consultant is leaving, and not while one of their imports is saving or its
  invitations are being sent (a fresh step-2 `sending` claim finishes only for
  the uploader): 409, try again in a few minutes. "Transfer and remove" removes the member inside the
  same transaction. A transfer is recorded in `caseload_transfers` /
  `caseload_transfer_students` and `audit_log`.
- **No addresses from SQL.** The functions return ids and names; the API
  reads the addresses of exactly the returned ids on the service client after
  the commit, to mail the receiver, the old counselor and each active,
  non-alumni student (templates `caseload-transfer-*`). Guardians are not
  emailed.
- **Hand-kept table list.** `caseload-transfer.test.mjs` fails when a new
  cascading counselor-owned column appears on a student table that the
  transfer doesn't handle and that isn't on its "stays" list. Decide it there.
- **Both consultants' view.** `caseload-transfer-access.test.mjs` builds a
  realistic firm (`caseload-transfer-fixture.mjs`: ten students with guardians,
  notes, meetings, Storage files in the student folder and a subfolder, tasks
  with stages, a college list with recommendations and a result, essays with
  versions and marks, scheduled sends, a pipeline contact; every address
  `@transfer-test.local`, removed at the end), moves one student, a split and
  the rest, and checks table by table that the receiver reads and edits what
  the old counselor could and the old counselor reads nothing (API 404,
  PostgREST empty), then removes the student-less consultant with a plain
  Remove (their pipeline goes to the owner) and closes their account.
- **Storage follows the files** (`20261116000001`). The documents bucket's
  select/delete policies honour `storage.objects.owner_id`, so the transfer
  re-points the objects of the documents it moves (the migration backfills
  earlier transfers): the old counselor can't list, download, sign or delete
  them afterwards. Step l) also moves a student-linked firm contact's creator
  (`counselor_id`, which cascades on account deletion), and
  `remove_firm_member` hands a leaving member's firm pipeline stages and the
  contacts they made or own to the firm owner (counted in the
  `firm.member_removed` audit row).
- **Temporary delegation** is specified in the spec (§13) and not built.

## Teams, guardians, delivery status, data rights, monitoring

- **Firm teams.** `profiles.firm_id` can't be updated by clients, so firms
  change through SECURITY DEFINER functions: `create_firm`,
  `accept_firm_invitation` (the invite's email must match the account; seats
  are enforced), `set_firm_member_role` (the owner's seat never changes),
  `remove_firm_member` (the owner can't leave; a member who still has
  students, archived included, is refused with 409 `caseload_not_transferred`
  until their caseload is transferred or an owner/admin releases them with
  `?releaseStudents=true`). Routes: `/firms`, `/firms/mine/{members,invites}`,
  `/firms/mine/caseload-policy`, `/firms/join`. Invitation tokens are stored
  as sha256 only; the app page for the link is `/join-firm/<token>`.
  `firm_members` is read-only to clients (no insert, update or delete grant,
  no write policy), and a client updates only a firm's branding columns
  (`name`, `website`, `logo_url`, `logo_updated_at`, `banner_url`, the
  accent): `owner_id`, `seats` and `plan` change only inside those functions,
  and a client inserts no firm row (`create_firm` makes it;
  `20261024000021`). A firm_members row is what makes someone a member to
  `firm_consultant_students`, `can_assign_work` and the staff blast, so it
  must never be writable by an admin directly.
- **Guardians.** A student may add a guardian, but one they add starts with
  `alerts_enabled = false`, and only the counselor side changes or removes a
  guardian (`private.can_manage_guardians`). Otherwise a student could redirect
  the parent alerts their counselor sends.
- **Delivery status.** `POST /webhooks/resend` (Svix signature,
  `RESEND_WEBHOOK_SECRET`) and `POST /webhooks/twilio/status`
  (`X-Twilio-Signature`, `TWILIO_AUTH_TOKEN` over `PUBLIC_API_URL`) move
  `message_deliveries` to delivered / bounced / failed; a status never moves
  backwards. With `PUBLIC_API_URL` set, every SMS asks Twilio to report there.
  What the app shows (`lib/inviteDelivery.ts`): `GET /invites` and
  `/invites/building` carry `delivery` (`{ status, channel, at, deliveredAt,
  reason }` or null) per invitation, from `message_deliveries.invitation_id`
  (`20261018000002`, read on the caller's client under
  `message_deliveries_invitation_counselor`; the invite email stamps it).
  `GET /communication/:id/messages` overlays each attempt's live status the
  same way. The status is the row's own: a row only `sent` is never reported
  delivered, and `reason` (bounced/failed only) never names a server setting.
  **Apply `20261018000002` to light up delivery status.** Until then invites
  work and show "Pending": the list reads `delivery: null`, and the delivery
  row insert (`lib/deliveryInsert.ts`) retries without `invitation_id`
  when the column is missing (42703 / PGRST204), remembering that for five
  minutes per process so each send doesn't fail first. It is deliberately not
  in `REQUIRED_SCHEMA`. `meeting_id` (`20261023090001`, meeting invites) gets
  the same treatment, each column cached on its own, and a row whose meeting
  was deleted mid-send is kept without the link.
- **Data rights.** `GET /account/export` (self) and
  `GET /account/students/:id/export` (counselor) read through the caller's RLS
  client, so an export holds exactly what that person can already see (the
  counselor's export of a student includes `recommendations` and `research_runs`;
  the student's own export holds neither, but adds their own Forums posts as `records.forum_posts`, `FORUM_COLUMNS` only). The list-builder learning tables are in
  no export, by that rule: no client can read them (see "List-builder learning").
  **AxIS chats** (`lib/axisChatExport.ts`; no migration) are in all three exports, in four parts: the chat
  (`ai_conversations`), its messages, its action cards (`axis_actions`) and its attached files, each file row with
  the text the server read from it (`extracted_text`, `extract_kind`, `extract_cut`; never the file's bytes). Every
  chat table is owner-only, so an export only ever holds the caller's own chats: the self export has all of them
  (`practice.axisChats`, `axisChatMessages`, `axisChatActions`, `axisChatFiles` for a counselor; `records.axis_chats`,
  `axis_chat_messages`, `axis_chat_actions`, `axis_chat_files` for a student, whose chats predate `20261024000051`),
  and a student's export (per student and each batch entry, so the app's zip gets one CSV per part) has the caller's
  chats whose `student_id` is that student, the rule of the app's chat list for a student. That is the student a
  chat was last about, so a chat filed under one student can mention another the counselor sees. A student's own
  export never holds their counselor's chats about them. Rows are as stored, read in pages: the chats by owner (and
  student) named in the query, then the child parts by their chats' ids (`conversation_id`, indexed on each), 100 ids
  a query under one row cap per part (`readByChats`), so the read never walks other users' rows; ordered oldest chat
  first with each chat's rows together.
  File rows are read 50 a page and their text is budgeted (`FILE_TEXT_BUDGET`, 20 MB of UTF-8, over by at most a
  page): past it the files part stops (`readPaged`'s `stop`) and is listed in `truncated`. The app needs no change:
  its PDF and Word files read every key of `records` / `practice` (titled "Axis chats" and so on until it names them).
  Test: `test/integration/account-export-axis.test.mjs`, `test/unit/axis-chat-export.test.ts`.
  **Bulk export** (`lib/studentExport.ts`, `lib/csv.ts`, `lib/driveExport.ts`; no migration):
  `POST /account/export/students` `{ studentIds }` (1-25 uuids, counselor, approved only like the
  per-student export) returns, per id on the caller's caseload (`caseloadStudentIds`, past 250 the same
  rule asked about these ids), the per-student export's JSON, a CSV per table with rows plus `profile`
  (`toCsv`: RFC 4180, CRLF; any string cell starting with `= + - @`, tab or CR, after leading white space
  or as a full-width look-alike, gets a leading `'`; typed numbers are left alone) and `documents` (name,
  kind, path, link). Any other id, another practice's student or a random uuid, is exactly
  `{ id, status: "not_found" }` and is never read. File bytes are never included (`filesIncluded: false`,
  `filesNote`). Cost-based limit: one unit per distinct id from 1,000 an hour (40 batches of 25, so a roster of up to 1,000
  exports in one sitting; the app (11c) can loop the whole roster) (`account:export-batch:<id>`,
  `consumeUnits`, spent before reading, also when refused: 429 `export_rate_limited` with
  `retryAfterSeconds` and `Retry-After`, an hour, the window's longest wait); it never touches
  the per-student export's 60 an hour. **Every export table read is paged** (`lib/pagedRead.ts`:
  1,000 rows a page in primary-key order, `ORDER_KEYS` for the tables keyed by student, until a short
  page or 5,000 rows a table), because PostgREST's `max_rows` (1,000) silently cut each read before; at
  the cap a one-row probe decides, and only a table really cut is listed in `truncated` (in the student's
  JSON, on the batch entry, and `truncated: [{ id, tables }]` on the batch; the self export lists
  `roster` / `practice.*`). This applies to all three exports. **Size**: a batch answer is at most
  20,000 rows and 10 MB of JSON plus CSV. A student over that alone (their read stops early,
  `pageGuard`) is `{ id, status: "too_large" }` and the batch goes on: **the app (11c) then fetches that
  student with `GET /account/students/:id/export`**, which has no batch cap (its 60 an hour applies).
  Students that each fit but not together make the batch 413 `export_too_large`: retry with fewer.
  Paging stops only on an empty page (never a short one, so a lower `max_rows` can't cut a table), but
  offset paging is not snapshot-consistent: a row inserted or deleted between pages can be duplicated or
  missed at a page boundary. **For 11c:** the `GET /account/students/:id/export` fallback and the self
  export have no size guard (up to 5,000 rows for each of the ~60 tables).
  `POST /account/export/drive` `{ studentIds }` or `{ scope: "roster-summary" }` (whole caseload, at most
  250, else 413 `roster_too_large`; 10 an hour) creates ONE Google Sheet "Meridies export <date>" in the caller's Drive under the
  existing `drive.file` scope (multipart CSV upload converted to Sheets): name, email, grad year,
  status, counts of colleges, tasks, documents, essays and meetings. `{ webViewLink, title, rows, skipped }`
  (`skipped`: students whose profile row the caller can't read, left off the Sheet);
  409 `drive_not_granted` (not connected, reconnect needed, or no drive.file), 502 `drive_failed`, 503
  `drive_unavailable` (no Google settings). Only the HTTP status is ever logged, never the CSV or a
  token; no path segment carries a token, so `lib/requestLog.ts` needs nothing. `DRIVE_EXPORT_FAKE=fixture`
  (development/test only, refused at boot otherwise) stands in for Google from the caller's
  `integration_tokens` row (`account_email` starting `drive-fail` answers 502). A shared (collaborator)
  student's profile row is not readable through profiles RLS, so their export has `profile: null` and
  the Sheet leaves them out (counted in `skipped`). Tests: `test/unit/csv.test.ts`, `export-paging.test.ts`, `student-export-batch.test.ts`,
  `drive-export.test.ts`, `test/integration/account-export.test.mjs` (API with `DRIVE_EXPORT_FAKE=fixture`).
  `DELETE /account` (body `{"confirm":"delete my account"}`) deletes the auth
  user; a counselor with an active roster or an owned firm is refused, and a
  firm member with any student, archived included, is told to ask an owner or
  admin to transfer them.
  The checks are `deletionBlocker` (`lib/accountDeletion.ts`), each a 409 with a code: `caseload_not_empty`,
  `owns_firm`, `stripe_connected`, `billing_history` and `signed_agreements_kept` (probed: only on a database with
  the agreements tables). A read that fails is a 503, never a guess. **`stripe_connected` is a new refusal on `DELETE /account`
  too**: a solo practice whose `practice_stripe_accounts` row has `charges_enabled = true` is told "disconnect
  Meridies in your Stripe dashboard first, then try again". Stripe's `account.application.deauthorized` webhook sets
  `charges_enabled` false, which unblocks; an onboarding never finished never blocks; a firm's account is the firm's
  (its owner is already refused). **`billing_history` is new too**: invoices, payments and credit refunds RESTRICT
  their package, and deleting the profile cascades its contacts and their packages, so an account with any of them
  (on a contact whose `counselor_id` is the account, firm or solo) could never be deleted: the cleanup steps would run
  and the auth user deletion would then fail. It is refused up front with "Your account has invoices or payments on
  record, which Meridies has to keep. Ask the team to close it for you." (fail-closed on a read error, ignored on a
  database without those tables). **Self-service closure is therefore not possible with billing history**: the team
  closes such an account by hand (the records have to be kept), and the app should say so. **Runbook, a stuck row**
  (the counselor disconnected in Stripe but the webhook never arrived): check the account in the Stripe dashboard, then
  as `postgres` `update public.practice_stripe_accounts set charges_enabled = false, updated_at = now() where
  counselor_id = '<profile id>';` and ask them to try again. `deleteAccount` is the one deletion path (AxIS trash
  first, 503 if that fails, the `account.deleted` audit row with `via`, the AI counters, then the auth user).
- **Leave Meridies: closing with a 30-day grace period** (`20261111000004`, `lib/accountClosure.ts`, routes in
  `routes/account.ts`). Counselors only, open to a pending account (`allowPending`). **Nothing is deleted or
  disconnected when they ask: the account keeps working, read and write, Google/Microsoft connections included,
  until the actual purge.** `GET /account/closure` answers `{ status, requestedAt, purgeAfter, daysLeft,
  purgeEnabled, blockedReason }`, `status` one of: `"none"` (never asked, or cancelled; the rest null), `"pending"`
  (waiting for its date, or being deleted right now; `daysLeft` is 0 once due), `"on_hold"` (the purge found a
  blocker: `blockedReason` says what, `purgeAfter` and `daysLeft` are null, and nothing happens until the counselor
  fixes it and confirms again, or cancels). `purgeEnabled` is the env flag, so the app can say automatic deletion
  isn't switched on. `POST /account/closure` with `{ "confirm": "CLOSE" }` (exact; strict body; 10 an hour) runs
  `deletionBlocker` (same 409s as `DELETE /account`), then writes the row with `purge_after` = now + 30 days (201),
  emails the counselor at their sign-in address (the date in their time zone, cancel from Settings, export first; no
  student names; template `account-closure-requested`) and writes `account.closure.requested` to `audit_log`. A
  second request while one is pending answers it again (200, no email); after a cancel, or from `on_hold`, it starts a
  fresh 30 days with a new email (201; `account.closure.reopened` for the latter). `DELETE /account/closure` cancels
  (200 `{ status: "none" }`, email `account-closure-cancelled`, which names the old date only for a pending closure,
  never the past date of one on hold), 404 `no_closure` when none is open, 409
  `closure_in_progress` while a purge is working on it; a row stuck in `purging` for over an hour (a crashed run) can
  be cancelled (conditional on the `updated_at` read). `account_closures` has RLS (a counselor selects their own
  row) and the approval gate; there is no client write grant, so the API reads and writes it with the service role
  keyed by the caller's verified id.
  **The purge** is `POST /internal/account-closures/purge` (CRON_SECRET, constant-time; lease
  `account-closure-purge`, 15 minutes; heartbeat `account-closure-purge`). **It is OFF**: unless
  `ACCOUNT_PURGE_ENABLED` is exactly `true` (any other value is off; it never fails boot) it answers `{ ran: false,
  reason: "purge_disabled" }` and touches nothing, heartbeat included. When on, for at most 5 rows a run, oldest due
  first (pending with `purge_after` <= now, or `purging` untouched for an hour after a crash, never sooner): a
  conditional claim to `purging` on the row as read (a cancel in between wins); the profile must be a counselor (else
  `failed`, never deleted); `deletionBlocker` again (a block marks the row `failed` with the reason in `last_error`,
  writes `account.closure.blocked`, emails nobody, and the account stays); `account.closure.purging` in `audit_log`
  (if that insert fails the row is `failed` and nothing is deleted); the Google/Microsoft tokens revoked and
  forgotten with the `integrations` rows (`revokeConnections`: best effort per provider, a failure logged without
  the token); `deleteAccount` (the `DELETE /account` path, `via: "closure"`); then `account.closure.purged` (with
  `connections: { forgotten, revokedAtProvider }`, or `{ error: true }` when the revoke threw; Microsoft has no
  revoke call, so only Google can appear in `revokedAtProvider`). Right before the deletion the row is re-checked as
  still `purging` (else `account.closure.skipped`, nothing deleted). The closure row cascades with the profile, which
  is why the outcome is in `audit_log`; a deletion that fails marks the row `failed` (on hold) and nothing retries it
  until the counselor confirms again. **A deletion that fails after the revoke leaves the account intact but its
  Google/Microsoft connections revoked** (the counselor reconnects them in Settings if they stay); every precondition,
  billing history included, is checked before anything is revoked or wiped, so a blocked account loses nothing.
  Students of the account stay (`profiles.counselor_id` is set null). **Deploy order:** the migration first is best,
  either is safe; not in `REQUIRED_SCHEMA`. Without the table the routes answer 503 `account_closure_unavailable`
  and the purge (when on) answers `{ ran: false, reason: "migration-not-applied" }`. **The heartbeat row is not
  seeded** (with no cron it would read overdue on `/internal/status`, and a disabled run doesn't beat): when the flag
  is switched on (with the cron), add it: `insert into public.job_heartbeats (job, expected_every) values
  ('account-closure-purge', '1 day') on conflict do nothing;`.
  **Not verified:** Stripe Connect against Stripe (no Stripe locally: the 409 is tested on table rows), a real Google
  token revoke (no tokens or `INTEGRATION_TOKEN_KEY` locally), real email delivery (Mailpit only), and the purge
  on production data. Tests: `test/unit/account-closure.test.ts`, `test/unit/account-closure-purge.test.ts` (the
  purge on an in-memory client), `test/integration/account-closure.test.mjs` (`PURGE_API_URL`: a second API with
  `ACCOUNT_PURGE_ENABLED=true`; that section runs only with it, against counselors the suite makes).
- **Monitoring.** Every scheduled job writes `job_heartbeats`.
  `GET /internal/status` (CRON_SECRET) answers 503 and lists the overdue job
  when one hasn't run cleanly within twice its interval. It also lists as
  `failing` any job whose last run failed or was degraded (last error newer
  than last clean run); for a job that runs daily or less often (the monthly
  Scorecard load, weekly event discovery) that alone makes
  it 503 with `status: "failing"`, because waiting for "overdue" would mean
  weeks of silence (`summarizeHeartbeats` in `lib/heartbeat.ts`). A frequent
  job's single failure is listed but left to the overdue rule. The error text
  stays in the table, never in the response. Point an uptime monitor
  at `/health` (public) and `/internal/status` (with the bearer header).

## Tests and CI

- `npm test`: unit tests (`test/unit`, Node's test runner via tsx) for the pure
  rules: search ranking and sanitising, fit and odds, Scorecard/IPEDS/curated
  mapping (against a recorded real Scorecard response in `test/fixtures`; the
  extended fields, the field reference, the degrade paths and the status
  summary in `scorecard-extended` and `college-official`), the
  essay guardrails, the link guard, payments (`payments-credit`, `payments-card`),
  card payments (`stripe-connect`: events to actions, the payment row, idempotency,
  pay links, the SDK's signature check; `stripe-unavailable`: the routes and the pay
  page with card payments off, and the migration probe), class rank, proposals, webhook
  signatures, heartbeats, the context layer (allowlist, packing, feature
  profiles, coherence material, consumers), and research (`research-brief`,
  `research-citations`, `research-extract`, `research-run`,
  `research-boot-guard`, `research-repeats`: the brief and identity filter, the
  citation keeper, the answer parser, the match validation, the boot check and
  the repeat rule), the
  counselor approval gate (`access`, `access-review`, `service-callsites`),
  the questionnaire sync's read side and activity-type list (`intake-sync`),
  caseload transfer bodies and answers (`caseload-transfer`), campus photos
  (`college-photos*`), /health's key check (`anthropic-key-check`), DEEP_MODEL's
  request on Sonnet 5.5 (`structured-outputs`: structured outputs instead of the
  forced tool, the schema conversion, refusals and cut-off answers, against a
  stand-in Messages API), the
  import pipeline (`import-*`: parsing and the zip guard, the capped
  child process, profile and masking, sensitive values, the plan and presets,
  the AI mapping with its spend, rows and matching, values, rollout),
  meeting invites (`ics`, `meeting-invites`, `email-attachments`,
  `delivery-insert`), the meeting calendar owner rule (`meeting-calendar`),
  the ownership checks in code (`ownership-guards`:
  who archives, which acceptance is trusted, which frozen recipients a
  scheduled message may still reach), linear-time text scanning (`linear-text`, `mass-invite`,
  `import-text-shapes`, `regex-dos`: each scanner against the expression it
  replaced on random input, and the worst cases under 100 ms), document storage
  paths (`storage-path`), the hand-in AI rule (`submissions`), reminder
  destinations (`studentReminders`), the streamed-answer essay gate
  (`prose-guard`), the name and class-year shapes and proxy hops
  (`identity-proxy`), and AxIS (`axis-*`: understanding, risk, ledger, retrieval, grounding, the
  loop and engine against a scripted model, and the fail-safes).
- `npm run test:integration`: persona suites (`test/integration`) against a
  local Supabase and a running API, as real counselor and student accounts,
  including `context-layer`, `context-documents`, `research-tables` (RLS and
  hidden tasks), `research-api` (the routes, with the test double),
  `research-repeats` (the same suggestion across runs),
  `intake-sync` and `intake-held-backfill` (the questionnaire, every field
  and rule, against held imports, and the backfill),
  `meeting-invites` (emailed calendar invites), `meeting-calendar-owner`
  (forged owners and calendar pointers, read-only collaborators),
  `submission-hardening` (a hand-in can't read another object, skip the AI
  rule, flood the counselor or re-run Submit), `student-reminders`
  (reminders reach the student only), `college-photos`,
  `ownership-rls` (each table-level path a signed-in user could take
  straight through PostgREST, tried as the attacker, beside the path that
  still works),
  `college-official` (the federal figures on extras and Compare, on the rows
  the fixture load writes, and a failing Scorecard heartbeat), the
  approval gate (`approval-db`, `approval-api`, `approval-review`,
  `approval-jobs`), the import pipeline (`imports-*`; step 2's
  `imports-step2-api`, `-rls`, `-malicious`, `-dedupe`, `-invites`,
  `-retention`, `-guard`, `-security`, with the API on `IMPORTS_ROLLOUT=all IMPORTS_AI=off`),
  `caseload-transfer` (every persona, every table that follows a student,
  removal, the firm setting), `caseload-transfer-access` (a realistic firm moved
  in three steps, seen as the old and the new counselor), `regex-dos` (the regular-expression attacks:
  a student's document, a Mass invite paste, an import file and its header
  row, a .docx that inflates to 19 MB and a 10 MB .txt registered with no
  size, each read six times at once; `/health` keeps answering while each
  runs), `security-guardrails` (a spoofed
  X-Forwarded-For, `/chat` refused to students in the API and in RLS, link
  digests and keep-out-of-AI) and `security-guardrails-followup` (a class
  year or name written through PostgREST, the counselor drafts refused to
  students, a late digest on a kept-out link, the student's practice switches
  function, `fromResearch`). AxIS's outside-content rule needs a model, so
  it is covered by `axis-engine` and `axis-ops` against a scripted one. `npm run test:imports-load` (pre-release) commits
  and undoes 5,000 rows and stages 5,000 more through the API; `npm run
  test:caseload-load` checks 500 students in one call. The harness's `user()`
  approves the counselors it makes;
  pass `{ approved: false }` for a pending one.
- `npm run test:perf`: the 60-student speed test (B14,
  `test/integration/perf-roster.mjs`; not a `*.test.mjs`, so the persona run
  doesn't pick it up). It seeds one firm owner with 60 fully populated students
  (academics, polygon, activities, awards, essays, 8 colleges, 4 tasks with
  dated steps, deadlines, a meeting, a guardian, a work item each), two firm
  members, 60 pipeline contacts with 20 billed, Management tasks, pending
  invitations and saved events, plus three other practices of the same size,
  because a counselor's pages must not slow down as other practices grow. Then
  p50/p95/max and row counts per endpoint and per page (Overview, Calendar, My
  Work Queue, Contact Pipeline, Management, and the Payment Tracker), a page
  timed as the layout's `/students` followed by its own calls together.
  Requests are paced under the in-process limit and every route's DB limit, so
  a 429 never passes as a fast answer. Report only, writing
  `perf-roster.json`; `PERF_ENFORCE=1` exits 1 when a page's p95 reaches
  `PERF_BUDGET_MS` (500). It leaves its rows behind: `supabase db reset` after a
  local run. `test/unit/fanout-limits.test.ts` checks every list read on those
  pages carries a DB-backed `limit()`.
- `scripts/seed/e2e-stack.mjs` (`npm run seed:e2e -- [--students 60] [--roster 12]`):
  the seed the app's signed-in Playwright workflow runs against a throwaway
  local stack. It prints `KEY=value` lines for `$GITHUB_ENV`: `E2E_COUNSELOR_*`
  (firm owner, populated roster and pipeline, for read sweeps), `E2E_MEMBER_*`
  (same firm, seat `counselor`, not an admin), `E2E_WRITER_*` and
  `E2E_WRITER_MEMBER_*` (a second firm for specs that change things),
  `E2E_BILLING_*` (a solo counselor holding only the Payment Tracker scenario in
  `scripts/seed/billing-scenario.mjs`, whose hand-worked figures
  `test/unit/seed-scenario.test.ts` checks against `deriveAccount`),
  `E2E_STUDENT_*` and `E2E_STUDENT_ID`, `E2E_JOINER_*` with `E2E_JOIN_TOKEN` and
  `E2E_JOIN_CONTACT_ID` (a pipeline contact's invitation, for the "contact
  becomes a student" check), `E2E_PERF_*`, and `E2E_STACK=local`. Passwords are
  random per run. Rows go in through PostgREST as the counselor, firms through
  `create_firm` and a firm invitation; psql only for bulk auth users,
  `counselor_id`/role/approval and Meridies-wide Events Hub rows. It and the
  speed test refuse any `SUPABASE_URL`, `DB_URL` or `API_URL` that isn't
  localhost, and anything naming the production project, with no override
  (`scripts/seed/local-only.mjs`): they create approved accounts with the
  service-role key. A `DB_URL` may carry only `sslmode`, `connect_timeout`
  and `application_name` (libpq's `host`, `hostaddr` and `service` keywords
  beat the URL's host) in the one shape libpq and WHATWG parse alike, and
  psql runs with `-X` (no `~/.psqlrc` or system startup file, which could
  `\connect` elsewhere; `psqlArgs`), without `PSQLRC` or any `PG*` variable
  but `PGPASSWORD`, `PGPASSFILE`, `PGSSLMODE`, `PGCONNECT_TIMEOUT` and
  `PGAPPNAME` (`psqlEnv`), and only as `psql` (`PSQL` must name a psql;
  `psqlBinary`), so every host it can reach is this machine. `test/integration/e2e-seed.test.mjs` runs each helper and
  reads the result back through the API.
- `.github/workflows/ci.yml` runs on every PR: actionlint over the workflows
  (every action pinned to a commit); typecheck, build, unit tests (including
  `migration-plan`, the plan reader against CLI output captured in
  `test/fixtures/supabase-cli`, and `migrations-workflow`, the rules
  `migrations.yml` must keep); then a throwaway Supabase with every migration
  (CLI 2.121.0, the version that applies to production), the plan reader run
  against that CLI's real output, an RLS-on-every-table check, the fixtures, and the persona suites, with the API started under
  `RESEARCH_FAKE=fixture` so research runs without a model or the web. After
  them it runs the e2e seed (output kept out of the log) and the speed test,
  report only, and uploads `perf-roster.json`. Other AI
  calls are not exercised in CI (they cost money); their pure parts are
  unit-tested. The live research path is checked by hand with
  `scripts/smoke/research.ts`.

## Environment

```bash
cp .env.example .env
npm install
npm run dev               # http://localhost:4000
```

| Variable | Purpose |
|---|---|
| `SUPABASE_URL` | Project URL — also the JWKS issuer |
| `SUPABASE_ANON_KEY` | The key every user-scoped query runs under |
| `SUPABASE_SERVICE_ROLE_KEY` | Optional; rate limits/quotas/audit degrade without it |
| `ANTHROPIC_API_KEY` | Optional; `/ai/*` returns 503 without it |
| `RESEND_PARENTS_FROM` | Optional; the sender of the notice a parent gets when a student adds them ("Name <address>" on a domain verified in Resend). Unset: `INVITE_FROM_EMAIL`. Same `RESEND_API_KEY` |
| `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` | Optional; without them (and a sender) SMS is recorded `queued`, never sent |
| `TWILIO_FROM_NUMBER` or `TWILIO_MESSAGING_SERVICE_SID` | The SMS sender: an E.164 number, or a Messaging Service (wins if both) |
| `AGENTS_ENABLED` / `AGENT_NIGHTLY_USD` | The nightly agents (off unless `true`) and the most one Consultant's may spend on AI in a night (0.25). See "Agents" |
| `CORS_ORIGIN` | Allowed frontend origins, comma-separated |
| `PORT` | Defaults to 4000 |
| `TRUST_PROXY_HOPS` | Proxies in front of the API; `request.ip` is the address the outermost trusted one saw. Unset: 1 on Railway and in development, 0 elsewhere in production (with an error at boot). Railway behind Cloudflare: 2. 0 trusts no forwarding header |
| `CRON_SECRET` | Optional, 32+ chars; authenticates `/internal/*` and `/communication/internal/dispatch`, which 503 without it |
| `IMPORT_DATABASE_URL` | Optional; import save/undo/apply. Must log in as `import_worker` via the Supabase session pooler. The role is created NOLOGIN by migration; turn on its login and set its password by hand |
| `IMPORT_HOLD_EXPIRY_ENABLED` | Optional; `true` turns on held-data expiry and warning emails in the import sweep. Off until the Ready-to-apply page ships |
| `IMPORTS_ROLLOUT` / `IMPORTS_PILOT` | The Import page: `off`, `pilot` (default; only the practices in `IMPORTS_PILOT`, firm or solo counselor ids, comma-separated) or `all`. Ready to apply is never gated |
| `IMPORTS_AI` | `on` (default) or `off`: the AI column mapping's kill switch |
| `LIST_MATCH_ENABLED` | `true` ranks each Build College Lists band by match score and loads the embedding model at boot (see "List matching"); default off, the list is odds order exactly as before |
| `AGREEMENTS_ENABLED` | `true` turns on agreements (`/agreements`, `/agree/:token`); default off, every route 404 `agreements_off`. Keep off in production until the consent wording in `lib/agreementConsent.ts` is reviewed |
| `RESEARCH_FAKE` | Tests only (`fixture`): research, match and link check return canned answers, no model or web calls. Works only when `NODE_ENV` is `development` or `test`; the server refuses to start otherwise, and logs a warning whenever it is on |
| `SWEEP_INTERVAL_MINUTES` | Optional; runs the accountability sweep in-process on this schedule |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Optional; Google connect. Redirect URI to register: `<APP_URL>/dashboard/counselor/data-hub/callback/google` (the app, not this API) |
| `GOOGLE_PICKER_API_KEY` | Optional; Google Picker (picked files only). Public by nature: restrict it in Google Cloud to the Picker API and the app's origin. `picker-config` answers 503 `picker_not_configured` without it |
| `GOOGLE_PROJECT_NUMBER` | Optional; the Cloud project number, the Picker's `appId` (it makes `drive.file` reach the picked files) |
| `GOOGLE_PICKER_MAX_FILES` | Optional; files per pick, 1-50, default 10 |
| `MICROSOFT_CLIENT_ID` / `MICROSOFT_CLIENT_SECRET` / `MICROSOFT_TENANT` | Optional; Microsoft connect (tenant defaults to `common`). Redirect URI to register: `<APP_URL>/dashboard/counselor/data-hub/callback/microsoft` |
| `MICROSOFT_PICKER_MAX_FILES` | Optional; files per OneDrive pick, 1-50, default 10 (for the picker in PR B) |
| `ZOOM_CLIENT_ID` / `ZOOM_CLIENT_SECRET` | Optional; Zoom connect (a Marketplace General, user-managed OAuth app). Redirect URI to register: `<APP_URL>/dashboard/counselor/data-hub/callback/zoom` |
| `APP_URL` | The app's origin: invite links, and the OAuth redirect URIs above — must match what is registered exactly |
| `INTEGRATION_TOKEN_KEY` | 32 bytes base64; encrypts OAuth tokens. Changing it forces every reconnect |
| `ACCESS_REVIEW_EMAIL` | Optional; inbox for counselor access requests. Defaults to `team@meridiesai.com`. The review link is built from `PUBLIC_API_URL` |
| `STRIPE_SECRET_KEY` | Optional; the Meridies platform account's secret key (`sk_live_…`, or a restricted `rk_live_…`). Payment Tracker card payments (Stripe Connect). Without it, or without the next one, the service role key, `PUBLIC_API_URL` or migration `20261102000001`, `GET /pipeline/stripe` answers `configured: false` and the other Stripe routes 503 `stripe_unavailable` |
| `STRIPE_WEBHOOK_SECRET` | Optional; signing secret (`whsec_…`) of the Connect webhook endpoint `<PUBLIC_API_URL>/webhooks/stripe` ("Events on connected accounts": `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`, `payment_intent.payment_failed`, `charge.refunded`, `charge.refund.updated`, `charge.dispute.created`, `charge.dispute.updated`, `charge.dispute.closed`, `account.updated`, `account.application.deauthorized`). Test mode: an `sk_test_` key and a test endpoint's secret; events of the other mode are ignored |
| `PUBLIC_API_URL` | This API's public origin: Twilio's status callback, the access review link, and card payments' pay links (`/pay/<token>`) |

`GET /health` reports `{ status, database, schema, anthropic, serviceRole }` — presence
and reachability only, never values, URLs or error text. `database` is a 2s HEAD
probe on `colleges` (cached 5s); when it fails the route returns **503** with
`status: "degraded"`, so a Railway healthcheck sees an unreachable database.

`anthropic` is `true` when Anthropic accepted the key (asked with one cheap
`models.list` call, re-checked every 10 minutes), `false` when no key is set or
Anthropic refused it (401 or 403, re-checked every minute), and `null` until a
check has given a firm answer (right after a deploy). A timeout, an outage, a
rate limit or any other error keeps the last firm answer and asks again a
minute later (`lib/anthropicKeyCheck.ts`). /health waits at most 2 s for the
check and otherwise answers from the cache while it finishes. Like
`serviceRole`, it never changes the status code. The AxIS fail-safe and the
503 gates read only whether the key is set (`hasAnthropic`), never this check.

`schema` is whether the tables and columns this build cannot run without
exist (`REQUIRED_SCHEMA` in `lib/schemaCheck.ts`); when one is missing the route
returns **503** too. An inconclusive schema probe (timeout or unknown error)
also returns 503 and is retried after five seconds, never cached as proof of a
present schema. Concurrent health requests share the in-flight schema probe.
`railway.json` points Railway's healthcheck at `/health`,
so a build that is merged before its migration is applied never goes live: the
previous deployment keeps serving until the migration is in. **A migration that
adds something every request needs gets a line in `REQUIRED_SCHEMA` in the same
pull request.** The Apply migrations workflow applies a merged migration within
minutes, but not necessarily before the code that needs it goes live (see
"How migrations reach production"), so this check and code that degrades
safely without its migration are still what keep a deploy from serving a
schema it can't use.

## Related repos

| GitHub repo | Role |
|---|---|
| `MeridiesAI/meridies-app` | Production frontend — calls this API |
| `MeridiesAI/meridies-demo` | Mock demo — does not call this API |
| `MeridiesAI/meridies-landing` | Marketing — no backend |

**Cross-repo rule:** ship backend routes before the frontend wires them in
`lib/api.ts`.

## Git workflow

```bash
git checkout main && git pull
git checkout -b feat/short-description
npm run typecheck && npm run build
# open PR — include the migration if the schema changed
```

Railway runs `npm run start` (plain `node dist/index.js`). Migrations are **not
applied on deploy**. Commit the SQL under `supabase/migrations/` in the same
PR; after the merge the Apply migrations workflow plans it and applies it once
a person approves (see "How migrations reach production").

**Commit in steps on big changes.** A large PR lands as many commits, each a
coherent step that builds on its own (a migration with its route, one screen,
one fix). A PR the size of the v10 sync (around 20k lines) carries at least 25
to 40 commits, never one. Squash merge still gives `main` one commit; the steps
are for whoever reviews the PR.

### Before merging: `npm run merge-check -- <PR number>`

Several people, each with their own Claude, merge into `main`, and `main` deploys. The Claudes can't talk to each other;
they meet through GitHub.

- **Before starting:** `git fetch origin`, branch from `origin/main`, and look at `gh pr list` for open work on the same
  files. If there is some, say so before building.
- **The check** (`scripts/merge-check.mjs`) refuses a PR that isn't built on the latest `main`, isn't green (both CI jobs), or has a migration numbered the same as, or before, one already on `main`. It also lists other recent open PRs that touch the same files: tell the user about those first.
- **A Claude Code hook** (`.claude/settings.json`) runs it on every `gh pr merge` and stops pushes straight to `main`.
  Never work around it. Merging on github.com skips the hook, so run the check by hand first.
- **Conflicts:** keep everyone's changes. If two really disagree, ask; never drop someone else's work.
- The script is the same file in `meridies-match`, `meridies-app`, `meridies-backend`, `meridies-landing` and `meridies-demo`. Change it in
  `meridies-match`, where its tests are, then copy it. It names each repo's CI jobs: renaming a job means updating it.

## Signed platform terms (20261207000001)

`POST /terms/accept` with `signerName` stores the typed name and the whole signed document on
`platform_terms_acceptances` (`lib/termsDocument.ts`). The text is `legal/<TERMS_VERSION>/`, a copy of
meridies-landing's `content/legal/`: when the website's text changes, add a new version folder and bump
`TERMS_VERSION` (default `1.2`, the text on meridiesai.com from 2027-01-04, effective 2027-02-03; `legal/1.0` and `legal/1.1` are what earlier signers signed and are never edited). New signatures store the version in force; rows for an older version stay as they are, and a Consultant who signed 1.0 or 1.1 has no 1.2 row until `TERMS_UPDATE_PROMPT_ENABLED=true` makes `GET /terms/status` ask them. The terms promise 30 days' notice of material changes: have a lawyer confirm the timing before turning the prompt on. The team reads signatures in the Supabase table editor or exports them with
`npm run terms:export`. A deleted account keeps its record (`user_id` becomes null). A parent account may call both routes
(`allowParent`): the app records the version and time when a parent makes their account; parents are never prompted.

### Core profile onboarding and the Match student link

- **Skipping the questionnaire is a To-Do until the core answers are in** (`lib/studentSetup.ts`: `PROFILE_CORE_KEYS`, `PROFILE_CORE_MIN` = 5 of 8, `coreAnswered`, used by both `setupFacts` and `setupFactsFromRow`). The counselor's setup list gets a matching `profile` step. Tests: `test/unit/student-setup-core.test.ts`.
- **Match student link** (`20261229800001_match_links.sql`, `lib/matchLink.ts`, `routes/matchLinks.ts`, machine routes in `routes/matchSync.ts`; **off unless `MATCH_LINK_ENABLED=true`**, 404 `match_link_off`; DB errors 503 `match_link_unavailable`). Tables `match_student_links` (not `match_links`, which is the consultant-level link code) and `match_student_snapshots`. A link is `pending → active` only when the student AND the assigned counselor both confirm; the student's Match identity comes from the existing Connect (`match_links` → `pipeline_contacts.student_id` → `match_leads`), never from a client, and a student with no Connect is refused (409 `match_link_no_connect`). Data flows only while `dataMayFlow` is true: switch on, link active, both confirmed, a Match student ref and **Match's own consent** (`POST /match/student-links/consent`, a parent's for a minor; withdrawing ends the link and deletes the snapshot). `POST /match/student-links/snapshot` takes a strict allowlist (grad year, GPA, SAT/ACT, dream school, three activity names) and stores a suggestion; it never writes a student record. A lead removal ends the links. Writes use the service client (allowlisted in `service-callsites.test.ts`) after the caller's own RLS read. **The migration SQL has not been run against a real database yet.** Tests: `test/unit/match-link.test.ts`.
