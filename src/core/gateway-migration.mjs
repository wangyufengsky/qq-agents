import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import {
  baselineRequired,
  confirmInputBaseline,
  inputBelongsToScope,
  semanticInputVersion,
} from "../memory/input-state.mjs";
import { allowed, allowedGroups } from "./policy.mjs";

const digest = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function gatewayChange(before, after) {
  const changes = before.connections.flatMap((from) => {
    const to = after.connections.find((c) => c.id === from.id);
    if (!to || (from.gateway === "milky") === (to.gateway === "milky"))
      return [];
    return [{ from, to }];
  });
  if (!changes.length) return null;
  const [{ from, to }] = changes;
  // This special drain is deliberately narrower than an ordinary config edit.
  // It may never preserve a grant across a user, role, backend or policy change.
  if (
    changes.length !== 1 ||
    from.accountId !== to.accountId ||
    from.enabled !== to.enabled ||
    from.messageIdNamespace === to.messageIdNamespace ||
    !isDeepStrictEqual(
      {
        ...before,
        connections: before.connections.map((c) => (c === from ? to : c)),
      },
      after,
    )
  )
    throw Error("QQ_GATEWAY_CHANGE_INVALID");
  return {
    from,
    to,
    agents: before.agents.filter((a) => a.connectionId === from.id),
  };
}

function inventory(db, agentId, connection, conversation) {
  const scope = [
    agentId,
    connection.id,
    connection.accountId,
    conversation,
    connection.messageIdNamespace,
  ];
  const key = JSON.stringify(scope);
  const state = db.prepare("SELECT * FROM input_scopes WHERE scope=?").get(key);
  const legacy = db
    .prepare(
      "SELECT * FROM input_legacy_scopes WHERE agent_id=? AND conversation=?",
    )
    .get(agentId, conversation);
  const facts = db
    .prepare(
      `SELECT count(*) AS total,coalesce(max(seq),0) AS lastSeq
    FROM events WHERE agent_id=? AND connection_id=? AND conversation=? AND origin='live'
    AND coalesce(json_extract(payload,'$.messageNamespace'),json_extract(payload,'$.referenceNamespace'),'onebot')=?`,
    )
    .get(agentId, connection.id, conversation, connection.messageIdNamespace);
  const versions = db
    .prepare(
      `SELECT count(*) AS total,
    count(*) FILTER(WHERE current=1 AND legacy_gap=1) AS gaps,
    count(*) FILTER(WHERE current=1 AND processed=0 AND legacy_processed=0) AS unprocessed
    FROM input_versions WHERE scope=?`,
    )
    .get(key);
  return {
    scope,
    needsConfirmation: baselineRequired(db, key, legacy),
    originalBinding: legacy?.confirmed_scope === key,
    facts,
    versions,
    processedThrough:
      state?.processed_through ??
      (legacy?.confirmed_scope === key ? legacy.processed_through : 0),
    closedThrough:
      state?.closed_through ??
      (legacy?.confirmed_scope === key ? legacy.closed_through : 0),
    evidence: digest([legacy, state]),
  };
}

function pending(db, agentId, connection, conversation) {
  const args = [agentId, connection.id, connection.accountId, conversation];
  const drafts = db
    .prepare(
      `SELECT DISTINCT g.id,g.revision FROM qq_drafts g JOIN qq_draft_items i ON g.id=i.draft_id
    LEFT JOIN deliveries d ON d.agent_id=i.agent_id AND d.request_id=i.delivery_request_id
    WHERE g.agent_id=? AND g.connection_id=? AND g.account_id=? AND g.conversation=? AND
    ((i.delivery_request_id IS NOT NULL AND (d.status IS NULL OR d.status IN ('pending','unknown')))
    OR (i.delivery_request_id IS NULL AND i.abandoned=0 AND g.imported=0 AND g.expires_at>?))
    ORDER BY g.id`,
    )
    .all(...args, Date.now());
  const ledger = db
    .prepare(
      `SELECT d.request_id,d.status FROM deliveries d
    JOIN events e ON e.agent_id=d.agent_id AND e.dedupe='send:'||d.request_id||':pending'
    WHERE e.agent_id=? AND e.connection_id=? AND e.sender_id=? AND e.conversation=?
    AND d.conversation=e.conversation AND d.status IN ('pending','unknown') ORDER BY d.request_id`,
    )
    .all(...args);
  const state = JSON.parse(
    db
      .prepare("SELECT value FROM runtime WHERE agent_id=? AND conversation=?")
      .get(agentId, conversation)?.value ?? "{}",
  );
  const wakes = state.pendingWakes?.length || Number(!!state.pendingWake);
  return {
    openDrafts: drafts.length,
    unknownDeliveries: ledger.filter((d) => d.status === "unknown").length,
    inFlight: ledger.filter((d) => d.status === "pending").length,
    pendingWakes: wakes,
    outstandingDigest: digest([
      drafts,
      ledger,
      state.pendingWakes,
      state.pendingWake,
    ]),
  };
}

