// @ts-check
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import {
  adminOverviewSchema,
  adminReadSchema,
  adminLeaseSchema,
  SOCIAL_ADMIN_PRINCIPAL,
} from "./social-policy.mjs";

const parse = (/** @type {string} */ value) => JSON.parse(value);
const visitEnd = "min(coalesce(ended_at,expires_at),expires_at)";
const invitationEnd = "coalesce(decided_at,expires_at)";
const dayMs = 86400000;

/** Existing private records are only served through audited administrator reads. */
export class HomeSocialArchive {
  /** @param {any} runtime */
  constructor(runtime) {
    this.runtime = runtime;
    this.cursorSecret = randomBytes(32);
    /** @type {Map<string,{kind:string,id:string,expiresAt:number,after:number,through:number}>} */
    this.adminReading = new Map();
  }
  /** @returns {any} */
  get db() {
    return this.runtime.gaia.layoutDatabase();
  }
  policy() {
    return this.db
      .prepare("SELECT revision FROM habitat_social_policy WHERE singleton=1")
      .get();
  }

  cutoff(now = this.runtime.now()) {
    return now - this.runtime.config.homeSocial.retentionDays * dayMs;
  }
  /** @param {any} visit */
  retained(visit, now = this.runtime.now()) {
    return (
      Math.min(visit.ended_at ?? visit.expires_at, visit.expires_at) >
      this.cutoff(now)
    );
  }
  /** @param {any} invitation */
  invitationRetained(invitation) {
    if (invitation.body_cleared_at != null) return false;
    if (invitation.status === "accepted") {
      const visit = this.db
        .prepare("SELECT * FROM habitat_social_visits WHERE invitation_id=?")
        .get(invitation.id);
      return !!visit && this.retained(visit);
    }
    return (invitation.decided_at ?? invitation.expires_at) > this.cutoff();
  }

