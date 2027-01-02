/**
 * One AxIS turn, start to finish.
 *
 *   1. In parallel: the counselor's roster, the college index, the student's
 *      record (or the roster view), memory, connected apps, the chat
 *      student's facts, and a speculative document search on the raw
 *      question. All but the search are cached in-process for a minute or
 *      more, so a follow-up starts with most of this already in hand.
 *   2. Understanding, in code (lib/axis/nlu.ts): intent, entities, dates.
 *   3. The answer compiler: a lookup with one right answer is answered from
 *      the rows, with no model call (lib/axis/compiler.ts).
 *   4. Essay requests go to the guarded bullet path.
 *   5. The evidence planner fetches what the answer will need, in parallel
 *      (lib/axis/planner.ts).
 *   6. A compound question fans out to specialists, then one streamed
 *      synthesis; anything else is one streamed specialist (lib/axis/loop.ts,
 *      lib/axis/specialists.ts).
 *   7. While it streams, every figure is checked against the evidence
 *      (lib/axis/grounding.ts); citations are resolved against the ledger.
 *
 * The route then saves the answer, sends `done`, and runs the adjudicator
 * and the memory fold after the counselor can already type again.
 */
import { EARLIER_FILE_MAX_CHARS, earlierFilesMessage, fileBlocks, fileTokens, noFiles, withFiles, type FileBlocks } from "./attachments.js";
import { errInfo, flagsReady } from "./failsafe.js";
import { quotedRuns, type QuoteRun } from "./quotes.js";
import { freeBlocks } from "../context/freeText.js";
import type Anthropic from "@anthropic-ai/sdk";
import type { FastifyRequest } from "fastify";
import { enforceNoProse, NO_PROSE_SYSTEM } from "../anthropic.js";
import { ProseGate } from "../proseGuard.js";
import { buildRosterContext, signerLine } from "../chat.js";
import { UNTRUSTED_DATA_RULE, wrapUntrusted } from "../context/pack.js";
import type { ContextUsage } from "../context/types.js";
import { HttpError, unavailable } from "../errors.js";
import { z } from "zod";
import { compileDirect } from "./compiler.js";
import { cachedStudentContext, loadRoster, studentFacts } from "./data.js";
import { loadCollegeIndex, type CollegeIndex } from "./entities.js";
import { EvidenceIndex, LiveGrounder, type SentenceCheck } from "./grounding.js";
import { dropInvalidCitations, renderSource, resolveCitations, SourceLedger, type Citation } from "./ledger.js";
import { settle, type Hold } from "../aiBudget.js";
import { axisGate, closeRun, messagesApi, openRun, isModelDown, structured, type Run } from "./llm.js";
import { addUsage, emptyUsage, runLoop, type LoopOptions, type MessagesApi, type Usage } from "./loop.js";
import { loadHistory } from "./memory.js";
import {
  AXIS_MODEL,
  effortMessage,
  estimateTokens,
  featureOn,
  modeMessage,
  PER_MESSAGE_EFFORT_BETA,
  PINNED_EFFORT,
  PROMPT_TOKEN_BUDGET,
  THINKING,
  type Effort,
} from "./models.js";
import { asksForEssayText, dampQuestions, nextState, scoreIntents, understand, type DialogueState, type Understanding } from "./nlu.js";
import { gatherEvidence, type StepTiming } from "./planner.js";
import { getConnectors, getRetrieval, retrievalReady, type RetrievedChunk } from "./ports.js";
import { AXIS_SYSTEM, effortFor, modeLine, PROFILES, type Mode } from "./profiles.js";
import { coveredParts, renderFindings, runSpecialists, specialistTasks } from "./specialists.js";
import { isReadOnly, readsOutside, runTool, toolLabel, toolList, type ProposedAction, type ToolContext } from "./tools.js";
import { markShort, newTurnBudget, recentActionsText, type OpContext, type OperationEvent } from "./ops/run.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import { axisNow } from "./clock.js";
import { counselorZone, dayIn, DEFAULT_ZONE, timeIn, validZone, weekdayIn } from "./tz.js";
import { continueReply, draftBlock, LINES, missingOf, outcomeCodes, statusLines } from "./drafts/lines.js";
import { anyOutside, closeIfDone, isOpen, patchHeader, saveDraft } from "./drafts/state.js";
import { startDraftTurn } from "./drafts/turn.js";
import { fileIfReady } from "./drafts/write.js";
import { COLLEGE_ATTRIBUTES } from "./lexicon.js";
import { PROFILES as CONTEXT_PROFILES, TRUSTED_SECTIONS } from "../context/profiles.js";
import { cutAt, tokens } from "./text.js";

export type Emit = (event: string, data: unknown) => void;

/** Wall clock for the tool phase of a turn; after it the next model call must answer. */
export const TURN_BUDGET_MS = 40_000;

const SECTION_LABELS: Record<string, string> = {
  profile: "Student profile", personal: "Student profile", academics: "Grades and scores", testScores: "Grades and scores",
  courses: "Courses", activities: "Activities and awards", awards: "Activities and awards", essays: "Essays",
  colleges: "College list", meetingNotes: "Meeting notes", deadlines: "Calendar", upcomingMeetings: "Calendar",
  documents: "Documents", tasks: "Tasks", polygon: "Strength profile", intake: "Intake answers",
};
const TOOL_SOURCES: Record<string, string> = {
  search_documents: "Documents", read_document: "Documents", search_email: "Email", search_connected_files: "Connected files",
  search_colleges: "College catalog", list_upcoming: "Calendar", rank_caseload: "Tasks", get_student_record: "Student profile",
};

