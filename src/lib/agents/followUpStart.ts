/** Starts the Follow-up agent's night from the cron route, and records its heartbeat. Writes drafts only. */

import type { FastifyBaseLogger } from "fastify";
import { beat } from "../heartbeat.js";
import { serviceClient } from "../supabase.js";
import { runFollowUpNight, type NightTally } from "./followUpNight.js";
import { agentsOn } from "./store.js";

/** Null while agents are off. */
export function startFollowUpNight(log: FastifyBaseLogger): Promise<NightTally> | null {
  const svc = serviceClient();
  if (!agentsOn() || !svc) return null;
  return runFollowUpNight(svc, log).then(
    async (tally) => {
      if (tally.ran) await beat("agent-follow-up", tally.failed === 0, tally.failed ? `${tally.failed} run(s) failed` : undefined, log);
      return tally;
    },
    async (err: unknown) => {
      log.error({ err }, "follow-up agent failed");
      await beat("agent-follow-up", false, err instanceof Error ? err.message : "failed", log);
      return { ran: false, reason: "error", counselors: 0, drafts: 0, partial: 0, failed: 0 };
    }
  );
}
