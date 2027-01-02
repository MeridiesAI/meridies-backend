/**
 * The AI ceiling email to the Meridies team (lib/aiBudget.ts decides when). Its own file so the budget gate imports
 * nothing that sends; src/app.ts hands it over with `setCeilingSender`.
 */
import { env } from "../env.js";
import type { BudgetLog, CeilingAlert } from "./aiBudget.js";
import { escapeHtml, sendEmail } from "./email.js";
import { serviceClient } from "./supabase.js";

/** The profile id in `user:<id>` or `user:<id>:agent`. */
const ownerOf = (subject: string): string => subject.split(":")[1] ?? "";

export async function sendCeilingEmail(a: CeilingAlert, log: BudgetLog): Promise<void> {
  const svc = serviceClient();
  let top: { subject: string; amount: number; role: string }[] = [];
  let modules: [string, number][] = [];
  if (svc) {
    const { data: rows } = await svc.rpc("ai_budget_top", { p_period_start: a.day, p_limit: 5 });
    const list = ((rows ?? []) as { subject: string; amount: number }[]).map((r) => ({ subject: r.subject, amount: Number(r.amount) }));
    const ids = list.map((r) => r.subject).filter((s) => s.startsWith("user:")).map(ownerOf);
    const { data: profiles } = ids.length ? await svc.from("profiles").select("id, role").in("id", ids) : { data: [] };
    const roleOf = new Map(((profiles ?? []) as { id: string; role: string | null }[]).map((p) => [p.id, p.role ?? "unknown"]));
    top = list.map((r) => ({ ...r, role: r.subject.startsWith("user:") ? roleOf.get(ownerOf(r.subject)) ?? "unknown" : "system" }));
    // PostgREST answers at most 1,000 rows, so this counts today's latest 1,000 calls (and says so).
    const { data: runs } = await svc.from("ai_runs").select("module").gte("created_at", `${a.day}T00:00:00Z`).order("created_at", { ascending: false }).limit(1_000);
    const counts = new Map<string, number>();
    for (const r of (runs ?? []) as { module: string }[]) counts.set(r.module, (counts.get(r.module) ?? 0) + 1);
    modules = [...counts.entries()].sort((x, y) => y[1] - x[1]).slice(0, 5);
  }
  const headline =
    a.pct === 100
      ? `AI is paused for the rest of ${a.day} (UTC): estimated spend reached the $${a.ceilingUsd} daily ceiling.`
      : `Estimated AI spend reached ${a.pct}% of the $${a.ceilingUsd} daily ceiling on ${a.day} (UTC).`;
  const lines = [
    headline,
    `Spend so far today: $${a.spendUsd.toFixed(2)}.`,
    "",
    "Top subjects by estimated spend (profile ids, no names):",
    ...(top.length ? top.map((t) => `- ${t.subject} (${t.role}): $${t.amount.toFixed(2)}`) : ["- none recorded"]),
    "",
    "Top modules among today's latest 1,000 calls:",
    ...(modules.length ? modules.map(([m, n]) => `- ${m}: ${n}`) : ["- none recorded"]),
  ];
  const sent = await sendEmail({
    to: env.COMPANY_CONTACT_EMAIL,
    recipient_kind: "counselor",
    logger: log,
    subject: a.pct === 100 ? `AI paused: daily ceiling reached (${a.day})` : `AI spend at ${a.pct}% of the daily ceiling (${a.day})`,
    text: lines.join("\n"),
    html: lines.map((l) => (l ? `<p style="margin:0 0 6px;">${escapeHtml(l)}</p>` : "<br>")).join(""),
    template: `ai-ceiling-${a.pct}`,
    idempotencyKey: `ai-ceiling:${a.day}:${a.pct}`,
  });
  if (!sent.sent) log.error({ pct: a.pct, err: sent.error }, "AI ceiling email not sent");
}
