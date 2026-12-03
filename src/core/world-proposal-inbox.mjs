import { WORLD } from "./world-scope.mjs";
import { createHash, randomUUID } from "node:crypto";
import {
  contextProtection,
  privateConversationScopes,
  trackMindRecords,
} from "./protected-mind.mjs";
import { withImmediateTransaction } from "./sqlite-transaction.mjs";
import {
  currentWorldProposalState,
  executeWorldProposal,
  pollWorldProposalReceipt,
  refreshWorldProposalReceipt,
  validateWorldProposal,
} from "./world-proposal.mjs";

const open = ["pending", "executing"];
const TABLE = "habitat_world_proposals";

// A retry may enter through a different backend whose JSON object keys are reordered.
function canonical(_key, value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

function itemView(row, includeProposal = false) {
  const receipt = row.receipt ? JSON.parse(row.receipt) : undefined;
  return {
    id: row.id,
    revision: row.revision,
    source: row.source,
    ...(row.desktop_unified && { desktopUnified: true }),
    proposal:
      includeProposal && row.proposal
        ? JSON.parse(row.proposal)
        : { kind: "world-action", tool: row.kind },
    status: row.status,
    createdAt: row.created_at,
    reviewAt: row.review_at,
    usefulUntil: row.useful_until,
    decidedAt: row.decided_at,
    ...(row.reason && {
      reason: row.reason,
      decision: row.status === "dismissed" ? "dismiss" : "accept",
    }),
    ...(receipt && { receipt }),
    ...(row.decided_at !== null && {
      feedbackShown: Boolean(row.receipt_shown),
    }),
  };
}

export function worldSourceReceipt(item) {
  return {
    id: item.id,
    revision: item.revision,
    kind: "world-action",
    tool: item.proposal.tool,
    status: item.status,
    ...(item.reason && { reason: item.reason, decision: item.decision }),
    ...(item.decidedAt !== null && { decidedAt: item.decidedAt }),
    ...item.receipt,
  };
}

// Freeze audience scopes with the reason so deleting a source event cannot widen disclosure.
function reasonSources(runtime, ctx) {
  const protection = contextProtection(runtime, ctx);
  if (runtime.protectedWork.context(ctx)) protection.protectedOperations = true;
  return {
    ...protection,
    privateScopes: privateConversationScopes(runtime, ctx),
  };
}

export class WorldProposalInbox {
  constructor(runtime) {
    this.runtime = runtime;
    this.inFlight = new Map();
    this.pollCursors = new Map();
  }
  get db() {
    return this.runtime.gaia.layoutDatabase();
  }
  generation(a) {
    return this.runtime.home.generation(a.id);
  }
  byId(a, id) {
    return this.db
      .prepare(`SELECT * FROM ${TABLE} WHERE generation=? AND id=?`)
      .get(this.generation(a), id);
  }
  hasRequest(a, source, requestId) {
    return (
      this.runtime.gaia.hostState() &&
      !!this.db
        .prepare(
          `SELECT 1 FROM ${TABLE} WHERE generation=? AND source=? AND request_id=?`,
        )
        .get(this.generation(a), source, requestId)
    );
  }
  submit(ctx, a, args, otherPending) {
    const db = this.db,
      generation = this.generation(a);
    const digest = createHash("sha256")
      .update(JSON.stringify([args.proposal, args.usefulUntil], canonical))
      .digest("hex");
    const prior = db.prepare(
      `SELECT * FROM ${TABLE} WHERE generation=? AND source=? AND request_id=?`,
    );
    const replay = (row) => {
      if (row.digest !== digest) throw Error("IDEMPOTENCY_CONFLICT");
      const item = itemView(row);
      this.trackReason(ctx, a, item);
      return { ...worldSourceReceipt(item), duplicate: true };
    };
    const previous = prior.get(generation, ctx.conversation, args.requestId);
    if (previous) return replay(previous);
    const proposal = validateWorldProposal(this.runtime, ctx, args.proposal);
    const now = this.runtime.now();
    return withImmediateTransaction(db, () => {
      const old = prior.get(generation, ctx.conversation, args.requestId);
      if (old) return replay(old);
      const count = db
        .prepare(
          `SELECT count(*) AS n FROM ${TABLE} WHERE generation=? AND status IN ('pending','executing')`,
        )
        .get(generation).n;
      if (otherPending + count >= 64) throw Error("SUBJECT_INBOX_FULL");
      const id = "world:" + randomUUID();
      db.prepare(
        `INSERT INTO ${TABLE}(id,generation,source,request_id,digest,nonce,created_at,useful_until,desktop_unified,kind,proposal,status,revision,review_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending',1,?)`,
      ).run(
        id,
        generation,
        ctx.conversation,
        args.requestId,
        digest,
        randomUUID(),
        now,
        args.usefulUntil ?? null,
        ctx.desktopUnified ? 1 : 0,
        proposal.tool,
        JSON.stringify(proposal),
        now,
      );
      return {
        id,
        kind: "world-action",
        status: "pending",
        revision: 1,
        tool: proposal.tool,
        ...(proposal.tool === "room_scene_patch" &&
          proposal.parameters.operations?.some(
            (op) => op.action === "blueprint" && op.value,
          ) && {
            notice:
              "房间图纸保留了几何与颜色，使用中性的部件名称交给主人格查看。",
          }),
      };
    });
  }
  pending(a, resident = false) {
    if (!this.runtime.gaia.hostState()) return [];
    return this.db
      .prepare(
        `SELECT * FROM ${TABLE} WHERE generation=? AND status IN ('pending','executing') AND (source='@subject')=? ORDER BY created_at,id`,
      )
      .all(this.generation(a), resident ? 1 : 0)
      .map((row) => itemView(row, true));
  }
  viewed(a, item) {
    // Interrupted executions remain eligible until their original operation is reconciled.
    this.db
      .prepare(
        `UPDATE ${TABLE} SET review_at=NULL WHERE id=? AND generation=? AND status='pending' AND revision=? AND review_at=?`,
      )
      .run(item.id, this.generation(a), item.revision, item.reviewAt);
  }
  executionIdentity(a, row) {
    return {
      id: row.id,
      source: row.source,
      desktopUnified: Boolean(row.desktop_unified),
      agentId: a.id,
      identityGeneration: row.generation,
      executionNonce: row.nonce,
      worldId: this.db.prepare("SELECT id FROM world").get().id,
    };
  }
  recordCompletion(row, receipt) {
    if (!receipt) return false;
    return Boolean(
      this.db
        .prepare(
          `UPDATE ${TABLE} SET status=?,receipt=?,decided_at=?,revision=revision+1,receipt_shown=0 WHERE id=? AND generation=? AND status='running' AND revision=?`,
        )
        .run(
          receipt.status,
          JSON.stringify(receipt),
          this.runtime.now(),
          row.id,
          row.generation,
          row.revision,
        ).changes,
    );
  }
  pollRunning(a) {
    if (!this.runtime.gaia.hostState()) return;
    const generation = this.generation(a);
    const cursor = this.pollCursors.get(a.id) ?? "";
    const rows = this.db
      .prepare(
        `SELECT * FROM ${TABLE} WHERE generation=? AND status='running' AND id>? ORDER BY id LIMIT 4`,
      )
      .all(generation, cursor);
    for (const row of rows) {
      const receipt = pollWorldProposalReceipt(
        this.runtime,
        a,
        this.executionIdentity(a, row),
        JSON.parse(row.receipt),
      );
      this.recordCompletion(row, receipt);
    }
    if (rows.length === 4) this.pollCursors.set(a.id, rows.at(-1).id);
    else this.pollCursors.delete(a.id);
  }
  feedbackSources(a) {
    if (!this.runtime.gaia.hostState()) return [];
    return this.db
      .prepare(
        `SELECT source FROM ${TABLE} WHERE generation=? AND receipt_shown=0 AND decided_at IS NOT NULL GROUP BY source ORDER BY min(decided_at)`,
      )
      .all(this.generation(a))
      .map((row) => row.source);
  }
  feedback(a, source) {
    if (!this.runtime.gaia.hostState()) return [];
    return this.db
      .prepare(
        `SELECT * FROM ${TABLE} WHERE generation=? AND source=? AND decided_at IS NOT NULL ORDER BY receipt_shown,decided_at DESC,id LIMIT 64`,
      )
      .all(this.generation(a), source)
      .map((row) => itemView(row));
  }
  delivered(a, source, items) {
    if (!items?.length) return;
    const db = this.db,
      generation = this.generation(a);
    withImmediateTransaction(db, () => {
      const mark = db.prepare(
        `UPDATE ${TABLE} SET receipt_shown=1 WHERE generation=? AND source=? AND id=? AND revision=? AND decided_at IS NOT NULL`,
      );
      for (const { id, revision } of items)
        mark.run(generation, source, id, revision);
    });
  }
  trackReason(ctx, a, item) {
    if (!item.reason) return;
    const row = this.byId(a, item.id);
    if (!row?.reason_sources) return;
    const sources = JSON.parse(row.reason_sources);
    for (const scope of sources.privateScopes)
      ctx.privateRead.add("context:" + scope);
    trackMindRecords(this.runtime, ctx, [sources], "world-proposal-reason");
  }
  lookup(ctx, a, id) {
    const row = this.byId(a, id);
    const review =
      ctx.conversation === "@subject"
        ? row?.source !== "@subject"
        : ctx.conversation === WORLD &&
          ctx.worldTurn &&
          row?.source === "@subject";
    if (
      !row ||
      (!review && row.source !== ctx.conversation) ||
      !this.runtime.subjectInbox.sourceAllowed(
        a,
        row.source,
        Boolean(row.desktop_unified),
      )
    )
      throw Error("RECORD_NOT_FOUND");
    if (row.status === "running") {
      const receipt = refreshWorldProposalReceipt(
        this.runtime,
        ctx,
        this.executionIdentity(a, row),
        JSON.parse(row.receipt),
      );
      if (this.recordCompletion(row, receipt)) return this.lookup(ctx, a, id);
    }
    const item = itemView(row, Boolean(review));
    if (!review) this.trackReason(ctx, a, item);
    return {
      items: [review ? item : worldSourceReceipt(item)],
      nextOffset: null,
    };
  }
  async decide(ctx, a, args) {
    const { id, action, reason } = args,
      db = this.db,
      now = this.runtime.now();
    const row = this.byId(a, id);
    if (
      !row ||
      (row.source === "@subject") !== (ctx.conversation === WORLD) ||
      !this.runtime.subjectInbox.sourceAllowed(
        a,
        row.source,
        Boolean(row.desktop_unified),
      )
    )
      throw Error("RECORD_NOT_FOUND");
    if (!this.runtime.writable(a, row.source))
      throw Error("AGENT_PAUSED_OR_EXPIRED");
    if (!open.includes(row.status)) {
      const item = itemView(row);
      this.trackReason(ctx, a, item);
      return worldSourceReceipt(item);
    }
    if (row.status === "pending" && row.revision !== args.expectedRevision)
      throw Error("REVISION_CONFLICT");
    if (action === "defer" && row.status === "pending") {
      this.runtime.subjectInbox.checkReviewTime(args.reviewAt, now);
      const deferred = db
        .prepare(
          `UPDATE ${TABLE} SET review_at=?,revision=revision+1 WHERE id=? AND status='pending' AND revision=?`,
        )
        .run(args.reviewAt, id, row.revision);
      if (!deferred.changes) throw Error("REVISION_CONFLICT");
      return {
        id,
        revision: row.revision + 1,
        status: "pending",
        reviewAt: args.reviewAt,
      };
    }
    if (
      !["accept", "dismiss"].includes(action) ||
      (row.status === "executing" && action !== "accept")
    )
      throw Error("INTENT_STATE");
    if (typeof reason !== "string" || !reason.trim() || reason.length > 240)
      throw Error("INVALID_REQUEST");
    this.runtime.assertSafeOutput(ctx, reason);
    const item = {
      ...itemView(row, true),
      ...this.executionIdentity(a, row),
    };
    if (action === "dismiss") {
      const currentState = currentWorldProposalState(this.runtime, ctx, item);
      if (
        !this.settle(
          db,
          row,
          now,
          "dismissed",
          reason.trim(),
          JSON.stringify(reasonSources(this.runtime, ctx)),
          currentState ? { currentState } : {},
        )
      )
        throw Error("REVISION_CONFLICT");
      return worldSourceReceipt(itemView(this.byId(a, id)));
    }
    if (row.status === "executing") this.trackReason(ctx, a, item);
    if (this.inFlight.has(id)) return this.inFlight.get(id);
    // Persist the decision before crossing the world tool boundary. Crash recovery uses
    // the same secret operation key to read its authoritative receipt or finish it once.
    if (row.status === "pending") {
      const sources = JSON.stringify(reasonSources(this.runtime, ctx));
      const claimed = db
        .prepare(
          `UPDATE ${TABLE} SET status='executing',revision=revision+1,reason=?,reason_sources=?,review_at=? WHERE id=? AND status='pending' AND revision=?`,
        )
        .run(reason.trim(), sources, now, id, row.revision);
      if (!claimed.changes) throw Error("REVISION_CONFLICT");
      row.status = "executing";
      row.revision++;
      row.reason = reason.trim();
      row.reason_sources = sources;
    }
    const execution = executeWorldProposal(this.runtime, ctx, item)
      .then((receipt) => {
        const decidedAt = this.runtime.now();
        if (receipt.status === "running" && receipt.error) {
          // The native service could not yet confirm the action. Keep its original key and payload.
          db.prepare(
            `UPDATE ${TABLE} SET review_at=?, receipt=? WHERE id=? AND generation=? AND status='executing' AND revision=?`,
          ).run(
            decidedAt + 30_000,
            JSON.stringify({ ...receipt, status: "executing" }),
            id,
            row.generation,
            row.revision,
          );
        } else
          this.settle(
            db,
            row,
            decidedAt,
            receipt.status,
            row.reason,
            row.reason_sources,
            receipt,
          );
        return worldSourceReceipt(itemView(this.byId(a, id)));
      })
      .finally(() => this.inFlight.delete(id));
    this.inFlight.set(id, execution);
    return execution;
  }
  settle(db, row, now, status, reason, sources, receipt) {
    return db
      .prepare(
        `UPDATE ${TABLE} SET status=?,reason=?,reason_sources=?,receipt=?,proposal=NULL,review_at=NULL,decided_at=?,revision=revision+1 WHERE id=? AND generation=? AND revision=? AND status=?`,
      )
      .run(
        status,
        reason,
        sources,
        JSON.stringify(receipt),
        now,
        row.id,
        row.generation,
        row.revision,
        row.status,
      ).changes;
  }
}
