/**
 * Payment Tracker card payments: the Stripe client, whether the migration is
 * in, the practice's connected account, and pay link tokens.
 *
 * Every function takes the Supabase client to use. Routes pass the caller's
 * own client (RLS decides) wherever a counselor is asking, and the service
 * client only on the public pay page and the webhook, where nobody is signed
 * in (routes/pay.ts, routes/stripeWebhook.ts, routes/pipelineStripe.ts).
 */

import { createHash, randomBytes } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import Stripe from "stripe";
import { env, hasStripe } from "../env.js";
import { readCardIssues, withCardIssues } from "./cardIssues.js";
import { deriveAccount, type AccountDTO } from "./payments.js";
import { isResultsNotApplied } from "./resultsAvailability.js";
import { payUrl } from "./stripeConnect.js";

type Row = Record<string, unknown>;

/** Pay link tokens are stored as their sha256, like the unsubscribe tokens. */
export const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");

let cachedStripe: Stripe | null = null;

/** Null without STRIPE_SECRET_KEY. */
export function stripeClient(): Stripe | null {
  if (!env.STRIPE_SECRET_KEY) return null;
  if (!cachedStripe) {
    cachedStripe = new Stripe(env.STRIPE_SECRET_KEY, {
      maxNetworkRetries: 2,
      timeout: 15_000,
      appInfo: { name: "Meridies", url: "https://meridiesai.com" },
    });
  }
  return cachedStripe;
}

// ---- Is the migration in? (20261102000001) -----------------------------------
// A zero-row probe, like paymentCreditsReady: ready is kept for the process,
// missing is re-asked after 30 s. It also needs the credits migration, which
// card payments build on (credit_cents).

const RECHECK_MS = 30_000;
let ready = false;
let missingAt = 0;

export async function stripeReady(db: SupabaseClient): Promise<boolean> {
  if (ready) return true;
  if (Date.now() - missingAt < RECHECK_MS) return false;
  const [acct, pay, tok] = await Promise.all([
    db.from("practice_stripe_accounts").select("practice_id").limit(0),
    db.from("pipeline_payments").select("via_stripe, refunded_cents, stripe_payment_intent_id, credit_cents").limit(0),
    db.from("pipeline_pay_tokens").select("token_hash").limit(0),
  ]);
  const error = acct.error ?? pay.error ?? tok.error;
  if (!error) {
    ready = true;
    return true;
  }
  if (isResultsNotApplied(error)) {
    missingAt = Date.now();
    return false;
  }
  throw new Error(`stripe readiness probe: ${error.code ?? "unknown"}`);
}

/** Keys, service role, public origin and migration: everything card payments need. */
export async function stripeConfigured(db: SupabaseClient): Promise<boolean> {
  return hasStripe && (await stripeReady(db));
}

/** For tests: forget what the probe learned. */
export function resetStripeReadyForTests() {
  ready = false;
  missingAt = 0;
}

// ---- The practice's account ------------------------------------------------------

export const STRIPE_ACCOUNT_COLUMNS = "practice_id, firm_id, counselor_id, stripe_account_id, charges_enabled, payouts_enabled, details_submitted";

export async function practiceAccount(db: SupabaseClient, practiceId: string): Promise<Row | null> {
  const { data, error } = await db
    .from("practice_stripe_accounts")
    .select(STRIPE_ACCOUNT_COLUMNS)
    .eq("practice_id", practiceId)
    .maybeSingle();
  if (error) throw new Error(`read practice stripe account: ${error.code ?? "unknown"}`);
  return (data as Row | null) ?? null;
}

/** The capability flags off a Stripe Account object. */
export function accountFlags(a: { charges_enabled?: boolean | null; payouts_enabled?: boolean | null; details_submitted?: boolean | null }) {
  return {
    charges_enabled: a.charges_enabled === true,
    payouts_enabled: a.payouts_enabled === true,
    details_submitted: a.details_submitted === true,
  };
}

// ---- Pay link tokens ---------------------------------------------------------------

/**
 * Mint a pay link for an invoice, for `actorId`: the signed-in caller's own id from their verified token
 * (`request.auth.userId`), or for a scheduled invoice the draft's creator, never a value from the request.
 *
 * The token's hash is recorded by `mint_pay_token_as` on the SERVICE client (20261217000001): no client may write
 * `pipeline_pay_tokens` (bug sweep 2026-11-28, A7 follow-up). The function runs the old insert policy's checks for
 * the actor (an open account that may bill the invoice's family, `private.crm_can_bill`).
 *
 * `sentToFamily` is true ONLY for a token that goes out in the invoice email or text to the family (a new invoice
 * sent, Send again, the scheduled dispatch). Only such a token may open "Review and accept" on the pay page
 * (routes/pay.ts); the counselor-facing Copy pay link mints with false. Paying works on every token.
 *
 * Until the migration is applied the function is missing: the token is recorded the old way, on `fallback` (the
 * caller's own client, so RLS checks `crm_can_bill`; the cron passes its service client) without the flag, which
 * then reads as false. The plaintext exists only in the returned link.
 */
