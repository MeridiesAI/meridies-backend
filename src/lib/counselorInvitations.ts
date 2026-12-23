/**
 * The two invitation lists on Overview: every invitation (`GET /invites`) and the "Building profile" cards
 * (`GET /invites/building`).
 *
 * Each has one database call that returns its rows (`counselor_invitations`, `building_invitations`,
 * 20261223100001) and the table reads it falls back to. Both roads end in the same shape and go through the same
 * response builder, so an answer doesn't depend on which one was taken.
 */

import type { FastifyRequest } from "fastify";
import { fromPostgrest } from "./errors.js";
import { documentCountsByInvitation } from "./invitationDocuments.js";
import { invitationDeliveries, toInviteDelivery, type InviteDelivery } from "./inviteDelivery.js";
import {
  INVITATION_COLUMNS,
  heldInvitationIds,
  importDataByInvitation,
  infoCountsByInvitation,
  toImportData,
  toInvitationDetail,
  type ReferredBy,
} from "./invites.js";
import { canConfirm, intakeItemsByInvitation, itemStatus, toIntakeItem, type IntakeTaskItem } from "./newStudentIntake.js";
import { oneCallRead } from "./oneCallRead.js";
import { heldFileName, heldStagingByInvitation, holdLabel } from "./stagedHoldNotice.js";
import { hasAnswers } from "./studentSetup.js";

type Row = Record<string, unknown>;

// ---- every invitation -------------------------------------------------------

const toReferredBy = (r: Row): ReferredBy => ({
  referralId: String(r.id),
  fromStudentId: String(r.from_student_id),
  fromStudentName: (r.from_student as { full_name?: string | null } | null)?.full_name ?? null,
});

async function referralsFor(request: FastifyRequest, invitationIds: string[]): Promise<Map<string, ReferredBy>> {
  const out = new Map<string, ReferredBy>();
  if (invitationIds.length === 0) return out;
  const { data, error } = await request.db
    .from("referrals")
    .select("id, invitation_id, from_student_id, from_student:profiles!referrals_from_student_id_fkey(full_name)")
    .eq("counselor_id", request.auth.userId)
    .in("invitation_id", invitationIds);
  if (error) throw fromPostgrest(error);
  for (const r of (data ?? []) as unknown as Row[]) out.set(String(r.invitation_id), toReferredBy(r));
  return out;
}

const toListed = (row: Row, referredBy: ReferredBy | null, delivery: InviteDelivery | null) => ({
  ...toInvitationDetail(row, referredBy),
  // The invite email's latest status (B5); null when none is on record.
  delivery,
});

/** The caller's newest 200 invitations. */
export async function listInvitations(request: FastifyRequest) {
  const rows = await oneCallRead<Row[]>(request, "counselor_invitations");
  if (rows) {
    return rows.map((r) =>
      toListed(r, r.referral ? toReferredBy(r.referral as Row) : null, r.delivery ? toInviteDelivery(r.delivery as Row) : null)
    );
  }
  return invitationsFromTables(request);
}

export async function invitationsFromTables(request: FastifyRequest) {
  const { data, error } = await request.db
    .from("invitations")
    .select(`${INVITATION_COLUMNS}, accepted_by_profile:profiles!invitations_accepted_by_fkey(full_name)`)
    .eq("counselor_id", request.auth.userId)
    .order("created_at", { ascending: false })
    .limit(200);
  if (error) throw fromPostgrest(error);
  const rows = (data ?? []) as unknown as Row[];
  const ids = rows.map((r) => String(r.id));
  const [referredBy, deliveries] = await Promise.all([referralsFor(request, ids), invitationDeliveries(request, ids)]);
  return rows.map((r) => toListed(r, referredBy.get(String(r.id)) ?? null, deliveries.get(String(r.id)) ?? null));
}

// ---- Building profile -------------------------------------------------------

type ProfileStep = { status: "not-started" | "skipped" | "completed"; name: string | null };

/** Where a student stands on the wizard's Profile step: answered, skipped, or not yet. */
const toProfileStep = (row: Row): ProfileStep => ({
  status: hasAnswers(row.answers) ? "completed" : row.skipped === true ? "skipped" : "not-started",
  // The name the student signed up with: the one they and the roster see. The
  // invitation's `full_name` is only what the counselor typed before they joined.
  name: typeof row.full_name === "string" && row.full_name.trim() ? row.full_name.trim() : null,
});

/** Everything one card is made of. */
export type BuildingSource = {
  row: Row;
  /** By request id. */
  items: Map<string, IntakeTaskItem>;
  delivery: InviteDelivery | null;
  /** Null: this database can't hold draft details, so the card doesn't mention them. */
  infoCount: number | null;
  /** Null until they join, or when the caller can't read them. */
  profile: ProfileStep | null;
  importData: Record<string, string> | null;
  documentCount: number;
  held: boolean;
  joinedEmail: string | null;
  heldFiles: string[];
};

/** One card from a `building_invitations()` row. */
export function buildingSourceFromRow(r: Row): BuildingSource {
  const academics = (r.academics as Row | null) ?? null;
  const profile = (r.accepted_profile as Row | null) ?? null;
  const held = r.held === true;
  const items = new Map<string, IntakeTaskItem>();
  for (const t of (r.tasks ?? []) as Row[]) {
    items.set(
      String(t.intake_request_id),
      toIntakeItem(t, (t.documents ?? []) as Row[], (t.check as Row | null) ?? null, academics)
    );
  }
  return {
    row: r,
    items,
    delivery: r.delivery ? toInviteDelivery(r.delivery as Row) : null,
    infoCount: Number(r.info_count ?? 0),
    profile: profile ? toProfileStep(profile) : null,
    importData: toImportData(r.import_data),
    documentCount: Number(r.document_count ?? 0),
    held,
    joinedEmail: held ? holdLabel(profile?.email, 254) : null,
    heldFiles: ((r.held_files ?? []) as Row[]).map(heldFileName),
  };
}