  pruneBodies() {
    const now = this.runtime.now();
    const before = this.cutoff(now);
    const db = this.db;
    this.expireAdminReading(now);
    withImmediateTransaction(db, () => {
      db.prepare(
        "UPDATE habitat_social_messages SET body='',body_cleared_at=? WHERE body_cleared_at IS NULL AND visit_id IN (SELECT id FROM habitat_social_visits WHERE " +
          visitEnd +
          "<=?)",
      ).run(now, before);
      db.prepare(
        "UPDATE habitat_social_invitations SET purpose='',reason='',body_cleared_at=? WHERE body_cleared_at IS NULL AND ((status<>'accepted' AND " +
          invitationEnd +
          "<=?) OR (status='accepted' AND id IN (SELECT invitation_id FROM habitat_social_visits WHERE " +
          visitEnd +
          "<=?)))",
      ).run(now, before, before);
      db.prepare(
        "UPDATE habitat_social_handoffs SET value='{}' WHERE value<>'{}' AND visit_id IN (SELECT id FROM habitat_social_visits WHERE " +
          visitEnd +
          "<=?)",
      ).run(before);
    });
  }
  /** Opaque cursors bind the reader, target and current authorization version.
   * @param {any} binding @param {number|{createdAt:number,id:string}|{sequence:number,through:number}} after */
  cursor(binding, after) {
    const value = Buffer.from(JSON.stringify({ binding, after })).toString(
      "base64url",
    );
    return (
      value +
      "." +
      createHmac("sha256", this.cursorSecret).update(value).digest("base64url")
    );
  }
  /** @param {string|undefined} cursor @param {any} binding */
  after(cursor, binding) {
    if (!cursor) return 0;
    const [value, signature, ...rest] = cursor.split(".");
    if (
      rest.length ||
      !value ||
      createHmac("sha256", this.cursorSecret)
        .update(value)
        .digest("base64url") !== signature
    )
      throw Error("INVALID_CURSOR");
    let result;
    try {
      result = parse(Buffer.from(value, "base64url").toString());
    } catch {
      throw Error("INVALID_CURSOR");
    }
    const position = result.after;
    const positionValid =
      binding.kind === "admin-messages"
        ? Number.isSafeInteger(position?.sequence) &&
          Number.isSafeInteger(position.through) &&
          position.sequence >= 0 &&
          position.through >= position.sequence
        : binding.kind === "admin-overview" && binding.recordKind === "visit"
          ? Number.isSafeInteger(position?.createdAt) &&
            typeof position?.id === "string" &&
            position.id.length > 0
          : Number.isSafeInteger(position) && position >= 0;
    if (
      JSON.stringify(result.binding) !== JSON.stringify(binding) ||
      !positionValid
    )
      throw Error("INVALID_CURSOR");
    return position;
  }
  /** @param {any} row */
  invitationMeta(row) {
    return {
      id: row.id,
      revision: row.revision,
      owner: {
        agentId: row.host_agent_id,
        identityGeneration: row.host_generation,
        name:
          this.runtime.config.agents.find(
            (/** @type {any} */ a) => a.id === row.host_agent_id,
          )?.name || "已移除角色",
      },
      visitor: {
        agentId: row.guest_agent_id,
        identityGeneration: row.guest_generation,
        name:
          this.runtime.config.agents.find(
            (/** @type {any} */ a) => a.id === row.guest_agent_id,
          )?.name || "已移除角色",
      },
      invitationRevision: row.revision,
      hostIdentity: {
        agentId: row.host_agent_id,
        generation: row.host_generation,
      },
      guestIdentity: {
        agentId: row.guest_agent_id,
        generation: row.guest_generation,
      },
      initiatorGeneration: row.initiator_generation,
      recipientGeneration: row.recipient_generation,
      recipientViewedAt: row.recipient_viewed_at,
      roomId: row.room_id,
      state: "archived",
      historicalState: row.status,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      requestedScope: parse(row.requested_scope).scope,
      effectiveScope: row.effective_scope
        ? parse(row.effective_scope).scope
        : null,
    };
  }
  /** @param {any} row */
  visitMeta(row) {
    return {
      id: row.id,
      revision: row.revision,
      owner: {
        agentId: row.host_agent_id,
        identityGeneration: row.host_generation,
        name:
          this.runtime.config.agents.find(
            (/** @type {any} */ a) => a.id === row.host_agent_id,
          )?.name || "已移除角色",
      },
      visitor: {
        agentId: row.guest_agent_id,
        identityGeneration: row.guest_generation,
        name:
          this.runtime.config.agents.find(
            (/** @type {any} */ a) => a.id === row.guest_agent_id,
          )?.name || "已移除角色",
      },
      visitId: row.id,
      invitationId: row.invitation_id,
      hostIdentity: {
        agentId: row.host_agent_id,
        generation: row.host_generation,
      },
      guestIdentity: {
        agentId: row.guest_agent_id,
        generation: row.guest_generation,
      },
      roomId: row.room_id,
      state: "archived",
      historicalState: row.status,
      visitRevision: row.revision,
      startedAt: row.started_at,
      expiresAt: row.expires_at,
      endedAt: row.ended_at,
      closedReason: row.closed_reason,
    };
  }
  /** @param {any} principal */
  assertAdmin(principal) {
    if (principal !== SOCIAL_ADMIN_PRINCIPAL) throw Error("IDENTITY_DENIED");
  }
  /** This accepts metadata only, so middleware can audit rejected requests without opening private records.
   * @param {{principal:string,targetKind:string,targetId:string,action:string,authorized:boolean,outcome:string,safeError?:string}} input */
  auditAdminAccess({
    principal,
    targetKind,
    targetId,
    action,
    authorized,
    outcome,
    safeError,
  }) {
    const id = randomUUID(),
      safe = (/** @type {string} */ value) =>
        /^[A-Za-z0-9:_-]{1,100}$/.test(value) ? value : "unknown";
    this.db
      .prepare(
        "INSERT INTO habitat_social_admin_access_audit VALUES(?,?,?,?,?,?,?,?,?)",
      )
      .run(
        id,
        principal === SOCIAL_ADMIN_PRINCIPAL ? principal : "unauthenticated",
        safe(targetKind),
        safe(targetId),
        safe(action),
        authorized ? 1 : 0,
        safe(outcome),
        safeError ? safe(safeError) : null,
        this.runtime.now(),
      );
    return id;
  }
  /** @param {any} principal @param {any} input */
  adminOverview(principal, input = {}) {
    this.assertAdmin(principal);
    const a = adminOverviewSchema.parse(input),
      binding = {
        kind: "admin-overview",
        policy: this.policy().revision,
        agentId: a.agentId || null,
        roomOwnerAgentId: a.roomOwnerAgentId || null,
        recordKind: a.kind || null,
      },
      after = this.after(a.cursor, binding);
    const filters = [],
      args = [];
    if (a.agentId) {
      filters.push("(host_agent_id=? OR guest_agent_id=?)");
      args.push(a.agentId, a.agentId);
    }
    if (a.roomOwnerAgentId) {
      filters.push("host_agent_id=?");
      args.push(a.roomOwnerAgentId);
    }
    if (a.kind) {
      filters.push("kind=?");
      args.push(a.kind);
    }
    if (a.kind === "visit" && after) {
      filters.push("(created_at<? OR (created_at=? AND id>?))");
      args.push(after.createdAt, after.createdAt, after.id);
    }
    const filter = filters.length ? " WHERE " + filters.join(" AND ") : "",
      order = a.kind === "visit" ? "created_at DESC,id" : "kind,id";
    // List pages select metadata only; neither invitation prose nor message bodies enter memory.
    const from = `WITH overview AS (
      SELECT 'invitation' AS kind,id,revision,host_agent_id,host_generation,guest_agent_id,guest_generation,room_id,status,created_at,expires_at,requested_scope,effective_scope,initiator_generation,recipient_generation,NULL AS invitation_id,NULL AS started_at,NULL AS ended_at,NULL AS closed_reason FROM habitat_social_invitations
      UNION ALL
      SELECT 'visit',id,revision,host_agent_id,host_generation,guest_agent_id,guest_generation,room_id,status,started_at,expires_at,NULL,NULL,NULL,NULL,invitation_id,started_at,ended_at,closed_reason FROM habitat_social_visits
    ) SELECT * FROM overview`;
    const rows = this.db
        .prepare(from + filter + " ORDER BY " + order + " LIMIT ? OFFSET ?")
        .all(...args, a.limit + 1, a.kind === "visit" ? 0 : after),
      items = rows.slice(0, a.limit);
    return {
      items: items.map((/** @type {any} */ row) => ({
        kind: row.kind,
        ...(row.kind === "invitation"
          ? this.invitationMeta(row)
          : this.visitMeta(row)),
      })),
      nextCursor:
        rows.length > a.limit
          ? this.cursor(
              binding,
              a.kind === "visit"
                ? { createdAt: items.at(-1).created_at, id: items.at(-1).id }
                : after + items.length,
            )
          : null,
      policyRevision: this.policy().revision,
      serverNow: this.runtime.now(),
    };
  }
  /** @param {{kind:string,id:string,after:number,through:number}} page @param {any} row */
  adminPageVersion(page, row) {
    if (page.kind === "invitation")
      return JSON.stringify([row.revision, row.body_cleared_at]);
    const states = this.db
      .prepare(
        `SELECT sequence,revision,hidden_at,retracted_at,body_cleared_at
      FROM habitat_social_messages WHERE visit_id=? AND sequence>? AND sequence<=?
      ORDER BY sequence`,
      )
      .all(page.id, page.after, page.through);
    return JSON.stringify([this.retained(row), states]);
  }

