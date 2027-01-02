/**
 * Anthropic access. All product AI goes through here.
 *
 * Speed first: counselors run these live, in session with a family, so the
 * default is Haiku 4.5. Sonnet is opt-in per call for the few places where
 * Haiku's quality genuinely isn't enough. Haiku 4.5 calls never enable
 * `thinking` or `effort` (it supports neither). Sonnet 5.5 (DEEP_MODEL) always
 * thinks adaptively, so its calls set an effort (low unless a call asks for
 * more), leave max_tokens room for
 * the thinking, and get structured answers through structured outputs instead
 * of a forced tool, which it refuses (see `refusesForcedTool`).
 *
 * Every call is wrapped so that it: enforces the caller's spend quota, writes
 * an `ai_runs` row (success or failure), and records token usage. A model call
 * that doesn't leave an audit trail is a call nobody can attribute later.
 */

import Anthropic from "@anthropic-ai/sdk";
import type { FastifyRequest } from "fastify";
import { env, hasAnthropic } from "../env.js";
import { createKeyCheck, withDeadline, type KeyCheckLog, type KeyStatus } from "./anthropicKeyCheck.js";
import type { ContextUsage } from "./context/types.js";
import { HttpError, unavailable } from "./errors.js";
import { estimatePromptTokens, reserve, settle, usageAfterError, usageOf, userSubject, type BudgetSubject, type SystemSubject } from "./aiBudget.js";
import type { CallUsage } from "./aiPricing.js";
import { assertAiAllowed } from "./practiceSettings.js";
import { serviceClient } from "./supabase.js";

export const FAST_MODEL = "claude-haiku-4-5";
export const DEEP_MODEL = "claude-sonnet-5-5";

/**
 * Models this code sends that answer a forced `tool_choice` with a 400 and think adaptively on every request:
 * Claude Sonnet 5.5 and Opus 5.5 (Fable 5.1 and 5.2 do too; add them here, with their `private.ai_prices` rows,
 * before using one). Compared as whole IDs. A structured call to one of them uses structured outputs
 * (`output_config.format`) instead of a forced tool, with adaptive thinking at a set effort and room for that
 * thinking in max_tokens. Every other model, FAST_MODEL included, keeps the forced tool and sends no thinking or
 * effort, exactly as before: Haiku 4.5 supports neither.
 */
const NO_FORCED_TOOL = new Set(["claude-sonnet-5-5", "claude-opus-5-5"]);
export const refusesForcedTool = (model: string): boolean => NO_FORCED_TOOL.has(model);

/**
 * How much those models think, unless a call asks for more. Low: these features run live, in session with a family,
 * and at low effort the model keeps its thinking short and skips it on simple requests. Chosen against the Sonnet 4.5
 * answers DEEP_MODEL replaced (narrative coherence, lists, the concierge, translation, the chat tools), same inputs
 * before and after. The two program recommenders ask for high (routes/ai.ts, routes/applicationAi.ts).
 */
export type Effort = "low" | "medium" | "high";
export const THINKING_EFFORT: Effort = "low";

/** Room for thinking at each effort; the most measured was about 5,300 tokens at high (thinking and answer together). */
const THINKING_ROOM: Record<Effort, number> = { low: 2_000, medium: 4_000, high: 6_000 };

/**
 * max_tokens on a thinking model: the call's own cap, plus 30% for the newer tokenizer (the same text is about 30%
 * more tokens than on Sonnet 4.5) and room for thinking, which counts against max_tokens though none of it is
 * returned. A cap sized for Sonnet 4.5's answer alone would cut the answer off.
 */
export const withThinkingRoom = (maxTokens: number, effort: Effort = THINKING_EFFORT): number =>
  Math.ceil(maxTokens * 1.3) + THINKING_ROOM[effort];

/**
 * What a counselor reads when the model declines (stop_reason "refusal"); asking again the same way gets the same
 * answer. No server-side fallback (`fallbacks`, beta): for Sonnet 5.5 it re-runs only cyber and frontier-AI declines,
 * which none of these features invite, and it would put a beta flag on every call.
 */
const DECLINED = "The AI declined this request. Try rewording it, or contact support if this keeps happening.";
const declined = () => new HttpError(422, DECLINED, "ai_declined");

// Structured outputs enforce these as constraints: types, enum, const, required, anyOf/allOf, $ref/$defs, and
// these string formats. Lengths, numeric bounds and item counts above one are not supported there, so
// outputSchema keeps them as a hint in the description, the way the SDK's own transform does.
const OUTPUT_FORMATS = new Set(["date-time", "time", "date", "duration", "email", "hostname", "uri", "ipv4", "ipv6", "uuid"]);
const HINT_ONLY = new Set([
  "minLength", "maxLength", "pattern", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf",
  "maxItems", "uniqueItems", "minProperties", "maxProperties", "patternProperties", "propertyNames",
]);

/**
 * A tool's JSON Schema as structured outputs accepts it: `additionalProperties: false` on every object, the
 * unsupported bounds moved into the description as a hint ("{maxLength: 200}"), `oneOf` read as `anyOf`, and
 * everything else (enum above all) kept as written. The SDK's transformJSONSchema (0.131) would demote `enum` to a
 * hint too, losing the severity, fit and axis-key choices, hence this one. Pure; the input is not changed.
 */