export type TurnResult = {
  path: "direct" | "essay" | "agent" | "specialists";
  text: string;
  citations: Citation[];
  trace: { label: string }[];
  sources: string[];
  /** Proposals and changes this turn: email drafts (propose_action) and operations (perform_action). */
  actions: (ProposedAction | OperationEvent)[];
  understanding: Understanding;
  state: DialogueState;
  /** For the adjudicator, after `done`. */
  verify: { wanted: boolean; checks: SentenceCheck[]; material: string[]; ledger: SourceLedger };
  runId: string | null;
  /**
   * The runs of 8+ words the answer repeated from free text the turn could see (lib/axis/quotes.ts), for the
   * route to store with it (ai_messages.outside_quotes). Always empty before 20261108000004.
   */
  quotes: QuoteRun[];
  /** The answer was checked for quotes (the rule is on): the route stores its runs, [] when clean. */
  quotesChecked: boolean;
  /**
   * The turn already saved the dialogue state, with the activity draft's header, before returning (the conversation
   * has or had a draft): the route must not write `state` again after `done`, or it could undo a merged header.
   */
  stateSaved: boolean;
  /** The conversation's updated_at as the turn read it: the route's own state write is guarded by it. */
  stateVersion: string | null;
};

type Free = { source: string; text: string }[];
/** Passages from outside Meridies' own records: free text whatever their length. */
const OUTSIDE_PASSAGES = new Set(["upload", "drive", "onedrive", "outlook", "gmail"]);

/**
 * "Today" as the cached context block says it: the counselor's date, weekday and timezone. The date only, never the
 * time, so the 1-hour cache holds all day and turns over at the counselor's midnight, not UTC's (the time goes in the
 * user turn: `nowLine`). A student whose own timezone is different is a fact about them, said beside it.
 */
export function todayLine(now: Date, zone: string, studentZone: string | null = null): string {
  const line = `Today is ${dayIn(zone, now)} (${weekdayIn(zone, now)}) in the counselor's timezone, ${zone}.`;
  const theirs = validZone(studentZone);
  return theirs && theirs !== zone ? `${line} The student's timezone is ${theirs} (today is ${dayIn(theirs, now)} there).` : line;
}

/** The exact time, for the user turn (never cached). */
export function nowLine(now: Date, zone: string): string {
  return `(It is ${timeIn(zone, now)} on ${weekdayIn(zone, now)}, ${dayIn(zone, now)}, ${zone}.)`;
}

/** The cached system prompt: the stable rules (shared by every counselor), then today and this student or roster. */
export function systemBlocks(
  record: string | null,
  roster: string | null,
  summary: string | null,
  now = new Date(),
  signer: string | null = null,
  zone: string = DEFAULT_ZONE,
  studentZone: string | null = null
): Anthropic.Beta.BetaTextBlockParam[] {
  const today = todayLine(now, zone, record ? studentZone : null);
  const body = record
    ? `${today}\n\n--- STUDENT ON FILE ---\n${record}\n--- END STUDENT ---`
    : roster
      ? `${today} No student is selected; questions are about the roster.\n\n--- ROSTER, NEXT THREE WEEKS ---\n${wrapUntrusted("roster", roster)}\n--- END ROSTER ---`
      : `${today} No student is selected.`;
  const context = signer ? `${body}\n\n${signer}` : body;
  const blocks: Anthropic.Beta.BetaTextBlockParam[] = [
    { type: "text", text: AXIS_SYSTEM, cache_control: { type: "ephemeral", ttl: "1h" } },
    { type: "text", text: context, cache_control: { type: "ephemeral", ttl: "1h" } },
  ];
  if (summary) blocks.push({ type: "text", text: `Earlier in this conversation (memory):\n${wrapUntrusted("memory", summary)}` });
  return blocks;
}

/** Everything the request carries but the messages: one shape for the answer, the specialists and the pre-warm. */
export function requestBase(system: Anthropic.Beta.BetaTextBlockParam[], tools: Anthropic.Beta.BetaTool[], effort: Effort): LoopOptions["base"] {
  const perMessage = featureOn("perMessageEffort");
  return {
    model: AXIS_MODEL,
    system,
    tools,
    thinking: THINKING,
    output_config: { effort: perMessage ? PINNED_EFFORT : effort },
    ...(perMessage ? { betas: [PER_MESSAGE_EFFORT_BETA] } : {}),
    // The growing tail of a turn (tool calls and results) caches automatically, after the two 1-hour marks.
    cache_control: { type: "ephemeral" },
  };
}

/**
 * A change request reads only what the counselor wrote: the student's name and class, their
 * meetings, meeting notes, strength profile and the counselor's own tasks (TRUSTED_SECTIONS, built
 * trustedOnly). Text someone else wrote (a file, the student's activities, essays, intake answers,
 * a task or deadline the student added) in the prompt would turn every change into a card
 * (lib/axis/ops/run.ts), and a change finds what else it needs with a lookup, which marks the turn
 * if it reads such text. Questions keep the full record.
 */
const RECORD_FOR_CHANGES = CONTEXT_PROFILES.chat.sections.filter((s) => TRUSTED_SECTIONS.includes(s));