// A legacy gap records summary-only presentation at upgrade time, even if
// later processing succeeded. Review the actual version without clearing it.
function inspectSourceGaps(db, source) {
  const rows = db
    .prepare(
      `SELECT e.*, v.version AS input_version, v.processed, v.no_reply_turn, v.reviewed_deliveries
    FROM input_versions v
    JOIN events e ON e.id=v.id AND e.seq=v.seq
    JOIN input_legacy_refs l ON l.id=e.id AND l.version=v.version
    WHERE v.scope=? AND v.current=1 AND v.legacy_gap=1 AND v.original=1
    ORDER BY v.seq`,
    )
    .all(JSON.stringify(source.scope));
  if (
    !rows.length ||
    rows.length !== source.versions.gaps ||
    rows.some(
      (r) =>
        !inputBelongsToScope(r, source.scope, db) ||
        semanticInputVersion(r) !== r.input_version,
    )
  )
    return;
  return rows.map((r) => ({
    seq: r.seq,
    processed: !!r.processed,
    evidence: digest([
      source.scope,
      r.id,
      r.input_version,
      r.processed,
      r.no_reply_turn,
      r.reviewed_deliveries,
    ]),
  }));
}

export function gatewayPreview(
  db,
  before,
  after,
  generation,
  { reviewGaps = false } = {},
) {
  const change = gatewayChange(before, after);
  if (!change) throw Error("QQ_GATEWAY_CHANGE_INVALID");
  const { from, to, agents } = change;
  const scopes = [];
  for (const agent of agents) {
    const existing = db
      .prepare(
        `SELECT conversation FROM input_legacy_scopes WHERE agent_id=?
      UNION SELECT conversation FROM input_scopes WHERE agent_id=?
      UNION SELECT DISTINCT conversation FROM events WHERE agent_id=? AND connection_id=?
      UNION SELECT conversation FROM runtime WHERE agent_id=?`,
      )
      .all(agent.id, agent.id, agent.id, from.id, agent.id);
    const chats = new Set([
      ...existing.map((e) => e.conversation),
      ...allowedGroups(agent, before).map((id) => "group:" + id),
      ...agent.allow.users.map((id) => "private:" + id),
    ]);
    for (const conversation of [...chats].sort()) {
      if (!/^(private|group):\d+$/.test(conversation)) continue;
      const source = inventory(db, agent.id, from, conversation);
      const target = inventory(db, agent.id, to, conversation);
      const enabled = allowed(agent, conversation, before);
      const pendingWork = pending(db, agent.id, from, conversation);
      const required = enabled && target.needsConfirmation;
      const eligible =
        required &&
        to.gateway === "milky" &&
        !source.needsConfirmation &&
        source.originalBinding &&
        !target.facts.total &&
        !target.versions.total &&
        !target.closedThrough &&
        !target.processedThrough;
      const sourceGaps =
        reviewGaps && eligible && source.versions.gaps
          ? inspectSourceGaps(db, source)
          : undefined;
      scopes.push({
        agentId: agent.id,
        conversation,
        enabled,
        scope: target.scope,
        source,
        target,
        ...pendingWork,
        needsConfirmation: required,
        canPrepareEmpty: eligible && !source.versions.gaps,
        ...(sourceGaps && { sourceGaps }),
        requiresFriendCheck:
          enabled &&
          to.gateway === "milky" &&
          conversation.startsWith("private:"),
      });
    }
  }
  const plan = {
    version: 2,
    kind: "gateway-change",
    ...(generation && { generation }),
    connectionId: from.id,
    from: from.gateway,
    to: to.gateway,
    configDigest: digest([before, after]),
    scopes,
  };
  return { ...plan, digest: digest(plan) };
}

// Offline, operator-selected, zero-floor only. A live check, a configuration
// save and the first incoming event are never sufficient to approve a scope.
export function prepareGatewayChange(db, plan, manifest, approval) {
  if (!db.isTransaction) throw Error("INPUT_BASELINE_TRANSACTION_REQUIRED");
  if (
    !isDeepStrictEqual(JSON.parse(JSON.stringify(plan)), manifest) ||
    manifest.digest !== approval.manifestDigest
  )
    throw Error("INPUT_BASELINE_STALE");
  const required = plan.scopes.filter((row) => row.needsConfirmation);
  if (
    !Array.isArray(approval.choices) ||
    approval.choices.length !== required.length ||
    plan.scopes.some((row) => row.inFlight)
  )
    throw Error("INPUT_BASELINE_SELECTION_REQUIRED");
  for (const row of required) {
    const choice = approval.choices.find((item) =>
      isDeepStrictEqual(item.scope, row.scope),
    );
    if (
      (!row.canPrepareEmpty && !row.sourceGaps) ||
      !isDeepStrictEqual(choice?.preserveSourceGaps, row.sourceGaps) ||
      choice?.closedThrough !== 0 ||
      typeof choice.reason !== "string" ||
      !choice.reason.trim()
    )
      throw Error("INPUT_BASELINE_CHOICE_INVALID");
    const legacy = db
      .prepare(
        "SELECT historical_through FROM input_legacy_scopes WHERE agent_id=? AND conversation=?",
      )
      .get(row.agentId, row.conversation);
    if (!legacy) throw Error("INPUT_BASELINE_CHANGED");
    confirmInputBaseline(db, JSON.stringify(row.scope), {
      historicalThrough: legacy.historical_through,
      closedThrough: 0,
      manifestDigest: plan.digest,
    });
    // Index construction can consume pending changes. A different source
    // version after that refresh needs a fresh review, never a partial commit.
    if (
      row.sourceGaps &&
      !isDeepStrictEqual(row.sourceGaps, inspectSourceGaps(db, row.source))
    )
      throw Error("INPUT_BASELINE_STALE");
  }
  return {
    applied: required.length,
    manifestDigest: plan.digest,
    configurationChanged: false,
  };
}
