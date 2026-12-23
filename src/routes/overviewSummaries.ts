/**
 * Overview card summaries (demo v6-v8 student cards, v7 alumni cards).
 *
 * One request for the whole roster: each card's polygon (stored axes plus the
 * counts the derived axes are computed from), GPA and test scores, class rank
 * as recorded, how many schools are on the list, and the next scheduled
 * meeting. The whole roster's rows come back in one database call
 * (`lib/studentSummaries.ts`), whatever its size. Roster-wide, so it carries
 * the DB-backed limiter (AGENTS.md read rule).
 *
 * Each card also carries its college results (accepted / waitlisted / denied,
 * the school the student is enrolling at), the number of colleges they say they
 * are applying to, the scholarship money won and the awards still open, and the
 * class year the Overview groups by. The columns behind the last three arrived
 * with migration 20261028000001, so those reads degrade to empty before it is
 * applied instead of failing the whole page.
 */

import type { FastifyInstance } from "fastify";
import { requireRole } from "../lib/guards.js";
import { limit } from "../lib/limits.js";
import { loadSummarySources, toStudentSummary } from "../lib/studentSummaries.js";

export default async function overviewSummaryRoutes(app: FastifyInstance) {
  app.get(
    "/student-summaries",
    { preHandler: [app.authenticate, requireRole("counselor"), limit("overview:summaries", 60, 60)] },
    async (request) => {
      const sources = await loadSummarySources(request);
      const todayIso = new Date().toISOString().slice(0, 10);
      return sources.map((s) => toStudentSummary(s, todayIso));
    }
  );
}
