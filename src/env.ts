import "dotenv/config";
import { z } from "zod";
import { proxyTrust } from "./lib/proxyTrust.js";

/** `KEY=` in a .env file means unset, not an invalid empty value. */
function blankIsUnset<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess((v) => (v === "" ? undefined : v), schema);
}

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().int().positive().default(4000),
  CORS_ORIGIN: z.string().default("http://localhost:3000"),

  SUPABASE_URL: z.string().url("SUPABASE_URL must be the project URL"),
  SUPABASE_ANON_KEY: z.string().min(20, "SUPABASE_ANON_KEY is required"),
  // Optional: only needed for work a user may not perform as themselves.
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(20).optional(),
  // Import pipeline jobs (save, undo, apply held data) run on a direct
  // Postgres connection that must log in as the restricted `import_worker`
  // role, through Supabase's SESSION pooler (never the transaction pooler).
  // Optional: unset, import commit/undo/apply answer 503.
  IMPORT_DATABASE_URL: blankIsUnset(z.string().url().optional()),
  // Held-data expiry (30 days) and its 7-day warning emails, run by the
  // import sweep. Off unless "true": counselors can't act on held data until
  // the "Ready to apply" page ships.
  IMPORT_HOLD_EXPIRY_ENABLED: blankIsUnset(z.enum(["true", "false"]).optional()),
  // Who sees the step-2 Import page (upload, mapping, review). "pilot" (the
  // default) opens it only to the practices in IMPORTS_PILOT; "all" to every
  // approved counselor; "off" to nobody. "Ready to apply" is never gated.
  IMPORTS_ROLLOUT: blankIsUnset(z.enum(["off", "pilot", "all"]).default("pilot")),
  // Comma-separated practice ids: a firm's id, or a solo counselor's own
  // profile id. Changing it needs a redeploy.
  IMPORTS_PILOT: blankIsUnset(z.string().max(4000).optional()),
  // Kill switch for the AI column mapping. "off" leaves header presets,
  // saved templates and the counselor's own mapping.
  IMPORTS_AI: blankIsUnset(z.enum(["on", "off"]).default("on")),
  // Time saved: activity heartbeats are recorded only when "true". Stays off in
  // production until the privacy policy line about time tracking is live.
  KPI_TRACKING_ENABLED: blankIsUnset(z.enum(["true", "false"]).default("false")),
  // Leave Meridies: the purge that deletes closed accounts after their 30-day grace period
  // (POST /internal/account-closures/purge). OFF unless exactly "true" (lib/accountClosure.ts purgeFlag); any
  // other value is off, never a boot error. Not switched on without the owner's explicit OK.
  ACCOUNT_PURGE_ENABLED: blankIsUnset(z.string().optional()),
  // Agreements (typed-name acceptance, routes/agreements.ts): every route answers
  // 404 agreements_off unless "true". Stays off in production until the consent
  // wording in lib/agreementConsent.ts has been reviewed. Not a certified e-signature.
  AGREEMENTS_ENABLED: blankIsUnset(z.enum(["true", "false"]).default("false")),
  // The student/consultant link to Meridies Match (routes/matchLinks.ts). Off unless "true".
  MATCH_LINK_ENABLED: blankIsUnset(z.enum(["true", "false"]).default("false")),
  // Agents (lib/agents/, routes/agents.ts): the nightly Follow-up agent and the app's Agents page. Off unless "true":
  // nothing runs, GET /agents says available: false and every other /agents route is a 404. On, only Consultants in
  // agent_access have it.
  AGENTS_ENABLED: blankIsUnset(z.enum(["true", "false"]).default("false")),
  // The most AI money one Consultant's agents may spend in a day (UTC), in dollars. At it the night's run stops and says so.
  AGENT_NIGHTLY_USD: blankIsUnset(z.coerce.number().positive().max(20).default(0.25)),
  // List-match scoring (lib/listMatch.ts, lib/listMatchLoad.ts): Build College Lists ranks each band by match score
  // instead of odds alone, and the server loads the embedding model at boot. Off unless "true"; off, the list
  // builder's answer is byte for byte what it was.
  LIST_MATCH_ENABLED: blankIsUnset(z.enum(["true", "false"]).default("false")),
  // List builder v2 learned weights (lib/listLearnedWeights.ts): a v2 list reads the weights the offline job stored
  // (scripts/learn/list-weights.ts) and uses them for the parameters the student left at the default. Off unless "true";
  // on with nothing stored (the learning gate unmet) changes nothing either.
  LIST_LEARNED_WEIGHTS: blankIsUnset(z.enum(["true", "false"]).default("false")),
  // Invoice composer: pass the card processing fee to the family (lib/invoiceCardFee.ts). Off unless "true"
  // (surcharge rules vary by state), and then only for an invoice the counselor marked "Pass card fee".
  INVOICE_CARD_FEE_ENABLED: blankIsUnset(z.enum(["true", "false"]).default("false")),
  // Footer of the monthly Time saved emails: the postal address when there is one,
  // else the contact email. These are relationship emails about the customer's own
  // account (no promotion), so a postal address is optional; add one before any
  // marketing email.
  COMPANY_POSTAL_ADDRESS: blankIsUnset(z.string().min(5).max(300).optional()),
  COMPANY_CONTACT_EMAIL: blankIsUnset(z.string().email().default("team@meridiesai.com")),

  ANTHROPIC_API_KEY: z.string().min(10).optional(),
  // Test double for research (no model, no web). Works only with NODE_ENV
  // development or test; the server refuses to start otherwise, and warns
  // whenever it is on (lib/research/bootGuard.ts).
  RESEARCH_FAKE: blankIsUnset(z.enum(["fixture"]).optional()),
  // Test double for message translation (no model): an outbound message comes back as "[es] <text>", and an
  // inbound one starting "[xx] " is read as language xx with the rest as its English. Same rules as RESEARCH_FAKE:
  // only with NODE_ENV development or test, the server refuses to start otherwise (lib/translate.ts).
  TRANSLATE_FAKE: blankIsUnset(z.enum(["fixture"]).optional()),
  // Test double for the college accessibility research job (no network, no model; lib/collegeAccessibility.ts).
  // Same rules as TRANSLATE_FAKE: only with NODE_ENV development or test; the server refuses to start otherwise.
  ACCESSIBILITY_FAKE: blankIsUnset(z.enum(["fixture"]).optional()),
  // Eval-only: AxIS's clock can be moved forward through POST /axis/eval/clock (the real-model evals' draft expiry
  // cases). The server refuses to start with it unless NODE_ENV isn't production and SUPABASE_URL is a local stack
  // (lib/axis/clock.ts).
  AXIS_EVAL_CLOCK: blankIsUnset(z.enum(["on"]).optional()),
  // Test double for AI meeting summaries (no model): a part's summary is its first line, the merge joins them,
  // and both still pass cleanSummary. Same rules as RESEARCH_FAKE: development or test only (lib/meetingSummary.ts).
  MEETING_SUMMARY_FAKE: blankIsUnset(z.enum(["fixture"]).optional()),
  // Test double for the Google Sheets export (lib/driveExport.ts): no call to Google. Same rules as TRANSLATE_FAKE.
  DRIVE_EXPORT_FAKE: blankIsUnset(z.enum(["fixture"]).optional()),
  // The model that translates a family's messages; defaults to DEEP_MODEL (lib/translate.ts). A model the
  // private.ai_prices table doesn't price is charged at the table's highest rates, so add its row first.
  TRANSLATE_MODEL: blankIsUnset(z.string().min(5).max(80).optional()),

  // Outbound email (student invitations). Optional: without the key, invite
  // creation still works but the email is skipped and logged, rather than
  // failing the request.
  RESEND_API_KEY: z.string().min(10).optional(),
  // "Display Name <address@domain>". Until a domain is verified in Resend, the
  // only deliverable default is Resend's shared onboarding address.
  INVITE_FROM_EMAIL: z.string().default("Meridies <onboarding@resend.dev>"),
  // The sender of the notice a parent gets when a student adds them (lib/parentNotice.ts): its own identity, same
  // RESEND_API_KEY. "Display Name <address@domain>" on a domain verified in Resend; unset, it falls back to
  // INVITE_FROM_EMAIL.
  RESEND_PARENTS_FROM: blankIsUnset(z.string().regex(/^[^<>\r\n]*<[^<>@\s]+@[^<>@\s]+>$|^[^<>@\s]+@[^<>@\s]+$/, "RESEND_PARENTS_FROM must be an address or \"Name <address>\"").optional()),
  // Local development only: send every email to a Mailpit catcher (the local
  // Supabase stack runs one at http://127.0.0.1:54324) instead of Resend, so
  // invites can be opened without mailing anyone. Ignored in production.
  DEV_MAIL_URL: blankIsUnset(z.string().url().optional()),
  // Tests only: send Resend API calls (sending, and fetching a received email)
  // to this origin instead of api.resend.com, so the integration suite can stand
  // in for Resend. Ignored in production (see `resendBase`).
  RESEND_API_BASE: blankIsUnset(z.string().url().optional()),
  // Tests only, like RESEND_API_BASE: Twilio's REST calls (sending, searching and
  // buying numbers, the Messaging Service) go to this origin. Ignored in production.
  TWILIO_API_BASE: blankIsUnset(z.string().url().optional()),
  // Tests only: a JSON file { "<counselor id>": [{ "start": ISO, "end": ISO }] } read as each
  // counselor's calendar busy time for student booking, instead of asking Google or Microsoft.
  // Allowed only with the raw NODE_ENV development or test; index.ts refuses to start otherwise
  // (lib/booking.ts bookingBusyFixtureRefusal), the RESEARCH_FAKE / TRANSLATE_FAKE rule.
  BOOKING_BUSY_FIXTURE: blankIsUnset(z.string().optional()),
  // Base URL of the frontend, used to build the invite accept link.
  APP_URL: z.string().url().default("https://app.meridiesai.com"),
  // The public website (meridiesai.com): the family consent form's links point there. CORS_ORIGIN must list it too.
  SITE_URL: z.string().url().default("https://meridiesai.com"),
  // Platform terms (platform_terms_acceptances). TERMS_VERSION names the text people accept; with
  // TERMS_UPDATE_PROMPT_ENABLED exactly "true", GET /terms/status says a Consultant who has not accepted it must.
  TERMS_VERSION: z.string().trim().min(1).max(40).default("1.2"),
  TERMS_UPDATE_PROMPT_ENABLED: blankIsUnset(z.string().optional()),

  // Web Push (VAPID). Optional: unset, push routes answer 503 push_unavailable and the sweep does nothing.
  // Generate once with `npx web-push generate-vapid-keys`; the subject is a mailto: or https: contact.
  VAPID_PUBLIC_KEY: blankIsUnset(z.string().min(40).optional()),
  VAPID_PRIVATE_KEY: blankIsUnset(z.string().min(20).optional()),
  VAPID_SUBJECT: blankIsUnset(z.string().regex(/^(mailto:|https:\/\/)/, "VAPID_SUBJECT must be a mailto: or https: URL").optional()),

  // Outbound SMS (Twilio REST, no SDK). Optional: without a complete set, an
  // SMS is recorded as `queued` in message_deliveries and never claimed sent.
  // A sender is either a number (E.164) or a Messaging Service; the service
  // wins when both are set.
  TWILIO_ACCOUNT_SID: blankIsUnset(
    z.string().regex(/^AC[0-9a-fA-F]{32}$/, "TWILIO_ACCOUNT_SID must look like AC…").optional()
  ),
  TWILIO_AUTH_TOKEN: blankIsUnset(z.string().min(16).optional()),
  TWILIO_FROM_NUMBER: blankIsUnset(
    z.string().regex(/^\+[1-9]\d{7,14}$/, "TWILIO_FROM_NUMBER must be E.164, e.g. +15551234567").optional()
  ),
  TWILIO_MESSAGING_SERVICE_SID: blankIsUnset(
    z.string().regex(/^MG[0-9a-fA-F]{32}$/, "TWILIO_MESSAGING_SERVICE_SID must look like MG…").optional()
  ),

  // Scheduled accountability sweep. CRON_SECRET authenticates
  // POST /internal/accountability/sweep (a Railway cron service); unset, that
  // route returns 503. SWEEP_INTERVAL_MINUTES additionally runs the sweep
  // in-process on every replica — a lease row keeps runs from overlapping.
  CRON_SECRET: blankIsUnset(z.string().min(32, "CRON_SECRET must be at least 32 characters").optional()),
  // Meridies Match lead sync (routes/matchSync.ts). Match presents this as a
  // bearer token; unset, the /match routes return 503.
  MATCH_SYNC_SECRET: blankIsUnset(z.string().min(32, "MATCH_SYNC_SECRET must be at least 32 characters").optional()),
  // Application stories (routes/stories.ts). Match presents STORIES_SYNC_SECRET (the same value as Match's) on
  // POST /stories/sync; unset, that route returns 503. STORIES_TEAM_EMAILS: the Meridies team members (comma-separated
  // logins) who may switch consultants on; unset, nobody can.
  STORIES_SYNC_SECRET: blankIsUnset(z.string().min(32, "STORIES_SYNC_SECRET must be at least 32 characters").optional()),
  STORIES_TEAM_EMAILS: blankIsUnset(z.string().max(2000).optional()),
  SWEEP_INTERVAL_MINUTES: blankIsUnset(z.coerce.number().int().min(5).max(1440).optional()),

  // Delivery webhooks (routes/webhooks.ts). RESEND_WEBHOOK_SECRET is the
  // signing secret Resend shows for the endpoint (whsec_...); unset, the Resend
  // webhook answers 503. PUBLIC_API_URL is this API's public origin: Twilio is
  // told to report status there, and its signature is computed over that URL.
  RESEND_WEBHOOK_SECRET: blankIsUnset(z.string().regex(/^whsec_[A-Za-z0-9+/=]+$/, "RESEND_WEBHOOK_SECRET must look like whsec_...").optional()),
  PUBLIC_API_URL: blankIsUnset(z.string().url().optional()),
  // Two-way email (lib/replyRouting.ts, lib/inboundEmail.ts). A domain whose MX
  // record points at Resend's receiving service (e.g. reply.meridiesai.com).
  // Mail a counselor sends then carries Reply-To r-<token>@<domain>, and a
  // reply lands in the app. Unset, Reply-To is the counselor's own address:
  // the reply reaches their inbox, just not the app's timeline.
  REPLY_DOMAIN: blankIsUnset(
    z
      .string()
      .toLowerCase()
      .regex(/^(?=.{4,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/, "REPLY_DOMAIN must be a bare domain, e.g. reply.example.com")
      .optional()
  ),
  // Payment Tracker card payments (Stripe Connect; lib/stripePractice.ts). Both
  // optional: unset, GET /pipeline/stripe answers `configured: false` and the
  // other Stripe routes 503 `stripe_unavailable`. STRIPE_SECRET_KEY is the
  // platform's secret (or restricted) key; STRIPE_WEBHOOK_SECRET is the signing
  // secret of the Connect webhook endpoint <PUBLIC_API_URL>/webhooks/stripe.
  // Pay links are built from PUBLIC_API_URL, so card payments need it too.
  STRIPE_SECRET_KEY: blankIsUnset(
    z.string().regex(/^(sk|rk)_(test|live)_[A-Za-z0-9]{10,}$/, "STRIPE_SECRET_KEY must look like sk_live_... or rk_live_...").optional()
  ),
  STRIPE_WEBHOOK_SECRET: blankIsUnset(
    z.string().regex(/^whsec_[A-Za-z0-9+/=]{10,}$/, "STRIPE_WEBHOOK_SECRET must look like whsec_...").optional()
  ),
  // Basic alerts by email (lib/opsAlerts.ts): off unless OPS_ALERTS_ENABLED is exactly "true". They go to ALERT_EMAIL, else to
  // COMPANY_CONTACT_EMAIL. No outside service: the email goes through Resend, which is already in use.
  OPS_ALERTS_ENABLED: blankIsUnset(z.string().optional()),
  ALERT_EMAIL: blankIsUnset(z.string().email().optional()),
  // How many proxies stand between the internet and this process (Railway's
  // edge: one). Unset: one on Railway and in development, none elsewhere in
  // production (lib/proxyTrust.ts). request.ip is the address the outermost
  // trusted proxy saw; the X-Forwarded-For entries a client wrote itself are
  // never trusted. 0 trusts no header (direct exposure).
  TRUST_PROXY_HOPS: blankIsUnset(z.coerce.number().int().min(0).max(5).optional()),
  // How long the caller's profile row, read by `authenticate` on every request, is reused for that user's next
  // requests, in milliseconds (lib/profileCache.ts). Unset: 5000 in production, 0 elsewhere, so tests and local
  // development read it on every request. 0 keeps nothing (requests in flight together still share one read).
  // For up to this long a counselor whose approval was just revoked still passes the API's own gate; the
  // database (RLS) refuses them at once either way.
  AUTH_PROFILE_CACHE_MS: blankIsUnset(z.coerce.number().int().min(0).max(30_000).optional()),
  // Where counselor access requests are sent for review (lib/accessReview.ts).
  ACCESS_REVIEW_EMAIL: blankIsUnset(z.string().email().optional()),

  // College Scorecard (api.data.gov key, free). Optional: unset, the catalog
  // ingest (POST /internal/ingest/scorecard, scripts/ingest/scorecard.ts)
  // answers 503 and the catalog stays as it is.
  SCORECARD_API_KEY: blankIsUnset(z.string().min(8).optional()),
  // Events Hub discovery (POST /internal/events/discover, weekly): how many of
  // the colleges most listed across rosters it checks per run. Default 30.
  EVENTS_DISCOVERY_COLLEGES: blankIsUnset(z.coerce.number().int().min(1).max(100).optional()),

  // The AI budget gate (lib/aiBudget.ts, 20261108000002): every model call reserves against these and settles
  // after. Per user: calls and estimated spend per UTC day, output and weighted input tokens per calendar month.
  // Company-wide: estimated spend per UTC day; at it, all AI pauses until midnight UTC.
  // How long the scholarship scan keeps the shared catalog it read, in milliseconds (0 = read every time).
  // The integration suite sets 0: its tests add catalog rows and scan straight away.
  SCHOLARSHIP_CATALOG_CACHE_MS: blankIsUnset(z.coerce.number().int().min(0).max(3_600_000).default(60_000)),
  AI_DAILY_CALLS: blankIsUnset(z.coerce.number().int().min(1).default(300)),
  AI_USER_DAILY_USD: blankIsUnset(z.coerce.number().positive().default(10)),
  // A student's own daily limits are lower than a counselor's, so many students can't crowd the shared company
  // ceiling out from under the counselors (students use AI tools only when their practice has turned them on).
  AI_STUDENT_DAILY_USD: blankIsUnset(z.coerce.number().positive().default(1)),
  AI_STUDENT_DAILY_CALLS: blankIsUnset(z.coerce.number().int().min(1).default(40)),
  AI_MONTHLY_OUTPUT_TOKENS: blankIsUnset(z.coerce.number().int().min(1).default(5_000_000)),
  AI_MONTHLY_INPUT_TOKENS: blankIsUnset(z.coerce.number().int().min(1).default(100_000_000)),
  AI_DAILY_CEILING_USD: blankIsUnset(z.coerce.number().positive().default(100)),

  // Google / Microsoft OAuth (lib/oauth.ts). All optional: a provider whose
  // client id + secret are unset answers 503 on /integrations/:provider/*, and
  // nothing else in the API depends on it. The redirect URI registered with
  // each provider is an APP page, built from APP_URL:
  //   <APP_URL>/dashboard/counselor/data-hub/callback/<provider>
  // That page posts the code to the authenticated /integrations/:provider/complete.
  GOOGLE_CLIENT_ID: blankIsUnset(z.string().min(10).optional()),
  GOOGLE_CLIENT_SECRET: blankIsUnset(z.string().min(10).optional()),
  GOOGLE_PICKER_API_KEY: blankIsUnset(z.string().min(10).optional()),
  GOOGLE_PROJECT_NUMBER: blankIsUnset(z.string().regex(/^\d{6,20}$/, "GOOGLE_PROJECT_NUMBER must be the Cloud project number").optional()),
  GOOGLE_PICKER_MAX_FILES: blankIsUnset(z.coerce.number().int().min(1).max(50).default(10)),
  MICROSOFT_PICKER_MAX_FILES: blankIsUnset(z.coerce.number().int().min(1).max(50).default(10)),
  MICROSOFT_CLIENT_ID: blankIsUnset(z.string().min(10).optional()),
  MICROSOFT_CLIENT_SECRET: blankIsUnset(z.string().min(10).optional()),
  // "common" (work + personal accounts), "organizations", or a tenant id.
  MICROSOFT_TENANT: blankIsUnset(
    z.string().regex(/^[A-Za-z0-9.-]{1,100}$/, "MICROSOFT_TENANT must be a tenant id or alias").default("common")
  ),
  // Zoom Marketplace "General" (user-managed OAuth) app: counselors' Zoom meetings are created through it.
  ZOOM_CLIENT_ID: blankIsUnset(z.string().min(10).optional()),
  ZOOM_CLIENT_SECRET: blankIsUnset(z.string().min(10).optional()),
  // 32 random bytes, base64 (`openssl rand -base64 32`). Encrypts OAuth tokens
  // at rest with AES-256-GCM. Rotating it strands stored tokens: every
  // counselor has to reconnect.
  INTEGRATION_TOKEN_KEY: blankIsUnset(
    z
      .string()
      .refine(
        (v) => Buffer.from(v, "base64").length === 32,
        "INTEGRATION_TOKEN_KEY must be 32 bytes, base64-encoded"
      )
      .optional()
  ),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  // Fail loud at boot, not at 2am in a request handler.
  console.error("Invalid environment configuration:");
  console.error(parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;

export const corsOrigins = env.CORS_ORIGIN.split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

export const trustProxy = proxyTrust(process.env, env.TRUST_PROXY_HOPS, env.NODE_ENV);
/** The profile cache's TTL. The default follows the raw NODE_ENV, so only a process started as production caches. */
export const authProfileCacheMs = env.AUTH_PROFILE_CACHE_MS ?? (process.env.NODE_ENV === "production" ? 5000 : 0);
export const hasServiceRole = Boolean(env.SUPABASE_SERVICE_ROLE_KEY);
export const hasImportWorker = Boolean(env.IMPORT_DATABASE_URL);
export const hasAnthropic = Boolean(env.ANTHROPIC_API_KEY);
export const hasResend = Boolean(env.RESEND_API_KEY);
export const devMailUrl = env.NODE_ENV === "production" ? undefined : env.DEV_MAIL_URL;
/** Twilio's REST origins (api and messaging). Only a non-production process may point them elsewhere. */
const twilioOverride = (env.NODE_ENV === "production" ? undefined : env.TWILIO_API_BASE)?.replace(/\/+$/, "");
export const twilioBase = twilioOverride ?? "https://api.twilio.com";
export const twilioMessagingBase = twilioOverride ?? "https://messaging.twilio.com";
/** Resend's API origin. Only a non-production process may point it elsewhere. */
export const resendBase = ((env.NODE_ENV === "production" ? undefined : env.RESEND_API_BASE) ?? "https://api.resend.com").replace(/\/+$/, "");
/** Web Push needs all three VAPID settings. */
export const hasPush = Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.VAPID_SUBJECT);
export const hasCronSecret = Boolean(env.CRON_SECRET);
export const hasScorecard = Boolean(env.SCORECARD_API_KEY);
/** Card payments need both Stripe keys, the service role (webhook, pay page) and a public API origin (pay links). */
export const hasStripe = Boolean(
  env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET && env.SUPABASE_SERVICE_ROLE_KEY && env.PUBLIC_API_URL
);
export const hasTwilio = Boolean(
  env.TWILIO_ACCOUNT_SID &&
    env.TWILIO_AUTH_TOKEN &&
    (env.TWILIO_FROM_NUMBER || env.TWILIO_MESSAGING_SERVICE_SID)
);