export function outputSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(outputSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  const hints: string[] = [];
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (key === "properties" || key === "$defs" || key === "definitions") {
      out[key] = Object.fromEntries(Object.entries((value ?? {}) as Record<string, unknown>).map(([k, v]) => [k, outputSchema(v)]));
    } else if (key === "items" || key === "anyOf" || key === "allOf" || key === "not") {
      out[key] = outputSchema(value);
    } else if (key === "oneOf") {
      out.anyOf = outputSchema(value);
    } else if (key === "additionalProperties") {
      // Set below: false on every object, whatever the tool schema said.
    } else if (key === "minItems") {
      if (value === 0 || value === 1) out.minItems = value;
      else hints.push(`minItems: ${JSON.stringify(value)}`);
    } else if (key === "format") {
      if (typeof value === "string" && OUTPUT_FORMATS.has(value)) out.format = value;
      else hints.push(`format: ${JSON.stringify(value)}`);
    } else if (HINT_ONLY.has(key)) {
      hints.push(`${key}: ${JSON.stringify(value)}`);
    } else {
      out[key] = value;
    }
  }
  const type = out.type;
  if (type === "object" || (Array.isArray(type) && type.includes("object")) || "properties" in out) out.additionalProperties = false;
  if (hints.length) out.description = [typeof out.description === "string" ? out.description : "", `{${hints.join(", ")}}`].filter(Boolean).join("\n\n");
  return out;
}

/**
 * The Messages API request for one structured answer, in the shape the model takes: structured outputs on a model
 * that refuses a forced tool (adaptive thinking at THINKING_EFFORT, max_tokens with thinking room), the forced tool
 * on every other model (unchanged). Shared by `runStructured` and the college-features batch entry
 * (lib/ingest/collegeFeatures.ts), so both follow the model.
 */
export function structuredRequest(o: {
  model: string;
  maxTokens: number;
  system: string;
  content: Anthropic.MessageParam["content"];
  schema: Record<string, unknown>;
  toolName: string;
  effort?: Effort;
  /**
   * Sent only on the forced-tool path and only when set (the college features job sets 0); every other call sends
   * none, as before. A thinking model (`refusesForcedTool`) refuses a non-default temperature, so it never gets one.
   * Haiku 4.5 takes it on the API version SDK 0.x sends (2023-06-01); API version 2026-10-21 (@anthropic-ai/sdk 1.0.0)
   * refuses it on every model, so drop it before that upgrade.
   */
  temperature?: number;
}): Anthropic.MessageCreateParamsNonStreaming {
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: o.content }];
  if (refusesForcedTool(o.model)) {
    const effort = o.effort ?? THINKING_EFFORT;
    return {
      model: o.model,
      max_tokens: withThinkingRoom(o.maxTokens, effort),
      thinking: { type: "adaptive" },
      output_config: { effort, format: { type: "json_schema", schema: outputSchema(o.schema) as Record<string, unknown> } },
      system: o.system,
      messages,
    };
  }
  return {
    model: o.model,
    max_tokens: o.maxTokens,
    ...(o.temperature !== undefined ? { temperature: o.temperature } : {}),
    system: o.system,
    messages,
    tools: [{ name: o.toolName, description: "Return the result in this exact structure.", input_schema: o.schema as never }],
    tool_choice: { type: "tool", name: o.toolName },
  };
}

/**
 * The structured answer in a response: the forced tool's input, or the JSON that structured outputs wrote as text
 * (read by block type: a thinking block may come first). Undefined when there is none or the text isn't
 * JSON (a cut-off answer).
 */
export function structuredValue(m: { content: ReadonlyArray<{ type: string }> }): unknown {
  const tool = m.content.find((b) => b.type === "tool_use") as { input?: unknown } | undefined;
  if (tool) return tool.input;
  const text = m.content
    .map((b) => (b.type === "text" ? (b as { text?: string }).text ?? "" : ""))
    .join("")
    .trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

let client: Anthropic | null = null;

/**
 * How long the client waits for a response to one request (for a stream, for it
 * to open; an open stream is not cut). The SDK's own default is ten minutes,
 * which held a counselor's click, its budget reservation and a cron run behind
 * one stalled call. Web research keeps its longer per-call timeout.
 */
const MODEL_TIMEOUT_MS = 120_000;

/** The shared client, for callers that run their own loop (AxIS). They keep the audit and the AI budget gate (lib/aiBudget.ts) themselves. */
export const anthropicClient = (): Anthropic => anthropic();

function anthropic(): Anthropic {
  if (!hasAnthropic) {
    throw unavailable("AI features aren't configured yet. Set ANTHROPIC_API_KEY.");
  }
  if (!client) client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, timeout: MODEL_TIMEOUT_MS });
  return client;
}

let keyCheck: ReturnType<typeof createKeyCheck> | null = null;

/**
 * Whether ANTHROPIC_API_KEY is set *and accepted*, for /health. A set-but-revoked
 * key used to read as healthy until a counselor opened AxIS; this asks
 * Anthropic (one cheap models.list call, cached) so monitoring sees it first.
 *
 * false: no key, or Anthropic refused it (401/403). true: Anthropic accepted it.
 * null: no firm answer yet. A timeout, outage or rate limit keeps the last
 * answer (lib/anthropicKeyCheck.ts). With `waitMs`, it answers within that
 * time from the cache and lets the check finish in the background.
 */
export async function anthropicKeyWorks(log?: KeyCheckLog, opts?: { waitMs?: number }): Promise<KeyStatus> {
  if (!hasAnthropic) return false;
  // Created lazily, behind the key check, so a keyless server never builds a client.
  keyCheck ??= createKeyCheck({
    list: () => anthropic().models.list({ limit: 1 }, { timeout: 5000, maxRetries: 0 }),
  });
  const kc = keyCheck;
  const answer = kc.check(log);
  return opts?.waitMs === undefined ? answer : withDeadline(answer, opts.waitMs, kc.peek);
}