  /** @param {number} now */
  expireAdminReading(now) {
    for (const [auditId, lease] of this.adminReading)
      if (lease.expiresAt <= now) this.adminReading.delete(auditId);
  }

  /** @param {string} principal @param {string} kind @param {string} id @param {string} auditId */
  adminReadLease(principal, kind, id, auditId) {
    const lease = this.adminReading.get(auditId);
    if (
      !lease ||
      lease.kind !== kind ||
      lease.id !== id ||
      !this.db
        .prepare(
          `SELECT 1 FROM habitat_social_admin_access_audit
          WHERE id=? AND target_kind=? AND target_id=? AND principal=?
          AND action='read' AND authorized=1 AND outcome='success'`,
        )
        .get(auditId, kind, id, principal)
    )
      throw Error("AUDIENCE_DENIED");
    return lease;
  }

  /** @param {string} principal @param {unknown} input */
  adminRenew(principal, input) {
    this.assertAdmin(principal);
    const a = adminLeaseSchema.parse(input);
    const now = this.runtime.now();
    this.expireAdminReading(now);
    const lease = this.adminReadLease(principal, a.kind, a.id, a.auditId);
    const row = this.db
      .prepare(
        a.kind === "visit"
          ? "SELECT * FROM habitat_social_visits WHERE id=?"
          : "SELECT * FROM habitat_social_invitations WHERE id=?",
      )
      .get(a.id);
    if (
      !row ||
      !(a.kind === "visit"
        ? this.retained(row, now)
        : this.invitationRetained(row))
    )
      throw Error("AUDIENCE_DENIED");
    lease.expiresAt = now + 30_000;
    return {
      lease: { expiresAt: lease.expiresAt },
      pageVersion: this.adminPageVersion(lease, row),
      policyRevision: this.policy().revision,
      ...(a.kind === "visit" && {
        visitRevision: row.revision,
        state: "archived",
      }),
    };
  }