/** The same test the understanding applies (an action score that outranks the rest), before the roster is loaded. */
export function looksLikeChange(content: string): boolean {
  const norm = tokens(content).join(" ");
  const scores = scoreIntents(norm);
  dampQuestions(scores, content, norm);
  return scores.action >= 5 && scores.essay < 6;
}

/**
 * The student's record or the roster view, with what it's built from and whether it carries someone else's words
 * (`outside`, today's rule) or free text (`freeText`, the rule once 20261108000004 is in). `shortOnly`: a
 * question turn's record leaves free text out with a line saying what exists (lib/context/freeText.ts).
 */
async function loadContext(request: FastifyRequest, studentId: string | null, forChange = false, shortOnly = false) {
  if (studentId) {
    const c = forChange
      ? await cachedStudentContext(request, studentId, RECORD_FOR_CHANGES, true)
      : await cachedStudentContext(request, studentId, undefined, false, shortOnly);
    const freeText = (c.freeText?.length ?? 0) > 0;
    return {
      record: c.text, roster: null, name: c.studentName, usage: { used: c.used, omitted: c.omitted } as ContextUsage,
      labels: c.used.map((u) => SECTION_LABELS[u.section] ?? u.section), outside: readsOutside(c),
      freeText, free: (freeText ? freeBlocks(c.text) : []) as Free,
    };
  }
  const r = await buildRosterContext(request, { trustedOnly: forChange });
  const freeText = r?.freeText === true;
  return {
    record: null, roster: r?.text ?? null, name: null, usage: null, labels: r?.sources ?? [], outside: r?.outside === true,
    freeText, free: (freeText && r ? [{ source: "roster", text: r.text }] : []) as Free,
  };
}

/**
 * Drops the oldest turns until the prompt fits Haiku 5.5's lower rate card. `fixedChars` is everything that always
 * goes (the system prompt, the newest message, the files message); `fileTokens` the files still sent as files.
 */
function fitHistory(turns: Anthropic.Beta.BetaMessageParam[], fixedChars: number, filesTokens = 0): Anthropic.Beta.BetaMessageParam[] {
  const size = (m: Anthropic.Beta.BetaMessageParam) => (typeof m.content === "string" ? m.content.length : JSON.stringify(m.content).length);
  let total = fixedChars + turns.reduce((n, m) => n + size(m), 0);
  const out = turns.slice();
  while (out.length && estimateTokens(total) + filesTokens > PROMPT_TOKEN_BUDGET) {
    total -= size(out.shift()!);
    while (out[0]?.role === "assistant") total -= size(out.shift()!);
  }
  return out;
}

const ESSAY_SCHEMA = {
  type: "object",
  properties: { bullets: { type: "array", items: { type: "string" }, description: "Two to eight bullets of advice, each at most two sentences." } },
  required: ["bullets"],
  additionalProperties: false,
} as const;

async function essayAdvice(
  request: FastifyRequest,
  studentId: string | null,
  question: string,
  record: string | null,
  o: { signal: AbortSignal; hold?: Hold; asksForText: boolean }
): Promise<string> {
  // Only a request to write or rewrite essay text opens with the refusal; an advice question gets advice (P2-2).
  const ask = o.asksForText
    ? "The counselor asked for essay writing. Open with one bullet saying you don't write essay text, then advise."
    : "The counselor asked for advice about an essay. Answer with the advice directly; don't say that you don't write essay text.";
  let down = false;
  const out = await structured({
    signal: o.signal,
    hold: o.hold,
    onError: (err) => (down = isModelDown(err)),
    request,
    module: "essay-advice",
    studentId,
    system: `${NO_PROSE_SYSTEM}\n\n${ask}\n\n${UNTRUSTED_DATA_RULE}`,
    prompt: `${record ? `Student on file:\n${record.slice(0, 30_000)}\n\n` : ""}Counselor's request:\n${wrapUntrusted("request", question)}`,
    schema: ESSAY_SCHEMA as unknown as Record<string, unknown>,
    parse: z.object({ bullets: z.array(z.string()) }),
    effort: "low",
  });
  // No answer came back (an outage, a dead key): say so, with Retry, never a stock bullet that looks like advice.
  // A request to write the essay still gets its refusal, which is true either way.
  if (down && !o.asksForText) throw unavailable("AxIS is unavailable right now. Try again in a few minutes.");
  // The guardrail in code, after the model: anything that reads like prose is dropped.
  const bullets = enforceNoProse(out?.bullets ?? []).slice(0, 8);
  return bullets.length
    ? bullets.map((b) => `- ${b}`).join("\n")
    : `- ${o.asksForText ? "I don't write essay text. " : ""}Tell me which part of the draft worries you and I'll point at what to change.`;
}

/** One AxIS turn. A reservation the route made that the turn never used is released at the end (the call stays counted). */
export async function runAxisTurn(opts: Parameters<typeof axisTurn>[0]): Promise<TurnResult> {
  try {
    return await axisTurn(opts);
  } finally {
    if (opts.prepaid) await settle(opts.prepaid, "unused", opts.request.log);
  }
}