export async function mintPayLink(
  svc: SupabaseClient | null,
  invoiceId: string,
  actorId: string,
  opts: { sentToFamily: boolean; fallback: SupabaseClient }
): Promise<string> {
  if (!env.PUBLIC_API_URL) throw new Error("PUBLIC_API_URL is unset");
  const token = randomBytes(32).toString("base64url");
  const token_hash = hashToken(token);
  const rpc = svc
    ? await svc.rpc("mint_pay_token_as", { p_actor: actorId, p_invoice: invoiceId, p_token_hash: token_hash, p_sent_to_family: opts.sentToFamily })
    : null;
  if (!rpc || (rpc.error && isNotApplied(rpc.error))) {
    const { error } = await opts.fallback.from("pipeline_pay_tokens").insert({ token_hash, invoice_id: invoiceId, created_by: actorId });
    if (error) throw new Error(`mint pay link: ${error.code ?? "unknown"}`);
  } else if (rpc.error) {
    throw new Error(`mint pay link: ${rpc.error.code ?? "unknown"}`);
  }
  return payUrl(env.PUBLIC_API_URL, token);
}

const NOT_APPLIED = new Set(["PGRST202", "PGRST204", "42703", "42883"]);
const isNotApplied = (e: { code?: string } | null) => Boolean(e?.code && NOT_APPLIED.has(e.code));

/** The invoice a pay token names, and whether that token went to the family (false before 20261217000001). */
export async function payTokenFor(svc: SupabaseClient, token: string): Promise<{ invoice: Row; sentToFamily: boolean } | null> {
  const hash = hashToken(token);
  let res = await svc.from("pipeline_pay_tokens").select("invoice_id, sent_to_family").eq("token_hash", hash).maybeSingle();
  // Before the migration there is no flag: no token went to the family as far as Review is concerned.
  if (res.error && isNotApplied(res.error)) res = await svc.from("pipeline_pay_tokens").select("invoice_id").eq("token_hash", hash).maybeSingle();
  if (res.error) throw new Error(`read pay token: ${res.error.code ?? "unknown"}`);
  const data = res.data as Row | null;
  if (!data) return null;
  const inv = await svc.from("pipeline_invoices").select("*").eq("id", String(data.invoice_id)).maybeSingle();
  if (inv.error) throw new Error(`read invoice: ${inv.error.code ?? "unknown"}`);
  const invoice = (inv.data as Row | null) ?? null;
  return invoice ? { invoice, sentToFamily: data.sent_to_family === true } : null;
}

export async function invoiceForToken(svc: SupabaseClient, token: string): Promise<Row | null> {
  return (await payTokenFor(svc, token))?.invoice ?? null;
}

// ---- A family's account, read with a given client ------------------------------------

/** The same read as routes/pipeline.ts loadAccount, for the pay page and the webhook (no signed-in user). */
export async function readAccount(db: SupabaseClient, contactId: string, today: string): Promise<AccountDTO | null> {
  const [pkg, invoices, payments, refunds] = await Promise.all([
    db.from("pipeline_packages").select("*").eq("contact_id", contactId).maybeSingle(),
    db.from("pipeline_invoices").select("*").eq("contact_id", contactId).limit(500),
    db.from("pipeline_payments").select("*").eq("contact_id", contactId).limit(500),
    db.from("pipeline_credit_refunds").select("*").eq("contact_id", contactId).limit(500),
  ]);
  const error = pkg.error ?? invoices.error ?? payments.error ?? refunds.error;
  if (error) throw new Error(`read account: ${error.code ?? "unknown"}`);
  if (!pkg.data) return null;
  const account = deriveAccount(pkg.data as Row, (invoices.data ?? []) as Row[], (payments.data ?? []) as Row[], today, (refunds.data ?? []) as Row[]);
  // A failed card payment shows on the pay page; it never changes what is owed, so a read error only drops the note.
  const issues = await readCardIssues(db, [contactId]).catch(() => []);
  return withCardIssues(account, issues, (payments.data ?? []) as Row[]);
}