export type AiModule =
  | "profile-summary" | "narrative-coherence" | "family-report" | "school-reframing"
  | "college-list" | "college-fit" | "concierge" | "scholarship-match" | "award-appeal"
  | "aid-report" | "draft-quality" | "essay-advice" | "visualizer" | "chat"
  // Must stay in step with the ai_runs.module CHECK constraint; an unknown
  // value fails the audit insert, not the request, so it would go unnoticed.
  | "document-tracker" | "essay-review" | "link-digest"
  | "parent-alert" | "file-filing"
  // v10 sync (overview): Mass invite's sort.
  | "mass-invite"
  // v10 sync (management-pipeline): AxIS drafting an email template.
  | "email-template"
  // v10 sync (colleges-events): Colleges › Search & research.
  | "college-research"
  // BACKEND_TODO §5: words -> search filters, cited web research, resource
  // Q&A, list builder explanations.
  | "college-search" | "web-research" | "resource-qa" | "list-explain"
  // SV Demo v2 (student view): Profile Update, AxIS collecting a student's news.
  | "profile-update"
  // A file the student handed in against a task, checked against what was asked.
  | "submission-review"
  | "activity-research"
  | "research-match"
  // AxIS on Claude Haiku 5.5 (lib/axis): the turn, the adjudicator, the memory fold, the cache pre-warm.
  | "axis" | "axis-verify" | "axis-memory" | "axis-warm"
  // AxIS reading a chat file once: the transcription of an image or a scanned PDF (20261108000001).
  | "axis-attachment"
  // Events Hub: finding a college's upcoming events on its own site (lib/eventsDiscovery.ts).
  | "events-discovery"
  // Import pipeline step 2: the column mapping (lib/imports/aiPlan.ts); cell cleanup is deferred.
  | "import-mapping" | "import-cleanup"
  // Resume builder: bullets drafted from a student's own activity rows (lib/resume.ts).
  | "resume"
  // A counselor's pasted meeting notes drafted into a summary and action items (lib/meetingSummary.ts).
  | "meeting-summary"
  // Application page: where the essay sits in an uploaded file (lib/applicationText.ts), and the Resume adjuster (lib/resumeAdjust.ts).
  | "essay-body" | "resume-adjust"
  // AI help filling the questionnaire's tables from typed words or a photo (lib/intakeFill.ts).
  | "intake-fill"
  // A message to a family in their own language, and a family's reply back in English (lib/translate.ts); 20261110000002.
  | "message-translate"
  // Cited catalog proposals from a school's own pages (lib/catalogProposals.ts); 20261111000011.
  | "catalog-proposals"
  // Core features and opportunities read off a college's own pages (lib/ingest/collegeFeatures.ts); 20261124000007.
  | "college-features"
  // A college's disability services and learning support, read off its own pages (lib/collegeAccessibility.ts); 20261127000003.
  | "college-accessibility"
  // Estimate with AI on the stat polygon (routes/ai.ts, lib/polygonEstimate.ts); 20261125000002.
  | "polygon-estimate"
  // The Follow-up agent's nightly drafts (lib/agents/followUpWriter.ts); 20270101010000.
  | "agent-follow-up";

/**
 * A file the model reads directly: a PDF as a document block, an image as an
 * image block. Base64 of the stored bytes; the caller checks type and size.
 */
export type AiAttachment = {
  mediaType: "application/pdf" | "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  data: string;
  title?: string;
};

export type RunOptions<T> = {
  request: FastifyRequest;
  module: AiModule;
  studentId?: string | null;
  system: string;
  prompt: string;
  /** JSON Schema for the single tool the model must call. */
  schema: Record<string, unknown>;
  toolName: string;
  model?: string;
  maxTokens?: number;
  /**
   * How hard a thinking model (DEEP_MODEL) thinks, when THINKING_EFFORT (low) isn't enough for this call. Ignored on
   * FAST_MODEL, which takes no effort.
   */
  effort?: Effort;
  /** Sampling temperature, on the forced-tool path only (see `structuredRequest`). Unset sends none. */
  temperature?: number;
  /** Files the model reads alongside the prompt (see AiAttachment). */
  attachments?: AiAttachment[];
  /** Last line of defence over model output before it is stored or returned. */
  validate?: (value: unknown) => T;
  /** Which context sections the prompt carried (names only), stored on the audit row. */
  contextUsage?: ContextUsage;
  /**
   * Token usage, reported as soon as the model answers (before `validate`, so
   * an answer that fails validation is still counted). A throwing callback is
   * ignored. Used for per-import AI spend (lib/imports/spend.ts).
   */
  onUsage?: (u: { inputTokens: number; outputTokens: number; model: string }) => void | Promise<void>;
};

function userContent(prompt: string, attachments: AiAttachment[] | undefined): Anthropic.MessageParam["content"] {
  if (!attachments?.length) return prompt;
  const blocks: Anthropic.ContentBlockParam[] = attachments.map((a) =>
    a.mediaType === "application/pdf"
      ? {
          type: "document" as const,
          source: { type: "base64" as const, media_type: "application/pdf" as const, data: a.data },
          ...(a.title ? { title: a.title.slice(0, 200) } : {}),
        }
      : { type: "image" as const, source: { type: "base64" as const, media_type: a.mediaType, data: a.data } }
  );
  blocks.push({ type: "text", text: prompt });
  return blocks;
}

/**
 * Who a call is for and where it logs: a request, or a job with no request behind it. `subject` is whose budget it
 * spends: a signed-in caller's (`userSubject`, a student's daily limits for a student), or a system job's (no actor).
 * Unset: the actor's own, at the counselor's limits (a job acting for a counselor).
 */
type CallContext = {
  actorId: string | null;
  subject?: BudgetSubject;
  log: { warn(obj: unknown, msg?: string): void; error(obj: unknown, msg?: string): void };
};

export async function runStructured<T>(opts: RunOptions<T>): Promise<T> {
  const { request, ...rest } = opts;
  // The practice's Data & privacy switches come before the budget is spent.
  await assertAiAllowed(request, opts.module);
  const actorId = request.auth.userId;
  return structuredCall(rest, { actorId, subject: userSubject(actorId, request.profile?.role), log: request.log });
}