async function axisTurn(opts: {
  request: FastifyRequest;
  conversationId: string;
  studentId: string | null;
  content: string;
  emit: Emit;
  signal: AbortSignal;
  api?: MessagesApi;
  /**
   * The turn's first call, already reserved (lib/aiBudget.ts). The route reserves it before the stream opens, so a
   * cap or a paused day is a plain 429 the app can show rather than an error mid-stream.
   */
  prepaid?: Hold;
  /** This message brought files: it goes to the model, never to a direct answer from the record. */
  newFiles?: boolean;
  /** The counselor's message this turn answers: its files go as files, earlier files as their stored text. */
  messageId?: string;
  /** The server client the activity draft is saved through (tests pass a fake); defaults to saveDraft's own. */
  draftDb?: SupabaseClient | null;
}): Promise<TurnResult> {
  const { request, studentId, content, emit, signal } = opts;
  const startedAt = Date.now();
  emit("status", { phase: "thinking" });

  // ---- 1. Everything at once ----
  const retrievalOn = retrievalReady();
  const speculative =
    retrievalOn && content.length >= 8
      ? getRetrieval().search(request, { query: content, studentId, k: 8, signal }).catch((): RetrievedChunk[] => [])
      : Promise.resolve<RetrievedChunk[]>([]);
  const chatFacts = studentId ? studentFacts(request, studentId).catch(() => null) : undefined;
  // The free-text rule, the question turn's short record and the quote flag turn on together with
  // 20261108000004 (spec §3.3). Without it, today's wider rule decides everything below.
  const flags = await flagsReady(request.db).catch(() => false);
  const forChange = looksLikeChange(content);
  const [roster, colleges, ctx, history, connected, files] = await Promise.all([
    loadRoster(request),
    loadCollegeIndex(request).catch((err): CollegeIndex | null => {
      request.log.warn({ err: errInfo(err) }, "axis college index unavailable");
      return null;
    }),
    loadContext(request, studentId, forChange, flags && !forChange),
    loadHistory(request, opts.conversationId),
    getConnectors().connected(request).catch(() => []),
    // The chat's files, every turn: a reopened chat still knows what was in them. Earlier files come as their stored text.
    fileBlocks(request, opts.conversationId, { currentMessageId: opts.messageId }).catch((err): FileBlocks => {
      request.log.warn({ err: errInfo(err) }, "axis attachments skipped");
      return noFiles();
    }),
  ]);
  const fileNames = [...files.earlierNames, ...files.names];
  const hasFiles = fileNames.length > 0;
  // Files are read once and stored as text (attachments.ts): an earlier PDF or image comes as that text, which
  // live grounding and the after-answer check read like any other evidence. Only a PDF or image sent as a file
  // this turn (the turn it arrives in, before it is read; or one whose reading failed) has no text to check
  // against, so only then are its figures left unchecked.
  const opaqueFiles = files.opaque;
  // What the after-answer check reads of the files: each at most what the model saw of an earlier file.
  const fileMaterial = files.texts.map((t) => cutAt(t, EARLIER_FILE_MAX_CHARS));
  // What the counselor confirmed, dismissed or undid since the last answer. Best effort.
  const recentActions = recentActionsText(request, opts.conversationId).catch(() => "");

  // ---- 2. Understanding ----
  // AxIS's clock: the wall clock, or the evals' controllable one (lib/axis/clock.ts).
  const now = axisNow();
  // The counselor's timezone (lib/axis/tz.ts): every date this turn computes is theirs.
  const zone = counselorZone(request);
  const u = understand(content, { chatStudentId: studentId, roster, colleges, state: history.state, now, zone });
  const chatStudent = studentId ? { id: studentId, name: roster.get(studentId)?.name ?? ctx.name ?? "" } : null;
  // A direct or essay answer runs no tools: whatever the last turn read stays in force, and an answer that
  // quotes text someone else wrote (below) taints the next turn the way reading it would have.
  const state: DialogueState = {
    ...nextState(u, history.state, chatStudent, now),
    ...(history.state?.outside ? { outside: true } : {}),
    ...(flags && history.state?.short ? { short: true } : {}),
  };
  const actions: (ProposedAction | OperationEvent)[] = [];
  const onOperation = (e: OperationEvent) => {
    actions.push(e);
    emit("action", e);
  };

  // ---- 2b. The activity draft (lib/axis/drafts): what this message is to it ----
  const nameOf = (id: string) => roster.get(id)?.name ?? (id === studentId ? ctx.name : null) ?? "the student";
  const ds = await startDraftTurn({ request, conversationId: opts.conversationId, content, u, now, messageId: opts.messageId, onOperation, studentName: nameOf });
  const dt = ds.turn;
  const draft = dt.draft;
  const drafting = dt.verdict === "draft";
  const lead = ds.lead ? `${ds.lead}\n\n` : "";
  // Draft work outside the model loop (the code replies, filing on the direct and essay paths).
  const codeCtx: OpContext = { request, conversationId: opts.conversationId, studentId, roster, turn: newTurnBudget(history.state?.outside === true), signal, onOperation };
  /** Saves the draft with the dialogue state (before `done`) and builds the lines that follow the answer. */
  const finishDraft = async (s: DialogueState, withLines: boolean) => {
    closeIfDone(draft);
    const involved = draft.hadHeader || draft.header !== null;
    const { draft: _stale, ...plain } = s;
    // A draft this turn couldn't read (a failed load) is carried as it was, never dropped by the route's write.
    const keep = draft.header ?? (!involved ? history.state?.draft : undefined);
    const final: DialogueState = { ...plain, ...(keep ? { draft: keep } : {}) };
    // Through the server's own client (saveDraft's default), or the one a test hands in.
    const ok = involved ? await (opts.draftDb === undefined ? saveDraft(request, opts.conversationId, final, draft) : saveDraft(request, opts.conversationId, final, draft, opts.draftDb)) : true;
    const ranOp = draft.notes.length > 0 || draft.touched.rows.size > 0;
    const lines = withLines && (drafting || ranOp || !ok) ? statusLines(draft, { name: draft.header?.student_name ?? ds.name, saveFailed: !ok }) : !ok ? [LINES.saveFailed] : [];
    if (dt.verdict === "unrelated" && draft.header && isOpen(draft)) lines.push(LINES.reminder(draft.header.student_name));
    return { state: final, tail: lines.join("\n"), involved };
  };
  const draftLog = () =>
    ds.log === "closed:cancelled" || ds.log === "closed:timeout" || ds.log === "expired"
      ? ds.log
      : draft.notes.some((n) => n.kind === "opened")
        ? "opened"
        : draft.hadHeader && !draft.header
          ? "closed:saved"
          : ds.log;
  // Each evidence-planner step's time (ms) and outcome, keyed by a fixed step name; set once the planner has run.
  let plannerSteps: StepTiming[] = [];
  /** One log line per turn: the category and path, the draft's state and outcome codes, planner step times. Never text, values or names. */
  const logTurn = (path: TurnResult["path"], calls: number, maxCalls: number, frame?: string) =>
    request.log.info(
      { axis: { path, intent: u.intent, ...(frame ? { frame } : {}), draft: draftLog(), outcomes: outcomeCodes(draft), calls, maxCalls, conversationId: opts.conversationId, ms: Date.now() - startedAt, ...(plannerSteps.length ? { planner: plannerSteps } : {}) } },
      "axis turn"
    );
  const ledger = new SourceLedger();
  const trace: { label: string }[] = [];
  const sources = new Set<string>(ctx.labels);
  const step = (label: string) => {
    trace.push({ label });
    emit("reasoning", { step: label });
  };
  if (ctx.usage) emit("context", ctx.usage);

  // ---- 2c. Replies written in code: cancel, continue ----
  if (ds.reply !== null || dt.verdict === "continue") {
    // "Continue" shows where the draft stands: it files only a complete draft, never one with blanks.
    if (dt.verdict === "continue") await fileIfReady(codeCtx, { ...dt, askedBefore: false }, false).catch((err) => request.log.warn({ err: errInfo(err) }, "axis draft not filed"));
    const reply = ds.reply ?? continueReply(draft, { name: draft.header?.student_name ?? ds.name });
    emit("route", { intent: u.intent, path: "direct", frame: "activity-draft" });
    emit("status", { phase: "answering" });
    // Continue's reply already holds the status; a cancel still says what was saved since the last answer.
    const fin = await finishDraft(state, ds.reply !== null);
    const text = fin.tail ? `${reply}\n\n${fin.tail}` : reply;
    emit("delta", { text });
    logTurn("direct", 0, 0, "activity-draft");
    return {
      path: "direct", text, citations: [], trace, sources: [], actions, understanding: u, state: fin.state,
      verify: { wanted: false, checks: [], material: [], ledger }, runId: null, quotes: [], quotesChecked: flags, stateSaved: fin.involved, stateVersion: history.version,
    };
  }

  // ---- 3. Direct answers ----
  // A message that continues an activity draft goes to the Clerk, never to a direct answer from the record.
  if (u.intent !== "essay" && !opts.newFiles && !drafting) {
    const direct = await compileDirect(u, { request, chatStudentId: studentId, roster, ledger, chatFacts }).catch((err) => {
      request.log.warn({ err: errInfo(err) }, "axis direct answer skipped");
      return null;
    });
    if (direct) {
      emit("route", { intent: u.intent, path: "direct", frame: direct.frame });
      emit("sources", { sources: direct.sources });
      for (const t of direct.trace) step(t);
      emit("status", { phase: "answering" });
      emit("delta", { text: `${lead}${direct.text}` });
      const { citations } = resolveCitations(direct.text, ledger);
      if (citations.length) emit("citations", { citations });
      const fin = await finishDraft(
        {
          ...((flags ? direct.freeText : direct.outside) ? { ...state, outside: true } : state),
          // A direct answer that shows her short fields: the next turn's student-visible changes wait.
          ...(flags && direct.outside ? { short: true } : {}),
          // A question back ("Which Alex: …?"): kept one turn, so the reply finishes the original lookup.
          ...(direct.pending ? { pending: direct.pending } : {}),
        },
        true
      );
      if (fin.tail) emit("delta", { text: `\n\n${fin.tail}` });
      const text = `${lead}${direct.text}${fin.tail ? `\n\n${fin.tail}` : ""}`;
      logTurn("direct", 0, 0, direct.frame);
      return {
        path: "direct", text, citations, trace, sources: direct.sources, actions, understanding: u,
        state: fin.state,
        verify: { wanted: false, checks: [], material: [], ledger }, runId: null,
        quotes: flags ? quotedRuns(text, [...(direct.freeBlocks ?? []), ...history.quoted]) : [],
        quotesChecked: flags,
        stateSaved: fin.involved, stateVersion: history.version,
      };
    }
  }

  // ---- 4. Essays: guarded bullets ----
  if (u.intent === "essay") {
    emit("route", { intent: "essay", path: "essay" });
    emit("status", { phase: "answering" });
    // Advice needs the whole record (an uploaded draft, the activity descriptions) and runs no tools to fetch what
    // a short-only record leaves out: under the rule it reads the full record and the turn is judged by it.
    const essayCtx = flags && !forChange && studentId ? await loadContext(request, studentId, false, false) : ctx;
    const bullets = await essayAdvice(request, studentId, content, essayCtx.record, { signal, hold: opts.prepaid, asksForText: asksForEssayText(u.text, u.norm) });
    emit("delta", { text: `${lead}${bullets}` });
    const fin = await finishDraft(
      {
        ...((flags ? essayCtx.freeText : ctx.outside) ? { ...state, outside: true } : state),
        ...(flags && essayCtx.outside ? { short: true } : {}),
      },
      true
    );
    if (fin.tail) emit("delta", { text: `\n\n${fin.tail}` });
    const text = `${lead}${bullets}${fin.tail ? `\n\n${fin.tail}` : ""}`;
    // One structured call (essay-advice), whatever it returned.
    logTurn("essay", 1, 1);
    return {
      // The bullets were written over the student's record (their essays, activities): saved to the
      // chat, they are outside content for the next turn.
      path: "essay", text, citations: [], trace, sources: [...sources], actions, understanding: u,
      state: fin.state,
      verify: { wanted: false, checks: [], material: [], ledger }, runId: null,
      quotes: flags ? quotedRuns(text, [...essayCtx.free, ...history.quoted]) : [],
      quotesChecked: flags,
      stateSaved: fin.involved, stateVersion: history.version,
    };
  }

  // ---- 5. Evidence, in parallel ----
  // A message that continues an activity draft runs as the Clerk, whatever it scored.
  const mode = (drafting ? "action" : u.intent) as Mode;
  const profile = PROFILES[mode];
  const effort = effortFor(profile, u);
  if (sources.size) emit("sources", { sources: [...sources] });
  // While drafting, a college matched by a fragment ("City Library" in a town's name) isn't fetched unless the
  // message asks a college question (spec 4.8).
  const planU = drafting && !u.attributes.some((a) => COLLEGE_ATTRIBUTES.has(a)) ? { ...u, colleges: [], ambiguousColleges: [] } : u;
  const evidence = await gatherEvidence({
    request, u: planU, chatStudentId: studentId, roster, ledger, connected, retrievalReady: retrievalOn, speculative, signal, onStep: step,
    freeRule: flags,
  });
  plannerSteps = evidence.timings;
  for (const s of evidence.sources) sources.add(s);

  // Everything the answer may rest on, indexed for live grounding: the record, the evidence, the
  // counselor's own words this turn and earlier (figures they supplied aren't the model's to defend).
  // A figure in a sentence that names a school or a student is checked next to that name; a line that names
  // nobody is about the chat's student, and figures the counselor typed always count.
  const index = new EvidenceIndex();
  index.setNames(ctx.name, roster.names());
  index.add(ctx.record);
  index.add(ctx.roster);
  for (const r of evidence.raw) index.add(r);
  index.add(content, { counselor: true });
  // Today's date and the time AxIS was told, so an answer that repeats them isn't flagged as unsupported. Like the
  // counselor's words, it names no one, so it isn't the model's to defend whichever student a sentence is about.
  index.add(`${todayLine(now, zone)} ${nowLine(now, zone)}`, { counselor: true });
  for (const t of files.texts) index.add(t);
  for (const t of history.turns) if (t.role === "user" && typeof t.content === "string") index.add(t.content, { counselor: true });

  const tools = toolList(connected, retrievalOn);
  const studentZone = chatFacts ? ((await chatFacts)?.timezone ?? null) : null;
  const system = systemBlocks(ctx.record, ctx.roster, history.summary, now, signerLine(request.profile), zone, studentZone);
  const base = requestBase(system, tools, effort);
  const api = opts.api ?? messagesApi();
  // Outside content the planner already put in front of the model counts too: changes then wait for a click.
  // So does whatever in the system prompt someone other than the counselor wrote: the student record's
  // uploaded files and student-written sections, the roster's high schools, deadlines and student tasks.
  const outsidePassages = ledger.all().some((p) => OUTSIDE_PASSAGES.has(p.kind));
  // Under the free-text rule: what this turn read that is free text (the chat's files, a file's or an email's
  // passages, a long student-written value in the record or the evidence). Before it: any outside content.
  const outside = flags
    ? hasFiles || outsidePassages || ctx.freeText || evidence.freeText
    : hasFiles || outsidePassages || ctx.outside || evidence.outside;
  // The previous turn read free text, an answer that quoted some is among the replayed messages, or the memory
  // summary in the system prompt was folded from turns that read outside content (it may paraphrase it).
  const inherited = history.state?.outside === true || (flags && history.flagged) || history.summaryOutside === true;
  // Everything free the turn could see, for the quote check after the answer.
  const seen: Free = [...ctx.free, ...evidence.freeBlocks, ...history.quoted, ...files.texts.map((text) => ({ source: "attachment", text }))];
  const toolCtx: ToolContext = {
    request, conversationId: opts.conversationId, studentId, roster, ledger, connected, retrievalReady: retrievalOn, signal,
    memo: new Map(),
    onAction: (a) => {
      actions.push(a);
      emit("action", a);
    },
    // Under the rule, short student-written fields read this turn (the record, the evidence) or the turn before
    // still make an instant change a student or family sees wait (ops/run.ts COUNSELOR_ONLY).
    turn: newTurnBudget(outside, inherited, flags, flags && (ctx.outside || evidence.outside), flags && history.state?.short === true),
    onOperation,
    // Activity ops go through the draft (lib/axis/drafts/write.ts), never straight to a card.
    draft: dt,
  };
  // Values in the draft from a file or a student's document are someone else's words, even when short.
  if (drafting && draft.rows.some(anyOutside)) markShort(toolCtx.turn);
  // What the tools answered this turn: the after-answer check reads it too, or it calls a looked-up fact unsupported.
  const toolTexts: string[] = [];
  const exec: LoopOptions["exec"] = async (c, sig) => {
    const out = await runTool(toolCtx, c.name, c.input, sig);
    index.add(out.content);
    if (!out.isError && out.fresh) toolTexts.push(out.content);
    if (out.freeBlocks?.length) seen.push(...out.freeBlocks);
    return out;
  };
  // Specialists research; a change is only ever made by the agent answering the counselor.
  const researchOnly: LoopOptions["exec"] = (c, sig) =>
    isReadOnly(c.name) ? exec(c, sig) : Promise.resolve({ content: "Specialists only research. Leave changes to the final answer.", isError: true, fresh: false });
  // Every model call through the budget gate; the first takes the route's reservation.
  const budget = axisGate(request, opts.prepaid);
  const total: Usage = emptyUsage();
  const add = (x: Usage) => addUsage(total, x);

  // A part needs no specialist when the planner already found passages of its kind, or when its search
  // tool isn't offered this turn (no RAG port, no connected mail account): see coveredParts.
  const covered = coveredParts({ kinds: new Set(ledger.all().map((p) => p.kind)), retrievalReady: retrievalOn, mailConnected: connected.length > 0 });
  const tasks = drafting ? null : specialistTasks(u, covered);
  if (hasFiles) step(`Reading ${fileNames.length === 1 ? fileNames[0] : `${fileNames.length} attached files`}`);
  const run: Run = await openRun(request, "axis", studentId, {
    files: fileNames.length,
    intent: u.intent, confidence: Math.round(u.confidence * 100) / 100, path: tasks ? "specialists" : "agent", effort,
    evidenceSteps: evidence.trace.length, skipped: evidence.skipped.length,
  });

  try {
    // ---- 6a. Specialists for compound questions ----
    let findings = "";
    let newPassages = "";
    if (tasks) {
      emit("route", { intent: u.intent, path: "specialists", parts: tasks.map((t) => t.intent), effort });
      const before = ledger.size;
      const res = await runSpecialists({
        tasks, question: content, api, base: requestBase(system, tools, "low"), evidence: evidence.text, effort: "low", signal, exec: researchOnly, readOnly: isReadOnly, gate: budget, onStep: step,
      });
      add(res.usage);
      findings = renderFindings(res.findings);
      newPassages = ledger.all().slice(before).map(renderSource).join("\n\n");
    } else {
      emit("route", { intent: u.intent, path: "agent", mode, effort });
    }

    // ---- 6b. The streamed answer ----
    const turnMode: Mode = tasks ? "synthesis" : mode;
    const turnProfile = PROFILES[turnMode];
    const turnEffort = tasks ? effortFor(turnProfile, u) : effort;
    const recent = await recentActions;
    const userParts = [
      recent,
      evidence.text ? `Evidence gathered for this question:\n${evidence.text}` : "",
      newPassages ? `Passages the specialists found (cite as [S#]):\n${newPassages}` : "",
      findings ? `Specialist findings:\n${findings}` : "",
      evidence.skipped.length ? `Not gathered in time (use a tool if you need it): ${evidence.skipped.join("; ")}.` : "",
      featureOn("systemMessages") ? "" : `(${modeLine(turnMode)})`,
      drafting ? draftBlock(draft) : "",
      nowLine(now, zone),
      content,
    ].filter(Boolean);
    // Earlier files' text: one message ahead of the history, the same every turn so the prompt cache keeps it.
    const filesMessage = earlierFilesMessage(files) as Anthropic.Beta.BetaMessageParam | null;
    const fixedChars =
      system.reduce((n, b) => n + b.text.length, 0) + userParts.join("\n\n").length + (filesMessage ? JSON.stringify(filesMessage.content).length : 0);
    const messages: Anthropic.Beta.BetaMessageParam[] = [
      ...(filesMessage ? [filesMessage] : []),
      ...fitHistory(history.turns.slice(0, history.turns.at(-1)?.role === "user" ? -1 : undefined), fixedChars, fileTokens(files.blocks)),
      ...(featureOn("perMessageEffort") ? [effortMessage(turnEffort)] : []),
      { role: "user", content: withFiles(userParts.join("\n\n"), files) as Anthropic.Beta.BetaMessageParam["content"] },
      ...(featureOn("systemMessages") ? [modeMessage(modeLine(turnMode))] : []),
    ];

    const grounder = new LiveGrounder(index, ledger, (c) => emit("grounding", c));
    // The essay guardrail in code for the free-text path: past the first-person cap nothing more
    // of the answer reaches the counselor (lib/proseGuard.ts), whatever the router decided.
    const gate = new ProseGate();
    const show = (d: string) => {
      if (!d) return;
      emit("delta", { text: d });
      if (!opaqueFiles) grounder.push(d);
    };
    emit("status", { phase: "answering" });
    // The expiry line opens the reply, before the model's words.
    if (lead) emit("delta", { text: lead });
    const res = await runLoop({
      api, base: requestBase(system, tools, turnEffort), messages, effort: turnEffort, maxCalls: turnProfile.maxCalls,
      deadline: startedAt + TURN_BUDGET_MS, signal, exec, readOnly: isReadOnly, gate: budget,
      onText: (d) => show(gate.push(d)),
      onToolStart: (c) => {
        const label = toolLabel(c.name, c.input);
        step(label);
        emit("tool", { id: c.id, name: c.name, label, status: "running" });
        const src = TOOL_SOURCES[c.name];
        if (src) sources.add(src);
      },
      onToolEnd: (c, out) => emit("tool", { id: c.id, name: c.name, status: out.isError ? "failed" : "done" }),
    });
    add(res.usage);
    show(gate.finish());
    if (gate.blocked) request.log.warn({ axis: { essayGuard: "withheld" } }, "axis answer cut by the essay guard");
    const checks = grounder.finish();

    // A cut answer is saved as the counselor saw it, never the model's full text.
    const answer = gate.blocked ? gate.text : res.text;
    const { citations, invalid } = resolveCitations(answer, ledger);
    // The draft: file what is ready, once, after the answer; remember what AxIS still asked for.
    // A draft turn, or a turn whose model opened a draft; never an unrelated turn (spec 4.1: it can't change the draft).
    if (drafting || (dt.verdict === "none" && draft.touched.rows.size > 0)) {
      await fileIfReady(toolCtx, dt, dt.fileNow).catch((err) => request.log.warn({ err: errInfo(err) }, "axis draft not filed"));
      const missing = [...new Set(draft.rows.filter((r) => r.op === "add" && r.status === "collecting").flatMap(missingOf))];
      if (draft.header && missing.length && opts.messageId) patchHeader(draft, { asked: { at: now.toISOString(), fields: missing, after_msg: opts.messageId } });
    }
    const fin = await finishDraft(
      { ...state, outside: toolCtx.turn.sawOutside, ...(flags ? { short: toolCtx.turn.sawShort } : {}) },
      true
    );
    if (fin.tail) emit("delta", { text: `\n\n${fin.tail}` });
    const text = `${lead}${dropInvalidCitations(answer, invalid)}${fin.tail ? `\n\n${fin.tail}` : ""}`;
    // The runs of 8+ words the saved answer repeated from free text the turn saw: the files, the passages from
    // outside (found by the planner, the specialists or a tool), the record, the evidence, earlier quoted runs.
    const passages = ledger.all().filter((p) => OUTSIDE_PASSAGES.has(p.kind)).map((p) => ({ source: `${p.kind}:${p.title}`, text: p.text }));
    const quotes = flags ? quotedRuns(text, [...seen, ...passages]) : [];
    if (citations.length) emit("citations", { citations });
    await closeRun(run, res.stop === "refusal" ? "blocked" : "succeeded", total, {
      stop: res.stop, refusal: res.refusalCategory, calls: res.calls, tools: res.tools, passages: ledger.size, cited: citations.length,
      invalidCitations: invalid.length, sentencesChecked: checks.length, unverified: checks.filter((c) => c.status === "unverified").length,
      ms: Date.now() - startedAt, writes: toolCtx.turn.writes, autoWrites: toolCtx.turn.autoWrites, tainted: toolCtx.turn.tainted,
      essayGuard: gate.blocked,
    });
    logTurn(tasks ? "specialists" : "agent", res.calls, turnProfile.maxCalls);
    return {
      path: tasks ? "specialists" : "agent", text, citations, trace, sources: [...sources].slice(0, 20), actions, understanding: u,
      state: fin.state,
      stateSaved: fin.involved, stateVersion: history.version,
      verify: { wanted: turnProfile.verify && res.stop !== "refusal" && !opaqueFiles && !gate.blocked, checks, material: [ctx.record ?? "", ctx.roster ?? "", ...evidence.raw, ...toolTexts, ...fileMaterial], ledger },
      runId: run.id,
      quotes,
      quotesChecked: flags,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown error";
    await closeRun(run, signal.aborted ? "blocked" : "failed", total, {}, signal.aborted ? "client closed" : message);
    if (err instanceof HttpError) throw err;
    request.log.error({ err, module: "axis" }, "axis turn failed");
    throw unavailable("AxIS is unavailable right now. Try again in a few minutes.");
  }
}

/** The pre-warm's inputs: the tools and the two cached system blocks a turn about this student would send. */
export async function warmInputs(request: FastifyRequest, studentId: string | null) {
  // The record a question turn would send: short-only under the free-text rule, so the warm cache matches it.
  const flags = await flagsReady(request.db).catch(() => false);
  const [ctx, connected, facts] = await Promise.all([
    loadContext(request, studentId, false, flags),
    getConnectors().connected(request).catch(() => []),
    studentId ? studentFacts(request, studentId).catch(() => null) : Promise.resolve(null),
  ]);
  return {
    system: systemBlocks(ctx.record, ctx.roster, null, axisNow(), signerLine(request.profile), counselorZone(request), facts?.timezone ?? null),
    tools: toolList(connected, retrievalReady()),
  };
}