/** Profile steps on the counselor's client; a student it can't read is left out. */
async function profileSteps(request: FastifyRequest, studentIds: string[]): Promise<Map<string, ProfileStep>> {
  const out = new Map<string, ProfileStep>();
  if (studentIds.length === 0) return out;
  const { data, error } = await request.db
    .from("profiles")
    .select("id, full_name, skipped:profile->profileSkipped, answers:profile->intakeAnswers")
    .in("id", studentIds);
  if (error) {
    request.log.warn({ code: error.code }, "profile status unreadable");
    return out;
  }
  for (const p of (data ?? []) as Row[]) out.set(String(p.id), toProfileStep(p));
  return out;
}

export async function buildingFromTables(request: FastifyRequest): Promise<BuildingSource[]> {
  const { data, error } = await request.db
    .from("invitations")
    .select(INVITATION_COLUMNS)
    .eq("counselor_id", request.auth.userId)
    .in("source", ["intake", "single", "mass"])
    .eq("audience", "student")
    .is("dismissed_at", null)
    .is("confirmed_at", null)
    .in("status", ["pending", "accepted"])
    .order("created_at", { ascending: false })
    .limit(100);
  if (error) throw fromPostgrest(error);
  const rows = (data ?? []) as unknown as Row[];
  const ids = rows.map((r) => String(r.id));
  const accepted = rows.filter((r) => r.status === "accepted").map((r) => String(r.id));

  const [items, deliveries, infoCounts, profiles, imported, { held, documentCounts, staging }] = await Promise.all([
    intakeItemsByInvitation(request, accepted),
    invitationDeliveries(request, ids),
    infoCountsByInvitation(request, ids),
    profileSteps(request, rows.map((r) => (r.accepted_by ? String(r.accepted_by) : "")).filter(Boolean)),
    importDataByInvitation(request, ids),
    (async () => {
      const held = await heldInvitationIds(request, accepted);
      const [documentCounts, staging] = await Promise.all([
        documentCountsByInvitation(
          request,
          rows.filter((r) => r.status === "pending" || held.has(String(r.id))).map((r) => String(r.id))
        ),
        heldStagingByInvitation(
          request,
          rows
            .filter((r) => held.has(String(r.id)))
            .map((r) => ({ id: String(r.id), acceptedBy: r.accepted_by ? String(r.accepted_by) : null }))
        ),
      ]);
      return { held, documentCounts, staging };
    })(),
  ]);

  return rows.map((row) => {
    const id = String(row.id);
    return {
      row,
      items: items.get(id) ?? new Map(),
      delivery: deliveries.get(id) ?? null,
      infoCount: infoCounts ? (infoCounts.get(id) ?? 0) : null,
      profile: row.accepted_by ? (profiles.get(String(row.accepted_by)) ?? null) : null,
      importData: imported.get(id) ?? null,
      documentCount: documentCounts.get(id) ?? 0,
      held: held.has(id),
      joinedEmail: staging.get(id)?.joinedEmail ?? null,
      heldFiles: staging.get(id)?.heldFiles ?? [],
    };
  });
}

/** The card as the app reads it. */
export function toBuildingCard(s: BuildingSource) {
  const detail = toInvitationDetail(s.row);
  return {
    ...detail,
    // Once they have joined, their own name wins over the one typed on the invitation.
    acceptedByName: s.profile?.name ?? detail.acceptedByName,
    // The CSV columns this student came in with; null for anyone else.
    importData: s.importData,
    studentId: s.row.accepted_by ? String(s.row.accepted_by) : null,
    // Files staged for a student who hasn't joined yet; 0 once they have (they are in the student's folder),
    // unless they are held (below).
    documentCount: s.documentCount,
    // Someone other than the invited address's own account joined, so the staged files and details were not
    // filed (20261216000007). Confirming the student files them; until then they stay with the invitation.
    stagedHeld: s.held,
    // While held: the joined account's sign-in email (to set beside the invited `email`) and the held files'
    // names, so the counselor can decide before Confirm (20261217000002). Null / [] otherwise.
    joinedEmail: s.joinedEmail,
    heldFiles: s.heldFiles,
    // What the counselor has filled in for them so far. Absent (not 0) while the column is missing:
    // the app reads its presence as "this API takes draft details".
    ...(s.infoCount === null ? {} : { infoCount: s.infoCount }),
    profileStatus: s.profile?.status ?? null,
    delivery: s.delivery,
    intakeItems: detail.intakeRequests.map((q) => {
      const item = s.items.get(q.id) ?? null;
      return {
        requestId: q.id,
        taskId: item?.taskId ?? null,
        status: itemStatus(item ? { status: item.taskStatus, sentBackNote: item.sentBackNote } : null, q.provided),
        answer: item?.answer ?? null,
        sentBackNote: item?.sentBackNote ?? null,
        files: item?.files ?? [],
        axis: item?.axis ?? null,
      };
    }),
    canConfirm: canConfirm({ status: detail.status, requests: detail.intakeRequests }),
  };
}

/** Every student the caller invited and hasn't confirmed. */
export async function listBuilding(request: FastifyRequest) {
  const rows = await oneCallRead<Row[]>(request, "building_invitations");
  const sources = rows ? rows.map(buildingSourceFromRow) : await buildingFromTables(request);
  return sources.map(toBuildingCard);
}