/**
 * `runStructured` for work with no request behind it: a webhook storing a
 * family's reply, a cron retrying one. It reserves against `actorId`'s budget,
 * writes the same `ai_runs` row and hides provider errors the same way, but it
 * does NOT check the practice's Data & privacy switches, because there is no
 * signed-in caller to read them for. The caller must have decided that already
 * (`studentPracticeSettings`, failing closed) before it spends anything.
 * `budget`: whose allowance it spends when that isn't the actor's own (a nightly agent's, lib/agents/).
 */
export async function runStructuredUnattended<T>(
  opts: Omit<RunOptions<T>, "request"> & { actorId: string; log: CallContext["log"]; budget?: BudgetSubject }
): Promise<T> {
  const { actorId, log, budget, ...rest } = opts;
  return structuredCall(rest, { actorId, subject: budget, log });
}

/**
 * `runStructured` for a system job that acts for nobody (no signed-in caller, no practice): the ai_runs row has no
 * actor and the call spends the job's own system budget plus the company line (lib/aiBudget.ts). There are no
 * practice switches to read. The caller passes only public facts, never a student's.
 */
export async function runSystemStructured<T>(
  opts: Omit<RunOptions<T>, "request" | "studentId"> & { job: "catalog-proposals" | "college-features"; log: CallContext["log"] }
): Promise<T> {
  const { job, log, ...rest } = opts;
  return structuredCall({ ...rest, studentId: null }, { actorId: null, subject: { system: job }, log });
}

async function structuredCall<T>(opts: Omit<RunOptions<T>, "request">, ctx: CallContext): Promise<T> {
  const { module, studentId } = opts;
  const { actorId } = ctx;

  const model = opts.model ?? FAST_MODEL;
  const content = userContent(opts.prompt, opts.attachments);
  const params = structuredRequest({
    model,
    maxTokens: opts.maxTokens ?? 2048,
    system: opts.system,
    content,
    schema: opts.schema,
    toolName: opts.toolName,
    effort: opts.effort,
    temperature: opts.temperature,
  });
  // A programming mistake, not a user error: a call with no actor must name its system budget.
  const subject: BudgetSubject | null = ctx.subject ?? (actorId ? { userId: actorId } : null);
  if (!subject) throw new Error("structuredCall: no actor and no system budget");
  // Every model call reserves against the budget first (lib/aiBudget.ts) and settles after, whatever happens.
  // The schema counts towards the prompt whether it travels as a tool or as the output format.
  const hold = await reserve(
    subject,
    {
      model,
      maxOutputTokens: params.max_tokens,
      promptTokens: estimatePromptTokens({ system: opts.system, tools: params.tools ?? [{ input_schema: opts.schema }], messages: params.messages }),
      module,
    },
    ctx.log
  );
  let used: CallUsage | "unused" | null = null;
  let answered = false;
  const svc = serviceClient();
  const startedAt = Date.now();

  let runId: string | null = null;
  if (svc) {
    const { data } = await svc
      .from("ai_runs")
      .insert({
        actor_id: actorId,
        student_id: studentId ?? null,
        module,
        model,
        status: "running",
        // Never store the whole prompt: it contains the student's record.
        input: { promptChars: opts.prompt.length, attachments: opts.attachments?.length ?? 0, context: opts.contextUsage ?? null },
      })
      .select("id")
      .single();
    runId = data?.id ?? null;
  }

  // The first outcome recorded is the one that stands: a refusal stays "blocked" when the catch below runs.
  let closed = false;
  const finish = async (
    status: "succeeded" | "failed" | "blocked",
    extra: Record<string, unknown>
  ) => {
    if (closed || !svc || !runId) return;
    closed = true;
    await svc
      .from("ai_runs")
      .update({
        status,
        latency_ms: Date.now() - startedAt,
        completed_at: new Date().toISOString(),
        ...extra,
      })
      .eq("id", runId);
  };

  try {
    const response = await anthropic().messages.create(params);
    used = usageOf(response);
    answered = true;

    if (opts.onUsage) {
      try {
        await opts.onUsage({ inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens, model });
      } catch {
        // Spend accounting must never break the call it describes.
      }
    }

    const tokens = { input_tokens: response.usage.input_tokens, output_tokens: response.usage.output_tokens };
    if (response.stop_reason === "refusal") {
      await finish("blocked", { ...tokens, error: "refusal" });
      throw declined();
    }
    const raw = structuredValue(response);
    if (raw === undefined) {
      // A thinking model that ran out of room stops mid-answer: the JSON is cut off.
      await finish("failed", { ...tokens, error: response.stop_reason === "max_tokens" ? "model ran out of output tokens" : "model returned no structured output" });
      throw unavailable("The model didn't return a usable result. Try again.");
    }

    const value = opts.validate ? opts.validate(raw) : (raw as T);

    await finish("succeeded", {
      input_tokens: response.usage.input_tokens,
      output_tokens: response.usage.output_tokens,
    });

    return value;
  } catch (err) {
    if (!answered) used = usageAfterError(err);
    const message = err instanceof Error ? err.message : "unknown error";
    await finish("failed", { error: message.slice(0, 500) });
    // Log server-side; hand the client something safe with no key hints.
    ctx.log.error({ module, err }, "AI call failed");
    if (err && typeof err === "object" && "statusCode" in err) throw err;
    // `cause` stays on the server (the error handler sends the message and code only); a job reads it to know a refused
    // key, which no retry will fix, from a busy moment.
    throw Object.assign(unavailable("The AI service is unavailable right now. Try again shortly."), { cause: err });
  } finally {
    await settle(hold, used, ctx.log);
  }
}

/** A turn's content is text, or (the latest user turn, carrying the chat's files) content blocks. */
export type ChatTurn = { role: "user" | "assistant"; content: string | Anthropic.Messages.ContentBlockParam[] };

const turnChars = (c: ChatTurn["content"]) =>
  typeof c === "string" ? c.length : c.reduce((n, b) => n + (b.type === "text" ? b.text.length : 0), 0);

