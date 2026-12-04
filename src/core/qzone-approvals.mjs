// @ts-check
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { githubMarker } from "../github/policy.mjs";
import { restrictedSources } from "./protected-mind.mjs";
import { sendQzone } from "./qzone.mjs";

const TTL = 24 * 60 * 60 * 1000;
const decision = z
  .object({
    approvalId: z.uuid(),
    agentId: z.string().min(1).max(64),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    action: z.enum(["approve", "cancel"]),
  })
  .strict();
const digest = (/** @type {any} */ value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** The delivery namespace also contains chat messages and other actions.
 * @param {any} receipt @param {{conversation:string,content:string}} value
 */
const samePost = (receipt, value) =>
  receipt.conversation === value.conversation &&
  receipt.payload_hash === digest({ kind: "qzone", content: value.content });

/** A post approval owns immutable text, never a live model capability. */
export class QzoneApprovals {
  /** @param {any} runtime */
  constructor(runtime) {
    this.runtime = runtime;
    this.db = runtime.memory.db;
    // A crash cannot replay an approval. The delivery ledger remains authoritative.
    for (const row of this.db
      .prepare("SELECT * FROM qzone_approvals WHERE state='submitting'")
      .all()) {
      const receipt = this.deliveryFor(row);
      this.setState(
        row.id,
        receipt
          ? receipt.status === "pending"
            ? "unknown"
            : receipt.status
          : "failed",
      );
    }
  }
  /** A same-ID receipt is evidence only when both the action and scope match.
   * @param {any} row
   */
  deliveryFor(row) {
    const receipt = this.runtime.memory
      .bind(row.agent_id)
      .delivery(row.request_id);
    return receipt && samePost(receipt, JSON.parse(row.value))
      ? receipt
      : undefined;
  }
  /** @param {string} id @param {string} state */
  setState(id, state) {
    this.db
      .prepare("UPDATE qzone_approvals SET state=? WHERE id=?")
      .run(state, id);
  }
  expire() {
    this.db
      .prepare(
        "UPDATE qzone_approvals SET state='expired' WHERE state='awaiting_approval' AND expires_at<=?",
      )
      .run(this.runtime.now());
  }
  /** @param {any} row */
  view(row) {
    const value = JSON.parse(row.value);
    return {
      approvalId: row.id,
      agentId: row.agent_id,
      requestId: row.request_id,
      status: row.state,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      ...value,
    };
  }
  list() {
    this.expire();
    return this.db
      .prepare(
        "SELECT * FROM qzone_approvals WHERE state IN ('awaiting_approval','submitting') ORDER BY created_at,id",
      )
      .all()
      .map((/** @type {any} */ row) => this.view(row));
  }
  /** Only receipt metadata goes back to the model, not another context's sources.
   * @param {any} row
   */
  receipt(row) {
    if (["sent", "failed", "unknown"].includes(row.state)) {
      const delivery = this.deliveryFor(row);
      if (delivery && delivery.status !== "pending") {
        row.state = delivery.status;
        this.setState(row.id, row.state);
      }
    }
    return {
      approvalId: row.id,
      requestId: row.request_id,
      status: row.state,
      expiresAt: row.expires_at,
    };
  }
  /** @param {any} ctx @param {{requestId:string,content:string}} args */
  prepare(ctx, args) {
    const r = this.runtime;
    r.assertSafeOutput(ctx, args.content);
    this.expire();
    const a = r.agent(ctx.agentId),
      connection = r.connection(a.connectionId);
    const previous = this.db
      .prepare(
        "SELECT * FROM qzone_approvals WHERE agent_id=? AND request_id=?",
      )
      .get(a.id, args.requestId);
    if (previous) {
      const value = JSON.parse(previous.value);
      if (
        value.content !== args.content ||
        value.conversation !== ctx.conversation ||
        value.connectionId !== a.connectionId ||
        value.accountId !== connection.accountId
      )
        throw Error("QZONE_APPROVAL_CONFLICT");
      return this.receipt(previous);
    }
    const delivered = r.memory.bind(a.id).delivery(args.requestId);
    if (delivered) {
      if (
        !samePost(delivered, {
          conversation: ctx.conversation,
          content: args.content,
        })
      )
        throw Error("IDEMPOTENCY_CONFLICT");
      if (delivered.status !== "sent")
        throw Error(
          "DELIVERY_ALREADY_ATTEMPTED_" + delivered.status.toUpperCase(),
        );
      return { requestId: args.requestId, status: "sent", duplicate: true };
    }
    // Generic turn-wide grants must not authorize a different public post.
    const probe = { ...ctx, grants: new Set() };
    try {
      r.assertDisclosure(probe, { external: true });
      return null;
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.message !== "PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED"
      )
        throw error;
    }
    if (
      this.db
        .prepare(
          "SELECT count(*) AS n FROM qzone_approvals WHERE agent_id=? AND state IN ('awaiting_approval','submitting')",
        )
        .get(a.id).n >= 10
    )
      throw Error("QZONE_APPROVAL_LIMIT");
    const restricted = restrictedSources(r, probe, {
      allowPrivateRepositoryInContext: false,
    });
    const approvedSources = [
      ...new Set([
        ...restricted.operationIds,
        ...restricted.protectedRepositories.map(githubMarker),
      ]),
    ].sort();
    const binding = {
      agentId: a.id,
      requestId: args.requestId,
      conversation: ctx.conversation,
      connectionId: a.connectionId,
      accountId: connection.accountId,
      visibility: "public",
      content: args.content,
      sources: [...new Set([...probe.privateRead, ...approvedSources])].sort(),
      approvedSources,
    };
    const id = randomUUID(),
      now = r.now();
    this.db
      .prepare(
        "INSERT INTO qzone_approvals(id,agent_id,request_id,state,created_at,expires_at,value) VALUES(?,?,?,'awaiting_approval',?,?,?)",
      )
      .run(
        id,
        a.id,
        args.requestId,
        now,
        now + TTL,
        JSON.stringify({ ...binding, digest: digest(binding) }),
      );
    return this.receipt(
      this.db.prepare("SELECT * FROM qzone_approvals WHERE id=?").get(id),
    );
  }
  /** @param {any} input */
  async act(input) {
    const {
      approvalId,
      agentId,
      digest: expected,
      action,
    } = decision.parse(input);
    this.expire();
    const row = this.db
      .prepare("SELECT * FROM qzone_approvals WHERE id=? AND agent_id=?")
      .get(approvalId, agentId);
    if (!row || JSON.parse(row.value).digest !== expected)
      throw Error("QZONE_APPROVAL_INVALID");
    if (row.state !== "awaiting_approval") throw Error("QZONE_APPROVAL_CLOSED");
    if (action === "cancel") {
      this.setState(row.id, "cancelled");
      return { ...this.receipt(row), status: "cancelled" };
    }
    const value = JSON.parse(row.value),
      r = this.runtime;
    const checkBinding = () => {
      const a = r.agent(agentId),
        connection = r.connection(a.connectionId);
      if (
        a.connectionId !== value.connectionId ||
        connection.accountId !== value.accountId
      )
        throw Error("QZONE_APPROVAL_CONFLICT");
      if (
        !connection.enabled ||
        !r.toolsFor(a, value.conversation).includes("qzone_post")
      )
        throw Error("TOOL_DISABLED");
      if (r.now() >= row.expires_at) throw Error("QZONE_APPROVAL_CLOSED");
    };
    checkBinding();
    return r.withContext(
      agentId,
      value.conversation,
      async (/** @type {any} */ ctx) => {
        // This context only sends the reviewed bytes. It never runs a model or
        // overwrites the model session's newer disclosure/source state.
        // Grant only the exact protected sources frozen at proposal time (or
        // legacy value.sources for pre-existing drafts) so newly upgraded
        // protected ancestry is still rejected before publish.
        ctx.privateRead = new Set(value.sources);
        ctx.grants = new Set(
          Array.isArray(value.approvedSources)
            ? value.approvedSources
            : value.sources,
        );
        ctx.persistTaint = () => {};
        r.assertDisclosure(ctx, { external: true });
        r.assertSafeOutput(ctx, value.content);
        if (
          !this.db
            .prepare(
              "UPDATE qzone_approvals SET state='submitting' WHERE id=? AND state='awaiting_approval'",
            )
            .run(row.id).changes
        )
          throw Error("QZONE_APPROVAL_CLOSED");
        try {
          const result = await sendQzone(
            r,
            ctx,
            { requestId: row.request_id, content: value.content },
            checkBinding,
          );
          this.setState(row.id, "sent");
          return result;
        } catch (error) {
          const existing = r.memory.bind(agentId).delivery(row.request_id);
          const receipt = this.deliveryFor(row);
          // Preflight failures are safe to retry by another explicit approval;
          // a ledger reservation can never be retried by this approval.
          this.setState(
            row.id,
            receipt
              ? receipt.status === "pending"
                ? "unknown"
                : receipt.status
              : existing
                ? "failed"
                : r.now() >= row.expires_at
                  ? "expired"
                  : "awaiting_approval",
          );
          throw error;
        }
      },
    );
  }
}
