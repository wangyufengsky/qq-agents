// @ts-check
import { randomUUID } from "node:crypto";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";

export const WORKSPACE_SNAPSHOT_MAX_BYTES = 256 * 1024;

/** @param {import("node:sqlite").DatabaseSync} db */
export function initializeWorkspaceTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS shared_workspace_states(
      workspace_id TEXT NOT NULL,
      rel_path TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      is_text INTEGER NOT NULL,
      snapshot_text TEXT,
      last_actor_type TEXT NOT NULL,
      last_actor_id TEXT,
      last_actor_name TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(workspace_id, rel_path)
    );
    CREATE TABLE IF NOT EXISTS shared_workspace_edits(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT UNIQUE NOT NULL,
      workspace_id TEXT NOT NULL,
      rel_path TEXT NOT NULL,
      action TEXT NOT NULL,
      actor_type TEXT NOT NULL,
      actor_id TEXT,
      actor_name TEXT NOT NULL,
      summary TEXT NOT NULL,
      before_sha256 TEXT,
      after_sha256 TEXT,
      diff_text TEXT,
      conversation TEXT,
      request_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS shared_workspace_edits_ws_seq
      ON shared_workspace_edits(workspace_id, seq DESC);
    CREATE INDEX IF NOT EXISTS shared_workspace_edits_ws_path_seq
      ON shared_workspace_edits(workspace_id, rel_path, seq DESC);
    CREATE TABLE IF NOT EXISTS shared_workspace_pr_feedback(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      edit_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      source TEXT NOT NULL,
      revision TEXT NOT NULL,
      message_json TEXT NOT NULL,
      received_at TEXT
    );
    CREATE INDEX IF NOT EXISTS shared_workspace_pr_revisions
      ON shared_workspace_pr_feedback(edit_id,scope,source,seq DESC);
    CREATE INDEX IF NOT EXISTS shared_workspace_pr_pending
      ON shared_workspace_pr_feedback(seq) WHERE received_at IS NULL;
    CREATE TABLE IF NOT EXISTS shared_workspace_receipts(
      workspace_id TEXT NOT NULL,
      actor_key TEXT NOT NULL,
      request_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(workspace_id, actor_key, request_id)
    );
  `);
}

/**
 * @typedef {{
 *   workspace_id: string,
 *   rel_path: string,
 *   sha256: string,
 *   bytes: number,
 *   is_text: number,
 *   snapshot_text: string | null,
 *   last_actor_type: string,
 *   last_actor_id: string | null,
 *   last_actor_name: string,
 *   updated_at: string,
 * }} WorkspaceStateRow
 */

/**
 * @typedef {{
 *   seq: number,
 *   id: string,
 *   workspace_id: string,
 *   rel_path: string,
 *   action: string,
 *   actor_type: string,
 *   actor_id: string | null,
 *   actor_name: string,
 *   summary: string,
 *   before_sha256: string | null,
 *   after_sha256: string | null,
 *   diff_text: string | null,
 *   conversation: string | null,
 *   request_id: string | null,
 *   created_at: string,
 * }} WorkspaceEditRow
 */

/**
 * @typedef {{
 *   type: "agent" | "administrator",
 *   id: string | null,
 *   name: string,
 * }} WorkspaceActorRef
 */

/** @param {string | null | undefined} snapshotText @param {number} bytes @param {boolean} isText */
function keepSnapshot(snapshotText, bytes, isText) {
  if (!isText || typeof snapshotText !== "string") return null;
  if (bytes > WORKSPACE_SNAPSHOT_MAX_BYTES) return null;
  return snapshotText;
}

export class SharedWorkspaceStore {
  /** @param {import("node:sqlite").DatabaseSync} db */
  constructor(db) {
    this.db = db;
    initializeWorkspaceTables(db);
  }

  /** @param {string} workspaceId @param {string} relPath */
  deleteState(workspaceId, relPath) {
    this.db
      .prepare(
        "DELETE FROM shared_workspace_states WHERE workspace_id=? AND rel_path=?",
      )
      .run(workspaceId, relPath);
  }

  /** @param {string} workspaceId @param {string} relPath @returns {WorkspaceStateRow | undefined} */
  getState(workspaceId, relPath) {
    return /** @type {WorkspaceStateRow | undefined} */ (
      this.db
        .prepare(
          "SELECT * FROM shared_workspace_states WHERE workspace_id=? AND rel_path=?",
        )
        .get(workspaceId, relPath)
    );
  }

  /**
   * Lists tracked state rows directly inside `dirRelPath` (excluding nested subdirs).
   * @param {string} workspaceId
   * @param {string} dirRelPath
   * @returns {WorkspaceStateRow[]}
   */
  listDirectStates(workspaceId, dirRelPath) {
    if (!dirRelPath) {
      return /** @type {WorkspaceStateRow[]} */ (
        this.db
          .prepare(
            "SELECT * FROM shared_workspace_states WHERE workspace_id=? AND instr(rel_path, '/') = 0",
          )
          .all(workspaceId)
      );
    }
    const prefix = dirRelPath + "/";
    return /** @type {WorkspaceStateRow[]} */ (
      this.db
        .prepare(
          "SELECT * FROM shared_workspace_states WHERE workspace_id=? AND substr(rel_path, 1, ?) = ? AND instr(substr(rel_path, ?), '/') = 0",
        )
        .all(workspaceId, prefix.length, prefix, prefix.length + 1)
    );
  }

  /**
   * @param {string} workspaceId
   * @param {string} dirRelPath
   * @returns {WorkspaceStateRow[]}
   */
  listSubtreeStates(workspaceId, dirRelPath) {
    const prefix = dirRelPath + "/";
    return /** @type {WorkspaceStateRow[]} */ (
      this.db
        .prepare(
          "SELECT * FROM shared_workspace_states WHERE workspace_id=? AND (rel_path=? OR substr(rel_path, 1, ?) = ?)",
        )
        .all(workspaceId, dirRelPath, prefix.length, prefix)
    );
  }

  /**
   * @param {string} workspaceId
   * @param {string} actorKey
   * @param {string} requestId
   * @returns {{fingerprint: string, result_json: string} | undefined}
   */
  getReceipt(workspaceId, actorKey, requestId) {
    return /** @type {{fingerprint: string, result_json: string} | undefined} */ (
      this.db
        .prepare(
          "SELECT fingerprint, result_json FROM shared_workspace_receipts WHERE workspace_id=? AND actor_key=? AND request_id=?",
        )
        .get(workspaceId, actorKey, requestId)
    );
  }

  // Keep remote creation separate from the final workspace edit. A retry after
  // a clone failure must resume the confirmed repository, never adopt a namesake.
  /** @param {string} actorKey @param {string} requestId @param {string} fingerprint
   * @param {unknown} checkpoint @param {string} at */
  projectCheckpoint(actorKey, requestId, fingerprint, checkpoint, at) {
    this.db
      .prepare(
        `INSERT INTO shared_workspace_receipts
      (workspace_id, actor_key, request_id, fingerprint, result_json, created_at)
      VALUES('@projects',?,?,?,?,?)
      ON CONFLICT(workspace_id,actor_key,request_id) DO UPDATE SET result_json=excluded.result_json`,
      )
      .run(actorKey, requestId, fingerprint, JSON.stringify(checkpoint), at);
  }

  /**
   * Atomically applies a state change, records an edit entry, and optionally
   * saves an idempotency receipt.
   * @param {{
   *   id?: string,
   *   workspaceId: string,
   *   stateId?: string,
   *   relPath: string,
   *   action: string,
   *   actor: WorkspaceActorRef,
   *   summary: string,
   *   beforeSha256?: string | null,
   *   afterSha256?: string | null,
   *   diffText?: string | null,
   *   conversation?: string | null,
   *   requestId?: string | null,
   *   createdAt: string,
   *   stateOp?:
   *     | { kind: "upsert", sha256: string, bytes: number, isText: boolean, snapshotText: string | null }
   *     | { kind: "delete" }
   *     | { kind: "rename", fromPath?: string, toPath: string },
   *   invitations?: {scope:string, message:{recipientId:string}}[],
   *   receipt?: { actorKey: string, requestId: string, fingerprint: string, result: unknown },
   * }} params
   */
  commitEdit(params) {
    return withImmediateTransaction(this.db, () => {
      const editId = params.id ?? randomUUID();
      // File snapshots follow the checkout. History and idempotency stay with the shared project.
      const stateId = params.stateId ?? params.workspaceId;
      if (params.stateOp?.kind === "upsert") {
        const op = params.stateOp;
        const snapshot = keepSnapshot(op.snapshotText, op.bytes, op.isText);
        this.db
          .prepare(
            `INSERT INTO shared_workspace_states(
              workspace_id, rel_path, sha256, bytes, is_text, snapshot_text,
              last_actor_type, last_actor_id, last_actor_name, updated_at
            ) VALUES(?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(workspace_id, rel_path) DO UPDATE SET
              sha256=excluded.sha256,
              bytes=excluded.bytes,
              is_text=excluded.is_text,
              snapshot_text=excluded.snapshot_text,
              last_actor_type=excluded.last_actor_type,
              last_actor_id=excluded.last_actor_id,
              last_actor_name=excluded.last_actor_name,
              updated_at=excluded.updated_at`,
          )
          .run(
            stateId,
            params.relPath,
            op.sha256,
            op.bytes,
            op.isText ? 1 : 0,
            snapshot,
            params.actor.type,
            params.actor.id,
            params.actor.name,
            params.createdAt,
          );
      } else if (params.stateOp?.kind === "delete") {
        this.deleteState(stateId, params.relPath);
      } else if (params.stateOp?.kind === "rename") {
        const fromPath = params.stateOp.fromPath ?? params.relPath;
        const toPath = params.stateOp.toPath;
        const rows = this.listSubtreeStates(stateId, fromPath);
        const delStmt = this.db.prepare(
          "DELETE FROM shared_workspace_states WHERE workspace_id=? AND rel_path=?",
        );
        const insStmt = this.db.prepare(
          `INSERT INTO shared_workspace_states(
            workspace_id, rel_path, sha256, bytes, is_text, snapshot_text,
            last_actor_type, last_actor_id, last_actor_name, updated_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
        );
        for (const row of rows) {
          const nextPath =
            row.rel_path === fromPath
              ? toPath
              : toPath + row.rel_path.slice(fromPath.length);
          delStmt.run(stateId, row.rel_path);
          insStmt.run(
            stateId,
            nextPath,
            row.sha256,
            row.bytes,
            row.is_text,
            row.snapshot_text,
            params.actor.type,
            params.actor.id,
            params.actor.name,
            params.createdAt,
          );
        }
      }

      this.db
        .prepare(
          `INSERT INTO shared_workspace_edits(
            id, workspace_id, rel_path, action, actor_type, actor_id, actor_name,
            summary, before_sha256, after_sha256, diff_text, conversation,
            request_id, created_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          editId,
          params.workspaceId,
          params.relPath,
          params.action,
          params.actor.type,
          params.actor.id,
          params.actor.name,
          params.summary,
          params.beforeSha256 ?? null,
          params.afterSha256 ?? null,
          params.diffText ?? null,
          params.conversation ?? null,
          params.requestId ?? null,
          params.createdAt,
        );

      if (params.receipt) {
        this.db
          .prepare(
            `INSERT INTO shared_workspace_receipts(
              workspace_id, actor_key, request_id, fingerprint, result_json, created_at
            ) VALUES(?,?,?,?,?,?)`,
          )
          .run(
            params.workspaceId,
            params.receipt.actorKey,
            params.receipt.requestId,
            params.receipt.fingerprint,
            JSON.stringify(params.receipt.result),
            params.createdAt,
          );
      }

      // Queue only confirmed publications and commit them with the idempotency receipt.
      for (const { scope, message } of params.invitations ?? []) {
        this.db
          .prepare(
            "INSERT INTO shared_workspace_pr_feedback(edit_id,scope,source,revision,message_json) VALUES(?,?,?,?,?)",
          )
          .run(
            editId,
            scope,
            "invitation:" + message.recipientId,
            editId,
            JSON.stringify(message),
          );
      }
      return editId;
    });
  }

  /**
   * @param {string} workspaceId
   * @param {{relPath?: string, offset?: number, limit?: number, includeDiff?: boolean}} [options]
   */
  listEdits(
    workspaceId,
    { relPath, offset = 0, limit = 20, includeDiff = true } = {},
  ) {
    const safeOffset = Math.max(0, offset);
    const safeLimit = Math.min(Math.max(1, limit), 100);
    const totalRow = relPath
      ? /** @type {{count: number}} */ (
          this.db
            .prepare(
              "SELECT COUNT(*) AS count FROM shared_workspace_edits WHERE workspace_id=? AND rel_path=?",
            )
            .get(workspaceId, relPath)
        )
      : /** @type {{count: number}} */ (
          this.db
            .prepare(
              "SELECT COUNT(*) AS count FROM shared_workspace_edits WHERE workspace_id=?",
            )
            .get(workspaceId)
        );
    const rows = relPath
      ? /** @type {WorkspaceEditRow[]} */ (
          this.db
            .prepare(
              "SELECT * FROM shared_workspace_edits WHERE workspace_id=? AND rel_path=? ORDER BY seq DESC LIMIT ? OFFSET ?",
            )
            .all(workspaceId, relPath, safeLimit, safeOffset)
        )
      : /** @type {WorkspaceEditRow[]} */ (
          this.db
            .prepare(
              "SELECT * FROM shared_workspace_edits WHERE workspace_id=? ORDER BY seq DESC LIMIT ? OFFSET ?",
            )
            .all(workspaceId, safeLimit, safeOffset)
        );
    const items = rows.map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      path: row.rel_path,
      action: row.action,
      actor: {
        type: row.actor_type,
        id: row.actor_id,
        name: row.actor_name,
      },
      summary: row.summary,
      beforeEtag: row.before_sha256,
      afterEtag: row.after_sha256,
      hasDiff: Boolean(row.diff_text),
      ...(includeDiff ? { diff: row.diff_text } : {}),
      conversation: row.conversation,
      createdAt: row.created_at,
    }));
    const nextOffset =
      safeOffset + items.length < totalRow.count
        ? safeOffset + items.length
        : null;
    return { items, total: totalRow.count, offset: safeOffset, nextOffset };
  }

  /** @param {string} workspaceId @returns {WorkspaceEditRow | undefined} */
  latestEdit(workspaceId) {
    return /** @type {WorkspaceEditRow | undefined} */ (
      this.db
        .prepare(
          "SELECT * FROM shared_workspace_edits WHERE workspace_id=? ORDER BY seq DESC LIMIT 1",
        )
        .get(workspaceId)
    );
  }
}
