/**
 * The link between a workspace student and their consultant that lets Meridies Match talk to this workspace
 * (migration 20261229600001; routes/matchLinks.ts). Pure: no I/O, so the rules are tested without a database.
 *
 * A link starts when ONE side proposes it (their own act is their consent) and is `active` only when BOTH have
 * confirmed. Either side can end it at any time, pending or active, and an ended link never comes back (a new
 * proposal makes a new row). Nothing here moves data: data may flow only while `dataMayFlow` is true, which also
 * needs the Match side to have given its own consent (the student, or their parent while a minor) for the Match student
 * the link was made from, and the feature switch on.
 */

export type LinkStatus = "pending" | "active" | "ended";
export type LinkParty = "student" | "counselor";

export type LinkState = {
  status: LinkStatus;
  studentConfirmedAt: string | null;
  counselorConfirmedAt: string | null;
  endedAt: string | null;
  endedBy: LinkParty | null;
};

export type LinkRefusal = { ok: false; code: "link_ended" | "link_not_pending"; message: string };
export type LinkResult = { ok: true; link: LinkState; changed: boolean } | LinkRefusal;

/** A new proposal: the proposer has agreed by proposing, the other side has not. */
export function proposeLink(by: LinkParty, now: string): LinkState {
  return {
    status: "pending",
    studentConfirmedAt: by === "student" ? now : null,
    counselorConfirmedAt: by === "counselor" ? now : null,
    endedAt: null,
    endedBy: null,
  };
}

/** One side confirms. Idempotent for a side that already did; the second side's confirm makes it active. */
export function confirmLink(link: LinkState, by: LinkParty, now: string): LinkResult {
  if (link.status === "ended") return { ok: false, code: "link_ended", message: "This link has ended." };
  const key = by === "student" ? "studentConfirmedAt" : "counselorConfirmedAt";
  if (link[key]) return { ok: true, link, changed: false };
  const next: LinkState = { ...link, [key]: now };
  if (next.studentConfirmedAt && next.counselorConfirmedAt) next.status = "active";
  return { ok: true, link: next, changed: true };
}

/** Either side ends it, pending or active. Ending twice changes nothing. */
export function endLink(link: LinkState, by: LinkParty, now: string): LinkResult {
  if (link.status === "ended") return { ok: true, link, changed: false };
  return { ok: true, link: { ...link, status: "ended", endedAt: now, endedBy: by }, changed: true };
}

/** Whether the other side still has to say yes, from this party's point of view. */
export function awaiting(link: LinkState, me: LinkParty): "me" | "them" | null {
  if (link.status !== "pending") return null;
  const mine = me === "student" ? link.studentConfirmedAt : link.counselorConfirmedAt;
  return mine ? "them" : "me";
}

/**
 * Whether any data may move across this link. Never from a pending or ended link, never before the Match side has
 * consented (`match_consented_at` is written only by Match's signed call), never without the Match student the Connect
 * named, never with the switch off.
 */
export function dataMayFlow(
  link: LinkState,
  match: { studentRef: string | null; consentedAt: string | null },
  switchedOn: boolean
): boolean {
  return (
    switchedOn &&
    link.status === "active" &&
    !!link.studentConfirmedAt &&
    !!link.counselorConfirmedAt &&
    !!match.studentRef &&
    !!match.consentedAt
  );
}