/**
 * Streaming chat completion. Unlike runStructured this is multi-turn, free-form
 * text, and streams token deltas via `onDelta` — but it keeps the same audit
 * and budget discipline: the AI budget gate (reserve, then settle with the final
 * usage), and an `ai_runs` row. Callers are responsible for transport (SSE).
 */
export async function streamChat(opts: {
  request: FastifyRequest;
  studentId?: string | null;
  system: string;
  messages: ChatTurn[];
  model?: string;
  maxTokens?: number;
  onDelta: (text: string) => void;
  /** Which context sections the prompt carried (names only), stored on the audit row. */
  contextUsage?: ContextUsage | null;
}): Promise<{ text: string; runId: string | null }> {
  const { request, studentId } = opts;
  const actorId = request.auth.userId;

  const model = opts.model ?? FAST_MODEL;
  const thinks = refusesForcedTool(model);
  const maxTokens = thinks ? withThinkingRoom(opts.maxTokens ?? 1200) : (opts.maxTokens ?? 1200);
  const messages = opts.messages.map((m) => ({ role: m.role, content: m.content }));
  const hold = await reserve(
    userSubject(actorId, request.profile?.role),
    { model, maxOutputTokens: maxTokens, promptTokens: estimatePromptTokens({ system: opts.system, messages }), module: "chat" },
    request.log
  );
  let used: CallUsage | "unused" | null = null;
  let started = false;
  const svc = serviceClient();
  const startedAt = Date.now();

  let runId: string | null = null;
  if (svc) {
    const { data } = await svc
      .from("ai_runs")
      .insert({
        actor_id: actorId,
        student_id: studentId ?? null,
        module: "chat",
        model,
        status: "running",
        input: {
          promptChars: opts.messages.reduce((n, m) => n + turnChars(m.content), 0),
          files: opts.messages.reduce((n, m) => n + (typeof m.content === "string" ? 0 : m.content.filter((b) => b.type !== "text").length), 0),
          context: opts.contextUsage ?? null,
        },
      })
      .select("id")
      .single();
    runId = data?.id ?? null;
  }

  // The first outcome recorded is the one that stands: a refusal stays "blocked" when the catch below runs.
  let closed = false;
  const finish = async (status: "succeeded" | "failed" | "blocked", extra: Record<string, unknown>) => {
    if (closed || !svc || !runId) return;
    closed = true;
    await svc
      .from("ai_runs")
      .update({
        status,
        latency_ms: Date.now() - startedAt,
        completed_at: new Date().toISOString(),
        ...extra,
      })
      .eq("id", runId);
  };

  try {
    let text = "";
    const stream = anthropic().messages.stream({
      model,
      max_tokens: maxTokens,
      // A thinking model thinks briefly at low effort; Haiku 4.5 gets neither field.
      ...(thinks ? { thinking: { type: "adaptive" as const }, output_config: { effort: THINKING_EFFORT } } : {}),
      system: opts.system,
      messages,
    });
    stream.on("streamEvent", () => {
      started = true;
    });
    // Only text reaches the counselor: a thinking model's thinking blocks stream with no text.
    stream.on("text", (delta: string) => {
      text += delta;
      opts.onDelta(delta);
    });

    const final = await stream.finalMessage();
    used = usageOf(final);
    if (final.stop_reason === "refusal") {
      // Declined before or part-way through the answer: whatever streamed is not an answer, and is not saved.
      await finish("blocked", { input_tokens: final.usage.input_tokens, output_tokens: final.usage.output_tokens, error: "refusal" });
      throw declined();
    }
    await finish("succeeded", {
      input_tokens: final.usage.input_tokens,
      output_tokens: final.usage.output_tokens,
    });

    return { text, runId };
  } catch (err) {
    if (used === null) used = usageAfterError(err, { started });
    const message = err instanceof Error ? err.message : "unknown error";
    await finish("failed", { error: message.slice(0, 500) });
    request.log.error({ module: "chat", err }, "AI chat stream failed");
    if (err instanceof HttpError) throw err;
    throw unavailable("AxIS is unavailable right now. Try again in a few minutes.");
  } finally {
    await settle(hold, used, request.log);
  }
}

/**
 * The essay guardrail.
 *
 * Meridies must stay well clear of writing, or closely approximating, essay
 * prose. Advice comes back as short bullets, and anything that reads like a
 * drafted paragraph is rejected here rather than trusted to the prompt — a
 * system prompt is a request, not an enforcement mechanism.
 */
const MAX_BULLET_CHARS = 240;
const MAX_SENTENCES = 2;

/** One bullet's worth of advice, or a paragraph wearing a bullet's clothes. */
export function isAdviceNotProse(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > MAX_BULLET_CHARS) return false;
  const sentences = t.split(/[.!?]+\s+/).filter((s) => s.trim().length > 0);
  return sentences.length <= MAX_SENTENCES;
}

export function enforceNoProse(bullets: string[]): string[] {
  return bullets.map((b) => b.trim()).filter(isAdviceNotProse);
}

/**
 * The editing-mode guardrail.
 *
 * Two-dimensional essay review may make DIRECT changes, but only to
 * grammar/usage mechanics — "their" for "there", a missing comma, a tense
 * slip. A replacement that rewrites the thought is essay prose with an edit
 * button on it, and the product does not do that.
 *
 * Enforced here in code, on the model's output, because the schema constraint
 * (grammar dimension, <= 200 chars) is the floor and the prompt is only a
 * request. Returns the accepted replacement, or null when the mark must
 * degrade to a comment.
 */
const MAX_EDIT_CHARS = 120;
const MAX_EDIT_WORDS = 15;
const MAX_EDIT_GROWTH_CHARS = 30;