  /** Each page audits before returning any body; parse and authorization failures are audited too.
   * @param {any} principal @param {any} input */
  adminRead(principal, input) {
    let a, output;
    /** @type {any} */
    let row;
    let start = 0,
      through = 0;
    try {
      this.assertAdmin(principal);
      a = adminReadSchema.parse(input);
      const now = this.runtime.now();
      this.expireAdminReading(now);
      if (a.kind === "invitation") {
        row = this.db
          .prepare("SELECT * FROM habitat_social_invitations WHERE id=?")
          .get(a.id);
        if (!row || !this.invitationRetained(row))
          throw Error("AUDIENCE_DENIED");
        output = {
          ...this.invitationMeta(row),
          purpose: row.purpose,
          ...(row.reason ? { reason: row.reason } : {}),
          lease: { expiresAt: now + 30_000 },
          permittedActions: [],
        };
      } else {
        row = this.db
          .prepare("SELECT * FROM habitat_social_visits WHERE id=?")
          .get(a.id);
        if (!row) throw Error("AUDIENCE_DENIED");
        const binding = { kind: "admin-messages", visitId: a.id };
        const latestSequence =
          this.db
            .prepare(
              "SELECT max(sequence) AS latest FROM habitat_social_messages WHERE visit_id=?",
            )
            .get(a.id).latest ?? 0;
        const retained = this.retained(row, now);
        const range = this.db.prepare(
          "SELECT * FROM habitat_social_messages WHERE visit_id=? AND sequence>? AND sequence<=? ORDER BY sequence LIMIT ?",
        );
        const boundary = a.cursor
          ? this.after(a.cursor, binding)
          : { sequence: 0, through: latestSequence };
        const rows = range.all(
          a.id,
          boundary.sequence,
          boundary.through,
          a.limit + 1,
        );
        const messages = rows.slice(0, a.limit);
        start = boundary.sequence;
        through = messages.at(-1)?.sequence ?? start;
        const nextCursor =
          rows.length > a.limit
            ? this.cursor(binding, {
                sequence: through,
                through: boundary.through,
              })
            : null;
        const items = messages.map((/** @type {any} */ m) =>
          retained ? m : { ...m, body: "", body_cleared_at: now },
        );
        const grant = this.db
            .prepare("SELECT * FROM habitat_social_grants WHERE visit_id=?")
            .get(a.id),
          window = this.db
            .prepare(
              "SELECT * FROM habitat_social_windows WHERE visit_id=? ORDER BY created_at DESC LIMIT 1",
            )
            .get(a.id);
        output = {
          ...this.visitMeta(row),
          latestSequence,
          messages: items.map((/** @type {any} */ m) => ({
            messageId: m.id,
            sequence: m.sequence,
            messageRevision: m.revision,
            author: {
              agentId: m.author_agent_id,
              identityGeneration: m.author_generation,
              name:
                this.runtime.config.agents.find(
                  (/** @type {any} */ a) => a.id === m.author_agent_id,
                )?.name || "已移除角色",
            },
            authorIdentity: {
              agentId: m.author_agent_id,
              generation: m.author_generation,
            },
            committedAt: m.created_at,
            state:
              m.hidden_at != null
                ? "hidden"
                : m.retracted_at != null
                  ? "retracted"
                  : m.body_cleared_at != null
                    ? "expired"
                    : "committed",
            ...(m.hidden_at == null &&
            m.retracted_at == null &&
            m.body_cleared_at == null
              ? { body: m.body }
              : {}),
          })),
          requestedScope: parse(
            this.db
              .prepare(
                "SELECT requested_scope FROM habitat_social_invitations WHERE id=?",
              )
              .get(row.invitation_id).requested_scope,
          ).scope,
          grantRevision: grant?.revision,
          effectiveScope: grant && !grant.revoked_at ? parse(grant.scope) : [],
          grantExpiresAt: grant?.expires_at,
          window: window
            ? {
                id: window.id,
                revision: window.revision,
                state: "archived",
                historicalState: window.status,
                termsRevision: window.terms_revision,
                deadline: window.deadline,
                closeReason: window.closed_reason,
              }
            : null,
          nextCursor,
          lease: { expiresAt: now + 30_000 },
          permittedActions: [],
        };
      }
    } catch (error) {
      this.auditAdminAccess({
        principal,
        targetKind: a?.kind || "unknown",
        targetId: a?.id || "unknown",
        action: "read",
        authorized: principal === SOCIAL_ADMIN_PRINCIPAL,
        outcome: "denied",
        safeError:
          error instanceof Error && /^[A-Z_]+$/.test(error.message)
            ? error.message
            : "INVALID_REQUEST",
      });
      throw error;
    }
    const auditId = this.auditAdminAccess({
      principal,
      targetKind: a.kind,
      targetId: a.id,
      action: "read",
      authorized: true,
      outcome: "success",
    });
    const lease = {
      kind: a.kind,
      id: a.id,
      after: start,
      through,
      expiresAt: output.lease.expiresAt,
    };
    this.adminReading.set(auditId, lease);
    return {
      ...output,
      auditId,
      pageVersion: this.adminPageVersion(lease, row),
      policyRevision: this.policy().revision,
    };
  }
}
