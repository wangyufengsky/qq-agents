// @ts-check
import { DREAM_TABLES, DREAM_PORTABLE_CURSOR } from "../dream/schema.mjs";
import { boardEvidenceEntryId } from "../gaia/board-evidence.mjs";
import { worldEvidenceConnection } from "../dream/board-history.mjs";
import { reconcileDreamPurges } from "../dream/purge.mjs";
import { socialEvidenceIndex, socialSafeExportRow } from "./protection.mjs";
import { QQDraftStore } from "./qq-drafts.mjs";
import { withoutClosenessCache } from "../core/closeness.mjs";
export { inspectLegacy, importLegacy } from "./legacy-import.mjs";
import { INPUT_EXPORT_TABLES, validateExport } from "./export-format.mjs";
import { PROJECT_WORK_TABLES } from "./project-work.mjs";
import { validateRestoredWorldIntention } from "./world-intentions.mjs";
import { validateRestoredCreativeIntention } from "./creative-intentions.mjs";
import {
  inputBelongsToScope,
  migrateInputBaselines,
  semanticInputVersion,
} from "./input-state.mjs";
import {
  validateRestoredAliases,
  validateRestoredObservations,
} from "./message-ids.mjs";
/** @param {any} memory Bound AgentMemory. @param {any} data Parsed export file.
 * @param {{requireWorldEvidence?:boolean}} [options] */