export function enforceMechanicalEdit(
  dimension: "content" | "grammar",
  quoted: string,
  replacement: string | null | undefined
): string | null {
  // Content marks describe the problem. They never carry the words.
  if (dimension !== "grammar") return null;

  const next = (replacement ?? "").trim();
  const from = quoted.trim();
  if (!next || next === from) return null;

  if (next.length > MAX_EDIT_CHARS) return null;
  // An "edit" that balloons the span is a rewrite, whatever it is labelled.
  if (next.length > from.length + MAX_EDIT_GROWTH_CHARS) return null;
  if (next.split(/\s+/).filter(Boolean).length > MAX_EDIT_WORDS) return null;

  // Mechanics fix a span; they do not add new sentences to it.
  const sentenceCount = (s: string) =>
    s.split(/[.!?]+(?:\s|$)/).filter((part) => part.trim().length > 0).length;
  if (sentenceCount(next) > Math.max(1, sentenceCount(from))) return null;

  return next;
}

export const ESSAY_REVIEW_SYSTEM = [
  "You review a student's college application essay on exactly two dimensions:",
  "  content quality  - does it answer the prompt, is it specific, does it show rather than assert",
  "  grammar / usage  - spelling, agreement, punctuation, tense, word choice mechanics",
  "",
  "You MARK problems. You do not rewrite the essay.",
  "",
  "Hard rules, no exceptions:",
  "- Never draft, ghostwrite, rewrite, continue or 'polish' the student's prose.",
  "- Never produce example sentences the student could paste in.",
  "- A content mark explains what is weak and what the student should do about it. It carries NO replacement text.",
  "- A grammar mark may carry a replacement, but only a mechanical one: a corrected word, a punctuation fix, an agreement fix. Never a reworded idea.",
  "- Every mark quotes the exact span it is about, copied verbatim from the draft.",
  "- Each comment is at most two sentences and points at the student's own material.",
  "",
  "If you cannot make a point without writing prose for them, say what is missing instead.",
].join("\n");

export const NO_PROSE_SYSTEM = [
  "You advise on college application essays. You NEVER write essay prose.",
  "",
  "Hard rules, no exceptions:",
  "- Never draft, ghostwrite, rewrite, or 'polish' a sentence or paragraph of the student's essay.",
  "- Never produce example prose the student could paste in, even as illustration.",
  "- Never continue, complete, or expand the student's draft.",
  "- Output only short, actionable bullets: what to change and why, in the counselor's voice.",
  "- Each bullet is at most two sentences.",
  "- Point at the student's own material ('your robotics anecdote in paragraph 3') rather than supplying new material.",
  "",
  "If asked to write prose, refuse in one bullet and give advice instead.",
].join("\n");

// ---- Web research with citations -----------------------------------------------------

/**
 * Research answers use the most capable current model: a counselor acts on
 * them. Everything else stays on FAST_MODEL.
 */
export const RESEARCH_MODEL = "claude-opus-5-5";

/**
 * Where research may look. Plain hostnames (subdomains included); the tools
 * take no wildcards, so a question about one school also adds that school's
 * own site (see researchDomains).
 */
export const RESEARCH_DOMAINS = [
  "collegeboard.org",
  "act.org",
  "commonapp.org",
  "universityofcalifornia.edu",
  "ucop.edu",
  "calstate.edu",
  "studentaid.gov",
  "ed.gov",
  "csac.ca.gov",
  "fairtest.org",
  "collegescorecard.ed.gov",
] as const;

/** The allow-list plus the schools' own sites, as bare hostnames (max 64). */
export function researchDomains(extraSites: (string | null | undefined)[] = []): string[] {
  const hosts = extraSites
    .map((s) => {
      try {
        return s ? new URL(/^https?:\/\//.test(s) ? s : `https://${s}`).hostname.replace(/^www\./, "").toLowerCase() : null;
      } catch {
        return null;
      }
    })
    .filter((h): h is string => !!h && h.includes(".") && /^[a-z0-9.-]+$/.test(h));
  return [...new Set([...RESEARCH_DOMAINS, ...hosts])].slice(0, 64);
}

export type Cited = { url: string; title: string | null; citedText: string };
export type ResearchPart = { text: string; citations: Cited[] };
export type ResearchResult = {
  /** The answer in order; a part with no citations is connective text, not a claim. */
  parts: ResearchPart[];
  /** Every distinct source cited. */
  sources: { url: string; title: string | null }[];
  runId: string | null;
  refused: boolean;
  /** Every search query and fetched URL the model asked for, de-duplicated, in order. Empty when nothing ran. */
  queries: string[];
  /** Every URL that came back in a search result or a fetch, de-duplicated, in order. Empty when nothing ran. */
  seenUrls: string[];
  /** The same pages with the title the search result or fetch gave them (null when none). Absent from older callers. */
  seenPages?: { url: string; title: string | null }[];
  /** What the call spent, summed over its turns (absent from older callers and test doubles). */
  usage?: ResearchSpend;
};

/** A research call's spend: tokens and server tool requests, summed over every turn. */
export type ResearchSpend = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  webSearches: number;
  webFetches: number;
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/**
 * What the model searched for and which pages it actually saw, from response
 * content blocks. Pure and tolerant: an errored search or fetch result, an
 * unknown block type or an odd shape contributes nothing and never throws.
 */
export function extractResearchActivity(blocks: readonly unknown[]): { queries: string[]; seenUrls: string[] } {
  const queries = new Set<string>();
  const seenUrls = new Set<string>();
  for (const block of blocks) {
    if (!isRecord(block)) continue;
    if (block.type === "server_tool_use") {
      const input = block.input;
      if (!isRecord(input)) continue;
      if (block.name === "web_search" && typeof input.query === "string" && input.query) queries.add(input.query);
      if (block.name === "web_fetch" && typeof input.url === "string" && input.url) queries.add(input.url);
    } else if (block.type === "web_search_tool_result") {
      if (!Array.isArray(block.content)) continue;
      for (const r of block.content) if (isRecord(r) && typeof r.url === "string" && r.url) seenUrls.add(r.url);
    } else if (block.type === "web_fetch_tool_result") {
      const c = block.content;
      if (isRecord(c) && c.type === "web_fetch_result" && typeof c.url === "string" && c.url) seenUrls.add(c.url);
    }
  }
  return { queries: [...queries], seenUrls: [...seenUrls] };
}

/**
 * The pages a run saw with their titles, from search results and fetches (first title wins), in order. Pure and
 * tolerant like `extractResearchActivity`. Research uses it to give a college candidate whose citation the API
 * couldn't attach (the model wrote it as text) a page the run really saw that is titled with that college's name.
 */
export function extractSeenPages(blocks: readonly unknown[]): { url: string; title: string | null }[] {
  const pages = new Map<string, string | null>();
  const add = (url: unknown, title: unknown) => {
    if (typeof url !== "string" || !url) return;
    const t = typeof title === "string" && title.trim() ? title.trim().slice(0, 300) : null;
    if (!pages.has(url) || (pages.get(url) === null && t)) pages.set(url, t);
  };
  for (const block of blocks) {
    if (!isRecord(block)) continue;
    if (block.type === "web_search_tool_result" && Array.isArray(block.content)) {
      for (const r of block.content) if (isRecord(r)) add(r.url, r.title);
    } else if (block.type === "web_fetch_tool_result" && isRecord(block.content) && block.content.type === "web_fetch_result") {
      const c = block.content;
      const doc = isRecord(c.content) ? c.content : null;
      add(c.url, doc && typeof doc.title === "string" ? doc.title : null);
    }
  }
  return [...pages].map(([url, title]) => ({ url, title }));
}

const RESEARCH_SYSTEM = [
  "You research US college admissions and financial aid facts for a college counselor.",
  "Use web search and web fetch, and answer only from what you find on the allowed official sites.",
  "Every factual claim must rest on a source you retrieved. If you can't find it on an allowed site, say you couldn't confirm it instead of answering from memory.",
  "Name the admission cycle or aid year a fact belongs to whenever the source does.",
  "Be brief: a few short sentences or bullets for the counselor. Never write essay prose for a student.",
].join("\n");

/**
 * One cited research answer. Same audit and budget discipline as runStructured:
 * the AI budget gate on every API call, an ai_runs row. A refusal or a
 * pause is handled here; the caller gets parts with their citations.
 */
type ResearchOptions = {
  module: AiModule;
  question: string;
  /** Facts or catalog rows the answer should be read against (not instructions). */
  context?: string;
  /** Allowed domains; omit (with no blockedDomains) to search the open web. Exclusive with blockedDomains. */
  domains?: string[];
  /** Domains the tools must never use. Exclusive with domains: the API takes only one of the two. */
  blockedDomains?: string[];
  /** Replaces the default research system prompt. */
  system?: string;
  studentId?: string | null;
  maxSearches?: number;
  /** Defaults to RESEARCH_MODEL. Events discovery runs on Sonnet (DISCOVERY_MODEL in lib/eventsDiscovery.ts). */
  model?: string;
  /** A system job's budget (runSystemResearch only; ignored with a signed-in caller). Defaults to events-discovery. */
  budget?: SystemSubject;
};

type ResearchLog = { warn(o: unknown, m?: string): void; error(o: unknown, m?: string): void };

/** Who a research call is for: the signed-in caller and their role, or nobody (a scheduled job). */
type ResearchActor = { id: string; role: string | null | undefined } | null;

/**
 * Whose budget a research call spends: the signed-in user's, at a student's daily limits for a student (sweep
 * 2026-11-28, X2: a student's school-profile lookup was charged at the counselor's), or the events-discovery system
 * budget for a job.
 */
export function researchSubject(actor: ResearchActor, budget: SystemSubject = "events-discovery"): BudgetSubject {
  return actor ? userSubject(actor.id, actor.role) : { system: budget };
}

/**
 * Cited research for a signed-in user: their AI switch first, then each API
 * call through the AI budget gate on their budget, audited under their name.
 */
export async function runWebResearch(opts: ResearchOptions & { request: FastifyRequest }): Promise<ResearchResult> {
  // A programming mistake, not a user error: refuse before anything is audited or sent.
  if (opts.domains !== undefined && opts.blockedDomains !== undefined) {
    throw new Error("runWebResearch: pass domains or blockedDomains, not both");
  }
  const { request, module } = opts;
  await assertAiAllowed(request, module);
  return research(opts, { id: request.auth.userId, role: request.profile?.role }, request.log);
}

/**
 * Cited research a scheduled job runs, with nobody signed in: the ai_runs row
 * has no actor, and it spends a system budget (lib/aiBudget.ts): `budget`, else events-discovery.
 * The caller must pass only public facts, never a student's.
 */
export async function runSystemResearch(opts: ResearchOptions, log: ResearchLog): Promise<ResearchResult> {
  if (opts.domains !== undefined && opts.blockedDomains !== undefined) {
    throw new Error("runSystemResearch: pass domains or blockedDomains, not both");
  }
  return research({ ...opts, studentId: null }, null, log);
}

async function research(opts: ResearchOptions, actor: ResearchActor, log: ResearchLog): Promise<ResearchResult> {
  const { module } = opts;
  const actorId = actor?.id ?? null;
  const domainScope: { allowed_domains?: string[]; blocked_domains?: string[] } =
    opts.domains !== undefined
      ? { allowed_domains: opts.domains }
      : opts.blockedDomains?.length
        ? { blocked_domains: opts.blockedDomains }
        : {};
  const svc = serviceClient();
  const startedAt = Date.now();
  let runId: string | null = null;
  if (svc) {
    const { data } = await svc
      .from("ai_runs")
      .insert({
        actor_id: actorId,
        student_id: opts.studentId ?? null,
        module,
        model: opts.model ?? RESEARCH_MODEL,
        status: "running",
        input: {
          promptChars: opts.question.length + (opts.context?.length ?? 0),
          domains: opts.domains?.length ?? 0,
          allowedDomains: opts.domains?.length ?? 0,
          blockedDomains: opts.blockedDomains?.length ?? 0,
        },
      })
      .select("id")
      .single();
    runId = data?.id ?? null;
  }
  const finish = async (status: "succeeded" | "failed" | "blocked", extra: Record<string, unknown>) => {
    if (!svc || !runId) return;
    await svc
      .from("ai_runs")
      .update({ status, latency_ms: Date.now() - startedAt, completed_at: new Date().toISOString(), ...extra })
      .eq("id", runId);
  };

  const userText = opts.context
    ? `${opts.question}\n\n<catalog_facts>\n${opts.context}\n</catalog_facts>\nThe catalog facts are what Meridies has on file; check them against the sources and say where a source disagrees.`
    : opts.question;
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: userText }];

  try {
    let inputTokens = 0;
    let outputTokens = 0;
    const spent: ResearchSpend = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, webSearches: 0, webFetches: 0 };
    let response: Anthropic.Beta.BetaMessage | null = null;
    const queries = new Set<string>();
    const seenUrls = new Set<string>();
    const seenPages = new Map<string, string | null>();
    // Server tools can pause a long turn; resume it a few times at most. Each API call reserves on its own.
    const subject = researchSubject(actor, actor ? undefined : opts.budget);
    const model = opts.model ?? RESEARCH_MODEL;
    for (let turn = 0; turn < 4; turn++) {
      const hold = await reserve(
        subject,
        { model, maxOutputTokens: 16000, webSearches: opts.maxSearches ?? 5, promptTokens: estimatePromptTokens({ system: opts.system ?? RESEARCH_SYSTEM, messages }), module },
        log
      );
      let used: CallUsage | "unused" | null = null;
      try {
        response = await anthropic().beta.messages.create(
          {
            model: opts.model ?? RESEARCH_MODEL,
            max_tokens: 16000,
            betas: ["server-side-fallback-2026-07-01"],
            fallbacks: "default",
            output_config: { effort: "medium" },
            system: opts.system ?? RESEARCH_SYSTEM,
            // The basic tool versions on purpose: the _20260209 ones filter results
            // through code execution, and the answer then comes back with empty
            // citation lists (checked 10/7). "A link for every claim" needs the
            // per-sentence web_search_result_location citations these give.
            tools: [
              { type: "web_search_20250305", name: "web_search", ...domainScope, max_uses: opts.maxSearches ?? 5 },
              { type: "web_fetch_20250910", name: "web_fetch", ...domainScope, max_uses: 3, citations: { enabled: true }, max_content_tokens: 20000 },
            ],
            messages,
          },
          { timeout: 180_000 }
        );
        used = usageOf(response);
      } catch (err) {
        used = usageAfterError(err);
        throw err;
      } finally {
        await settle(hold, used, log);
      }
      inputTokens += response.usage.input_tokens;
      outputTokens += response.usage.output_tokens;
      spent.inputTokens += response.usage.input_tokens;
      spent.outputTokens += response.usage.output_tokens;
      spent.cacheReadTokens += response.usage.cache_read_input_tokens ?? 0;
      spent.cacheWriteTokens += response.usage.cache_creation_input_tokens ?? 0;
      spent.webSearches += response.usage.server_tool_use?.web_search_requests ?? 0;
      spent.webFetches += response.usage.server_tool_use?.web_fetch_requests ?? 0;
      const activity = extractResearchActivity(response.content);
      for (const q of activity.queries) queries.add(q);
      for (const u of activity.seenUrls) seenUrls.add(u);
      for (const pg of extractSeenPages(response.content)) if (!seenPages.has(pg.url) || seenPages.get(pg.url) === null) seenPages.set(pg.url, pg.title);
      if (response.stop_reason !== "pause_turn") break;
      messages.push({ role: "assistant", content: response.content });
    }
    if (!response) throw new Error("no response");

    if (response.stop_reason === "refusal") {
      await finish("blocked", { input_tokens: inputTokens, output_tokens: outputTokens, error: "refusal" });
      return { parts: [], sources: [], runId, refused: true, queries: [...queries], seenUrls: [...seenUrls], seenPages: [...seenPages].map(([url, title]) => ({ url, title })), usage: spent };
    }

    const parts: ResearchPart[] = [];
    for (const block of response.content) {
      if (block.type !== "text" || !block.text.trim()) continue;
      const citations: Cited[] = [];
      for (const c of block.citations ?? []) {
        if (c.type === "web_search_result_location") {
          citations.push({ url: c.url, title: c.title ?? null, citedText: c.cited_text });
        } else if (c.type === "char_location" || c.type === "page_location" || c.type === "content_block_location") {
          const title = "document_title" in c ? (c.document_title ?? null) : null;
          // Fetched pages cite as documents; their URL is in the title when the API gives no other.
          if (title && /^https?:\/\//.test(title)) citations.push({ url: title, title, citedText: c.cited_text });
        }
      }
      parts.push({ text: block.text, citations });
    }
    const seen = new Map<string, string | null>();
    for (const p of parts) for (const c of p.citations) if (!seen.has(c.url)) seen.set(c.url, c.title);

    await finish("succeeded", { input_tokens: inputTokens, output_tokens: outputTokens });
    return {
      parts,
      sources: [...seen].map(([url, title]) => ({ url, title })),
      runId,
      refused: false,
      queries: [...queries],
      seenUrls: [...seenUrls],
      seenPages: [...seenPages].map(([url, title]) => ({ url, title })),
      usage: spent,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown error";
    await finish("failed", { error: message.slice(0, 500) });
    log.error({ module, err }, "AI research failed");
    if (err instanceof HttpError) throw err;
    throw unavailable("Research is unavailable right now. Try again shortly.");
  }
}