export function restoreExport(
  memory,
  data,
  { requireWorldEvidence = false } = {},
) {
  if (![1, 2, 3].includes(data.version) || data.agentId !== memory.agentId)
    throw Error("EXPORT_IDENTITY_MISMATCH");
  validateExport(data);
  validateRestoredBoardEvidence(memory, data, requireWorldEvidence);
  const archivedScopes = validateArchivedInputScopes(data);
  if (
    Object.hasOwn(data.tables, "qq_drafts") !==
      Object.hasOwn(data.tables, "qq_draft_items") ||
    Object.hasOwn(data.tables, PROJECT_WORK_TABLES[0]) !==
      Object.hasOwn(data.tables, PROJECT_WORK_TABLES[1])
  )
    throw Error("EXPORT_INTEGRITY_FAILED");
  /** @type {Record<string,string[]>} */
  const columns = {
    events: [
      "seq",
      "id",
      "agent_id",
      "dedupe",
      "connection_id",
      "conversation",
      "kind",
      "direction",
      "status",
      "message_id",
      "sender_id",
      "occurred_at",
      "observed_at",
      "body",
      "payload",
      "origin",
    ],
    diaries: [
      "id",
      "agent_id",
      "title",
      "body",
      "revision",
      "created_at",
      "updated_at",
      "metadata",
      "origin",
    ],
    diary_revisions: [
      "id",
      "revision",
      "title",
      "body",
      "metadata",
      "written_at",
    ],
    people: ["agent_id", "qq", "names"],
    deliveries: [
      "agent_id",
      "request_id",
      "conversation",
      "payload_hash",
      "status",
      "message_id",
      "created_at",
      "updated_at",
    ],
    runtime: ["agent_id", "conversation", "value"],
    migrations: ["agent_id", "source", "digest", "imported_at"],
    self_versions: ["agent_id", "version", "value"],
    self_candidates: ["agent_id", "id", "value"],
    intentions: ["agent_id", "id", "value"],
    work_notes: ["agent_id", "conversation", "id", "value"],
    model_turns: ["agent_id", "id", "value"],
    session_history: ["agent_id", "id", "value"],
    message_progress: ["agent_id", "conversation", "seq", "summary_only"],
    message_aliases: [
      "agent_id",
      "connection_id",
      "conversation",
      "namespace",
      "message_id",
      "event_id",
      "account_id",
      "evidence",
    ],
    message_observations: ["agent_id", "event_id", "digest", "observation"],
    person_notes: ["agent_id", "person_id", "value"],
    moods: ["agent_id", "id", "value"],
    person_items: ["agent_id", "id", "value"],
    projects: ["agent_id", "id", "value"],
    project_work_runs: [
      "agent_id",
      "id",
      "project_id",
      "origin_key",
      "request_id",
      "state",
      "occupied",
      "value",
    ],
    project_work_deliveries: ["agent_id", "run_id", "file_id", "value"],
    memory_corrections: ["agent_id", "id", "value"],
    activity_history: ["agent_id", "project_id", "revision", "value"],
    creative_intentions: ["agent_id", "id", "value"],
    world_intentions: ["agent_id", "id", "value"],
    world_intention_revisions: ["agent_id", "id", "revision", "value"],
    qq_drafts: [
      "id",
      "agent_id",
      "connection_id",
      "account_id",
      "conversation",
      "tool_name",
      "request_id",
      "request_hash",
      "revision",
      "created_at",
      "expires_at",
      "imported",
      "value",
    ],
    qq_draft_items: [
      "agent_id",
      "draft_id",
      "position",
      "revision",
      "request_id",
      "value",
      "abandoned",
      "delivery_request_id",
      "confirmation",
      "archive_record_id",
    ],
    qzone_approvals: [
      "id",
      "agent_id",
      "request_id",
      "state",
      "created_at",
      "expires_at",
      "value",
    ],
  };
  for (const table of DREAM_TABLES)
    columns[table] = memory.db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((/** @type {{name:string}} */ column) => column.name);
  // An empty target identity can be restored beside other identities. Remap only local seq watermarks.
  if (
    [
      ...INPUT_EXPORT_TABLES,
      ...Object.entries(columns)
        .filter(([, cols]) => cols.includes("agent_id"))
        .map(([table]) => table),
    ].some(
      (table) =>
        memory.db
          .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE agent_id=?`)
          .get(memory.agentId).n,
    )
  )
    throw Error("RESTORE_REQUIRES_EMPTY_DATABASE_FOR_AGENT");
  const empty =
      memory.db.prepare("SELECT COUNT(*) AS n FROM events").get().n === 0,
    seqs = new Map([[0, 0]]);
  const remapBoundary = (/** @type {number} */ boundary) => {
    let mapped = 0;
    for (const [oldSeq, newSeq] of seqs)
      if (oldSeq <= boundary && newSeq > mapped) mapped = newSeq;
    return mapped;
  };
  const dreamSeqs = { diaries: [0], corrections: [0] };
  const socialEvidence = socialEvidenceIndex(
    (table) => data.tables[table] || [],
  );
  memory.store.transaction(() => {
    for (const [table, cols] of Object.entries(columns)) {
      for (const original of data.tables[table] || []) {
        const row = socialSafeExportRow(table, original, socialEvidence);
        // Portable role data preserves evidence and unresolved locks, but does
        // not authorize running an old draft on this instance.
        if (table === "qq_drafts") {
          row.imported = 1;
          const {
            basis,
            baseline: _baseline,
            origin: _origin,
            checkpointIntent: _checkpointIntent,
            observation: _observation,
            ...metadata
          } = JSON.parse(row.value);
          row.value = JSON.stringify({
            ...metadata,
            ...(basis
              ? {
                  historicalBasis: (basis.items || []).map(
                    (/** @type {{id:string,kind:string}} */ { id, kind }) => ({
                      id,
                      kind,
                    }),
                  ),
                }
              : {}),
          });
        }
        if (table === "events" && row.kind === "app.observation") {
          const payload = JSON.parse(row.payload);
          // Individual imports do not grant the local fixed App request exception.
          delete payload.fixedPublicRead;
          row.payload = JSON.stringify(payload);
        }
        if (table === "events" && row.kind === "message.send-attempt") {
          const payload = JSON.parse(row.payload);
          if (payload.submission?.checkpoint) {
            // A portable receipt preserves what happened, never a local grant
            // to advance processing after the original installation is gone.
            delete payload.submission.checkpoint;
          }
          if (payload.submission?.review || payload.deliveryReview)
            payload.reviewAuditOnly = true;
          row.payload = JSON.stringify(payload);
        }
        if (table === "deliveries" && row.status === "pending")
          row.status = "unknown";
        if (table === "project_work_runs") {
          const {
            session: _session,
            workspaceGeneration: _generation,
            ...history
          } = JSON.parse(row.value);
          if (["queued", "running"].includes(row.state))
            row.state = "interrupted";
          row.occupied = 0;
          row.value = JSON.stringify({
            ...history,
            state: row.state,
            historyOnly: true,
            deliveryState: "withheld",
          });
        }
        // An agent export transports history, not authority to publish from this instance.
        if (
          table === "qzone_approvals" &&
          ["awaiting_approval", "submitting"].includes(row.state)
        )
          row.state = "cancelled";
        // Imported role data is not an attestation by this instance. Keep drafts, discard display authority.
        if (table === "projects" || table === "activity_history")
          row.value = JSON.stringify(
            JSON.parse(row.value, (key, value) =>
              key === "homeSnapshotProvenance" ? null : value,
            ),
          );
        if (table === "person_notes")
          row.value = JSON.stringify(
            withoutClosenessCache(JSON.parse(row.value)),
          );
        if (cols.includes("agent_id") && row.agent_id !== memory.agentId)
          throw Error("EXPORT_FOREIGN_AGENT");
        if (
          table === "diary_revisions" &&
          !memory.db
            .prepare("SELECT id FROM diaries WHERE id=? AND agent_id=?")
            .get(row.id, memory.agentId)
        )
          throw Error("EXPORT_FOREIGN_DIARY");
        if (table === "runtime") {
          const state = JSON.parse(row.value);
          // Local acknowledgement/repair credentials belong to the original installation.
          delete state.readCheckpointReceipts;
          delete state.projectWorkInbox;
          if (
            /^(group|private):/.test(row.conversation) &&
            (state.inputReviewFromSeq !== undefined ||
              state.inputReviewThroughSeq !== undefined)
          ) {
            // Restored content is not proof that this runtime presented it or
            // approved it for delivery. A local backup still preserves events.
            state.inputReviewFromSeq = 0;
            delete state.inputReviewThroughSeq;
          }
          if (!empty)
            for (const key of [
              "readThroughSeq",
              "lastReceivedSeq",
              "seenThroughSeq",
              "activityCursor",
              "lastActivitySeq",
              "feedThroughSeq",
              "imageInputThroughSeq",
              "elsewhereWordsThroughSeq",
            ])
              if (state[key] !== undefined)
                state[key] = seqs.get(state[key]) ?? 0;
          if (!empty && Array.isArray(state.pendingWakes)) {
            state.pendingWakes = state.pendingWakes.filter(
              (/** @type {{seq:number,firstSeq?:number}} */ wake) => {
                if (wake.seq > 0) {
                  // A missing event must not become the zero sentinel for unconditional wakes.
                  const mapped = seqs.get(wake.seq);
                  if (mapped === undefined) return false;
                  wake.seq = mapped;
                }
                if (wake.firstSeq !== undefined && wake.firstSeq > 0)
                  wake.firstSeq = seqs.get(wake.firstSeq) ?? wake.seq;
                return true;
              },
            );
          }
          row.value = JSON.stringify(state);
        }
        if (table === "message_progress" && !empty) row.seq = seqs.get(row.seq);
        // The strong-mood and closing guards compare evidence seqs against
        // this boundary.
        if ((table === "moods" || table === "person_items") && !empty) {
          const value = JSON.parse(row.value);
          if (value.sinceSeq !== undefined)
            value.sinceSeq = remapBoundary(value.sinceSeq);
          row.value = JSON.stringify(value);
        }
        if (table === "intentions" && !empty) {
          const value = JSON.parse(row.value);
          for (const key of ["handoffSeq", "createdAfterSeq"])
            if (value[key] !== undefined)
              value[key] = remapBoundary(value[key]);
          row.value = JSON.stringify(value);
        }
        if (
          table === "world_intentions" ||
          table === "world_intention_revisions"
        ) {
          const intention = validateRestoredWorldIntention(
            row.id,
            JSON.parse(row.value),
          );
          if (
            table === "world_intention_revisions" &&
            row.revision !== intention.revision
          )
            throw Error("EXPORT_INTEGRITY_FAILED");
        }
        if (table === "creative_intentions")
          validateRestoredCreativeIntention(
            memory,
            row.id,
            JSON.parse(row.value),
          );
        if (table === "cognition_evidence") {
          row.source_revision ??= 0;
          if (
            !Number.isSafeInteger(row.source_revision) ||
            row.source_revision < 0 ||
            (row.source_type !== "diary" && row.source_revision !== 0)
          )
            throw Error("EXPORT_INTEGRITY_FAILED");
        }
        if (table === "cognition_influences") {
          // A portable edge cannot adopt a diary or request belonging to another role.
          const target =
            row.record_type === "diary"
              ? memory.db
                  .prepare(
                    "SELECT 1 FROM diaries d JOIN diary_revisions r ON d.id=r.id WHERE d.agent_id=? AND r.id=? AND r.revision=?",
                  )
                  .get(memory.agentId, row.record_id, row.record_revision)
              : row.record_type === "delivery" &&
                row.record_revision === 0 &&
                memory.db
                  .prepare(
                    "SELECT 1 FROM deliveries WHERE agent_id=? AND request_id=?",
                  )
                  .get(memory.agentId, row.record_id);
          if (!target) throw Error("EXPORT_INTEGRITY_FAILED");
        }
        if (table === "dream_checkpoints") {
          if (row.source_partition === "events") {
            row.last_event_seq = remapBoundary(row.last_event_seq);
          } else if (
            row.source_partition === "diaries" ||
            row.source_partition === "corrections"
          ) {
            const positions =
              row.source_partition === "diaries"
                ? dreamSeqs.diaries
                : dreamSeqs.corrections;
            const mapped = positions[row.last_event_seq];
            if (
              row.last_cursor_token !== DREAM_PORTABLE_CURSOR ||
              mapped === undefined
            )
              throw Error("EXPORT_INTEGRITY_FAILED");
            row.last_event_seq = mapped;
            row.last_cursor_token = null;
          } else if (row.source_partition === "board") {
            // Board encounters belong to the destination's shared board.
            row.last_event_seq = 0;
          } else throw Error("EXPORT_INTEGRITY_FAILED");
        }
        if (
          table === "dream_runs" &&
          ["RUNNING", "VALIDATING"].includes(row.status)
        ) {
          row.status = "FAILED";
          row.error_code = "DREAM_INTERRUPTED";
          row.finished_at = new Date().toISOString();
        }
        const fields =
          table === "events" && !empty ? cols.filter((c) => c !== "seq") : cols;
        const result = memory.db
          .prepare(
            `INSERT INTO ${table}(${fields.join(",")}) VALUES(${fields.map(() => "?").join(",")})`,
          )
          .run(...fields.map((c) => row[c] ?? null));
        if (table === "diary_revisions")
          dreamSeqs.diaries.push(Number(result.lastInsertRowid));
        if (table === "memory_corrections")
          dreamSeqs.corrections.push(Number(result.lastInsertRowid));
        if (table === "events")
          seqs.set(row.seq, Number(result.lastInsertRowid));
      }
    }
    reconcileDreamPurges(memory);
    if (
      memory.db
        .prepare(
          `SELECT 1 FROM qq_draft_items i
      JOIN qq_drafts g ON g.id=i.draft_id
      JOIN deliveries d ON d.agent_id=i.agent_id AND d.request_id=i.delivery_request_id
      LEFT JOIN events a ON a.agent_id=i.agent_id AND a.dedupe='send:'||i.delivery_request_id||':pending'
      WHERE i.agent_id=? AND (d.conversation<>g.conversation OR a.id IS NULL
        OR a.connection_id<>g.connection_id OR a.conversation<>g.conversation OR a.sender_id IS NOT g.account_id
        OR a.kind<>'message.send-attempt' OR a.direction<>'out'
        OR json_extract(a.payload,'$.requestId') IS NOT i.delivery_request_id
        OR (i.confirmation IS NOT NULL AND (d.status<>'sent' OR NOT json_valid(i.confirmation)
          OR coalesce(json_type(i.confirmation,'$.action'),'') NOT IN ('true','false')
          OR json_type(i.confirmation,'$.messageNamespace') IS NOT 'text')))
      LIMIT 1`,
        )
        .get(memory.agentId)
    )
      throw Error("QQ_DRAFT_DELIVERY_MISMATCH");
    if (
      memory.db
        .prepare(
          `SELECT g.id FROM qq_drafts g LEFT JOIN qq_draft_items i ON i.draft_id=g.id
      WHERE g.agent_id=? GROUP BY g.id
      HAVING count(i.position)<1 OR count(i.position)>10
        OR min(i.position)<>0 OR max(i.position)<>count(i.position)-1 LIMIT 1`,
        )
        .get(memory.agentId)
    )
      throw Error("QQ_DRAFT_INVALID");
    const drafts = new QQDraftStore(memory.store);
    for (const item of memory.db
      .prepare(
        `SELECT delivery_request_id,archive_record_id
      FROM qq_draft_items WHERE agent_id=? AND archive_record_id IS NOT NULL`,
      )
      .all(memory.agentId))
      drafts.verifyArchive(
        memory.agentId,
        item.delivery_request_id,
        item.archive_record_id,
      );
    validateRestoredAliases(memory);
    validateRestoredObservations(memory);
    if (archivedScopes)
      preserveArchivedInputGaps(memory.db, data, archivedScopes);
    // The manifest detects corruption. It does not authenticate input dispositions
    // or a history floor. Rebuild the candidates from the restored events and
    // require an explicit local baseline selection before activating a floor.
    migrateInputBaselines(memory.db, memory.agentId, "import");
  });
}

/** @param {any} data */
function validateArchivedInputScopes(data) {
  if (data.version !== 3) return;
  /** @type {Map<string, [string, string, string, string, string]>} */
  const scopes = new Map();
  for (const row of data.tables.input_scopes) {
    let scope;
    try {
      scope = JSON.parse(row.scope);
    } catch {
      throw Error("EXPORT_INTEGRITY_FAILED");
    }
    if (
      !Array.isArray(scope) ||
      scope.length !== 5 ||
      scope.some((value) => typeof value !== "string" || !value) ||
      scope[0] !== data.agentId ||
      scope[3] !== row.conversation ||
      row.agent_id !== data.agentId ||
      JSON.stringify(scope) !== row.scope ||
      scopes.has(row.scope)
    )
      throw Error("EXPORT_INTEGRITY_FAILED");
    scopes.set(row.scope, [scope[0], scope[1], scope[2], scope[3], scope[4]]);
  }
  for (const row of data.tables.input_versions)
    if (row.agent_id !== data.agentId || !scopes.has(row.scope))
      throw Error("EXPORT_INTEGRITY_FAILED");
  for (const row of data.tables.input_legacy_scopes)
    if (row.agent_id !== data.agentId) throw Error("EXPORT_INTEGRITY_FAILED");
  return scopes;
}

/** @param {import("node:sqlite").DatabaseSync} db @param {any} data @param {Map<string, [string, string, string, string, string]>} scopes */
function preserveArchivedInputGaps(db, data, scopes) {
  const event = db.prepare("SELECT * FROM events WHERE id=? AND agent_id=?");
  const gap = db.prepare(`
    INSERT INTO message_progress VALUES(?,?,?,1)
    ON CONFLICT(agent_id,conversation,seq) DO UPDATE SET summary_only=1
  `);
  for (const version of data.tables.input_versions) {
    if (version.current !== 1) continue;
    const scope = scopes.get(version.scope);
    const row = /** @type {import("./input-state.mjs").EventRow|undefined} */ (
      event.get(version.id, data.agentId)
    );
    if (!row || !scope || !inputBelongsToScope(row, scope, db)) continue;
    // Only conservative holds travel. Account/version mismatches and
    // altered projections never inherit closed or processed dispositions.
    if (
      version.legacy_gap === 1 ||
      version.original === 0 ||
      (!version.processed && !version.legacy_processed) ||
      (!version.legacy_closed && version.reviewed_deliveries === "[]") ||
      semanticInputVersion(row) !== version.version
    )
      gap.run(data.agentId, row.conversation, row.seq);
  }
}

/** @param {any} memory @param {any} data @param {boolean} required */
function validateRestoredBoardEvidence(memory, data, required) {
  const refs = (data.tables.cognition_evidence ?? []).filter(
    (/** @type {any} */ row) => row.source_type === "board",
  );
  if (data.boardWorldId === undefined && !refs.length) return;
  const evidence = worldEvidenceConnection(memory.db);
  if (!evidence) {
    // Explicit detached imports still use the original provenance redaction.
    // The official CLI always requests a verifiable world for board archives.
    if (required) throw Error("EXPORT_WORLD_EVIDENCE_MISSING");
    return;
  }
  if (data.boardWorldId !== undefined && evidence.worldId !== data.boardWorldId)
    throw Error("EXPORT_WORLD_MISMATCH");
  const exists = memory.db.prepare(
    "SELECT 1 FROM gaia_evidence.habitat_board_entries WHERE id=?",
  );
  if (
    refs.some(
      (/** @type {any} */ row) =>
        !exists.get(boardEvidenceEntryId(row.source_id)),
    )
  )
    throw Error("EXPORT_WORLD_EVIDENCE_MISSING");
  // Availability to this role is checked by the usual provenance repair.
  // A known withdrawn or inaccessible entry cannot restore its derivatives.
}
