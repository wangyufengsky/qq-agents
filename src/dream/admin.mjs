// @ts-check
import { cognitionInfluences, influencePage } from "./influence.mjs";
import { z } from "zod";
import { prepared } from "../core/recall-boundary.mjs";
import { dreamAgentProfile } from "../core/functional-agents.mjs";
import { dreamDaily, dreamLag, dreamPaused } from "./scheduler.mjs";
import {
  visibleCognitionEvidence,
  deleteCognition,
  cognitionHistoryPage,
  rollbackCognition,
} from "./store.mjs";
import { dreamSources, allDreamSources } from "./source-filter.mjs";
import { cognitionEvidenceLineage } from "./lineage.mjs";
import { category, scopeId } from "./validator.mjs";

const roleId = z.string().min(1);
const version = z.number().int().min(1);
const evidenceRootQuery = z.object({
  id: roleId,
  version: z.coerce.number().int().min(1),
  revision: z.coerce.number().int().min(1).optional(),
});
const queryOptions = z.strictObject({
  category: category.optional(),
  scopeId: scopeId.optional(),
  status: z.enum(["active", "archived", "disputed"]).optional(),
  query: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

/** @param {ReturnType<typeof dreamAgentProfile>} profile */
function overviewProfile(profile) {
  return {
    enabled: Boolean(profile),
    backendId: profile?.backend.id ?? null,
    model: profile?.definition.model ?? null,
    dedicated: profile?.backend.functionalAgentOnly === true,
  };
}

/** @param {any} memory @param {any} ref */
function evidenceContext(memory, ref) {
  const { db, agentId } = memory;
  let title, metadata;
  if (ref.source_type === "diary" && ref.source_revision) {
    const row = prepared(
      db,
      `SELECT r.title,r.metadata FROM diary_revisions r JOIN diaries d ON d.id=r.id
      WHERE d.agent_id=? AND r.id=? AND r.revision=?`,
    ).get(agentId, ref.source_id, ref.source_revision);
    if (row) {
      title = row.title;
      metadata = JSON.parse(String(row.metadata));
    }
  } else if (ref.source_type === "event") {
    const row = prepared(
      db,
      "SELECT payload FROM events WHERE agent_id=? AND id=? AND kind IN ('subject.log','message.sent')",
    ).get(agentId, ref.source_id);
    if (row) {
      const payload = JSON.parse(String(row.payload));
      metadata = {
        moodId: payload.moodId,
        people: payload.personCard?.personId
          ? [payload.personCard.personId]
          : [],
      };
    }
  }
  const moodRow =
    metadata?.moodId &&
    prepared(db, "SELECT value FROM moods WHERE agent_id=? AND id=?").get(
      agentId,
      metadata.moodId,
    );
  const mood = moodRow && JSON.parse(String(moodRow.value));
  return {
    ...ref,
    ...(title && { title }),
    ...(metadata?.people && { people: metadata.people }),
    ...(mood?.action === "set" && {
      mood: { mood: mood.mood, intensity: mood.intensity, reason: mood.reason },
    }),
  };
}

const conflicts = new Set([
  "DREAM_DISABLED",
  "DREAM_ALREADY_RUNNING",
  "DREAM_BUDGET_EXCEEDED",
  "DREAM_MODE_MISMATCH",
  "DREAM_VERSION_CONFLICT",
  "DREAM_DUPLICATE_SUBJECT_KEY",
  "DREAM_ROLLBACK_FAILED",
  "ISOLATED_MODE",
  "GLOBAL_PAUSED",
  "AGENT_PAUSED",
]);

/** @param {any} runtime @param {string|undefined} method @param {URL} url @param {(limit:number)=>Promise<unknown>} readBody */
export async function dreamAdmin(runtime, method, url, readBody) {
  const params = Object.fromEntries(url.searchParams),
    path = url.pathname;
  const db = runtime.memory.db;
  const send = (/** @type {unknown} */ result, status = 200) => ({
    result,
    status,
  });
  const agentFromQuery = () => runtime.agent(roleId.parse(params.agentId));
  const revisionPath =
    /^\/api\/dreams\/cognitions\/([a-z0-9-]+)\/(revisions|rollback|evidence-root|influences)$/.exec(
      path,
    );
  const deletePath = /^\/api\/dreams\/cognitions\/([a-z0-9-]+)$/.exec(path);
  const sourceReader = (/** @type {string} */ agentId) =>
    dreamSources(runtime, { agentId, conversation: "@dream" }, allDreamSources);
  try {
    if (method === "GET" && path === "/api/dreams/overview") {
      const agent = agentFromQuery();
      const cognitive = overviewProfile(
        dreamAgentProfile(agent, runtime.config),
      );
      const imaginative = overviewProfile(
        dreamAgentProfile(agent, runtime.config, "dream-imaginative"),
      );
      const daily = dreamDaily(runtime, agent);
      return send({
        ...(cognitive.enabled ? cognitive : imaginative),
        cognitive: { ...cognitive, timeoutMs: agent.dream.cognitive.timeoutMs },
        imaginative: {
          ...imaginative,
          timeoutMs: agent.dream.imaginative.timeoutMs,
          used: daily.imaginativeUsed,
          limit: agent.dream.imaginative.dailyMax,
        },
        paused: dreamPaused(runtime, agent),
        mode: runtime.config.mode,
        globalPaused: runtime.config.globalPaused,
        rolePaused: agent.paused,
        used: daily.used,
        limit: agent.dream.budget.maxRunsPerDay,
        lag: await dreamLag(runtime, agent.id),
        busy: runtime.dreams.busy(agent.id),
      });
    }
    if (method === "GET" && path === "/api/dreams/cognitions") {
      const agent = agentFromQuery();
      const { agentId: _ignored, ...query } = params;
      const filters = queryOptions.parse(query);
      return send(cognitionHistoryPage(db, agent.id, filters));
    }
    if (method === "GET" && path === "/api/dreams/board-entry") {
      const agent = agentFromQuery();
      const source = dreamSources(
        runtime,
        { agentId: agent.id, conversation: "@dream" },
        allDreamSources,
      ).read(roleId.parse(params.id));
      if (!source?.board) return send({ error: "RECORD_NOT_FOUND" }, 404);
      return send({
        ...source.board,
        kind: source.kind,
        body: source.text,
        time: source.time,
      });
    }
    if (method === "GET" && path === "/api/dreams/correction") {
      const agent = agentFromQuery();
      return send(
        runtime.memory.bind(agent.id).corrections.get(roleId.parse(params.id)),
      );
    }
    if (method === "GET" && path === "/api/dreams/runs") {
      const agent = agentFromQuery();
      return send({
        items: prepared(
          db,
          "SELECT * FROM dream_runs WHERE agent_id=? ORDER BY created_at DESC,rowid DESC LIMIT 20",
        ).all(agent.id),
      });
    }
    if (method === "GET" && path === "/api/dreams/stories") {
      const agent = agentFromQuery();
      return send({
        items: prepared(
          db,
          "SELECT * FROM imaginative_dreams WHERE agent_id=? ORDER BY created_at DESC,dream_id LIMIT 20",
        ).all(agent.id),
      });
    }
    if (method === "GET" && revisionPath?.[2] === "evidence-root") {
      const agent = agentFromQuery();
      const target = evidenceRootQuery.parse(params);
      const evidence =
        /** @type {{source_id:string,source_type:string,source_revision:number}[]} */ (
          prepared(
            db,
            `SELECT e.source_id,e.source_type,e.source_revision FROM cognition_evidence e
          JOIN cognition_revisions r ON r.agent_id=e.agent_id AND r.cognition_id=e.cognition_id
            AND r.version=e.cognition_version
          WHERE e.agent_id=? AND e.cognition_id=? AND e.cognition_version=? AND r.after_json!='null'
          ORDER BY e.source_id,e.source_revision`,
          ).all(agent.id, revisionPath[1], target.version)
        );
      const reader = sourceReader(agent.id);
      const { groups, mixed, partial } = cognitionEvidenceLineage(
        reader,
        evidence,
      );
      const root = [
        ...groups.map(({ root }) => root),
        ...mixed.flatMap(({ roots }) => roots),
        ...partial.flatMap(({ roots }) => roots),
      ].find(
        ({ id, revision }) => id === target.id && revision === target.revision,
      );
      if (!root) return send({ error: "RECORD_NOT_FOUND" }, 404);
      const source = reader.read(root.id, root.revision);
      if (!source || source.type !== root.type)
        return send({ error: "RECORD_NOT_FOUND" }, 404);
      return send({
        type: source.type,
        time: source.time,
        text: source.text,
        title: source.board?.title,
      });
    }
    if (method === "GET" && revisionPath?.[2] === "influences") {
      const agent = agentFromQuery();
      const query = z
        .object({
          version: z.coerce.number().int().positive(),
          limit: z.coerce.number().int().min(1).max(40).default(20),
          cursor: z.string().uuid().optional(),
        })
        .parse(params);
      const revision = prepared(
        db,
        "SELECT after_json FROM cognition_revisions WHERE agent_id=? AND cognition_id=? AND version=?",
      ).get(agent.id, revisionPath[1], query.version);
      const snapshot = revision && JSON.parse(String(revision.after_json));
      const reader = sourceReader(agent.id);
      if (!snapshot || !visibleCognitionEvidence(db, snapshot, reader.read))
        return send({ error: "RECORD_NOT_FOUND" }, 404);
      const page = influencePage(
        runtime.memory.bind(agent.id),
        snapshot,
        () => sourceReader(agent.id),
        query.limit,
        query.cursor,
      );
      return send(page, page.pending ? 202 : 200);
    }
    if (method === "GET" && revisionPath?.[2] === "revisions") {
      const agent = agentFromQuery(),
        id = revisionPath[1];
      const cognition = prepared(
        db,
        "SELECT * FROM cognitions WHERE agent_id=? AND id=?",
      ).get(agent.id, id);
      if (!cognition) return send({ error: "RECORD_NOT_FOUND" }, 404);
      const rows = /** @type {{after_json:string,version:number}[]} */ (
        prepared(
          db,
          "SELECT * FROM cognition_revisions WHERE agent_id=? AND cognition_id=? ORDER BY version DESC",
        ).all(agent.id, id)
      );
      const evidence =
        /** @type {{source_type:string,source_id:string,source_revision:number,cognition_version:number}[]} */ (
          prepared(
            db,
            "SELECT * FROM cognition_evidence WHERE agent_id=? AND cognition_id=? ORDER BY cognition_version DESC,source_id",
          ).all(agent.id, id)
        );
      const links = prepared(
        db,
        "SELECT * FROM cognition_links WHERE agent_id=? AND (from_id=? OR to_id=?) ORDER BY created_at DESC",
      ).all(agent.id, id, id);
      const memory = runtime.memory.bind(agent.id);
      const reader = sourceReader(agent.id);
      const evidenceByVersion = new Map();
      for (const ref of evidence) {
        const refs = evidenceByVersion.get(ref.cognition_version);
        if (refs) refs.push(ref);
        else evidenceByVersion.set(ref.cognition_version, [ref]);
      }
      const items = rows.map((row) => {
        const snapshot = JSON.parse(String(row.after_json));
        const personId = /^user:(\d+):/.exec(snapshot?.subject_key)?.[1];
        return {
          ...row,
          ...(personId && { personId }),
          influences:
            params.influencePreview !== "0" &&
            snapshot &&
            visibleCognitionEvidence(db, snapshot, reader.read)
              ? cognitionInfluences(memory, snapshot, reader)
              : [],
          evidenceLineage: cognitionEvidenceLineage(
            reader,
            evidenceByVersion.get(row.version) ?? [],
          ),
        };
      });
      const sources = evidence.map((ref) => {
        if (ref.source_type !== "board") return evidenceContext(memory, ref);
        const row =
          runtime.config.board.enabled &&
          prepared(
            db,
            "SELECT title,post_id FROM world_board_evidence WHERE agent_id=? AND id=?",
          ).get(agent.id, ref.source_id);
        return {
          ...ref,
          available: !!row,
          ...(row && {
            title: row.title,
            kind: row.post_id ? "comment" : "post",
          }),
        };
      });
      const people = [
        ...new Set(
          [
            ...items.map((row) => row.personId),
            ...sources.flatMap((ref) => ref.people ?? []),
          ].filter(Boolean),
        ),
      ].map((id) => {
        const card = memory.identity.personCard(id);
        return { id, label: card?.call || id, hasCard: !!card };
      });
      return send({ cognition, items, evidence: sources, links, people });
    }
    if (method === "POST" && revisionPath?.[2] === "rollback") {
      const input = z
        .strictObject({ agentId: roleId, version, expectedVersion: version })
        .parse(await readBody(8192));
      return send(
        rollbackCognition(
          runtime,
          runtime.agent(input.agentId).id,
          revisionPath[1],
          input,
        ),
      );
    }
    if (method === "DELETE" && deletePath) {
      const input = z
        .strictObject({ agentId: roleId, expectedVersion: version })
        .parse(await readBody(8192));
      return send(
        deleteCognition(
          runtime,
          runtime.agent(input.agentId).id,
          deletePath[1],
          input.expectedVersion,
        ),
      );
    }
    if (method === "POST" && path === "/api/dreams/pause") {
      const input = z
        .strictObject({ agentId: roleId, paused: z.boolean() })
        .parse(await readBody(8192));
      const memory = runtime.memory.bind(runtime.agent(input.agentId).id);
      memory.setState("@dream", {
        ...memory.state("@dream"),
        paused: input.paused,
      });
      if (input.paused) runtime.dreams.pause(input.agentId);
      return send({ paused: input.paused });
    }
    if (method === "POST" && path === "/api/dreams/trigger") {
      const { agentId, mode } = z
        .strictObject({
          agentId: roleId,
          mode: z.enum(["nap", "deep", "long", "imaginative"]),
        })
        .parse(await readBody(8192));
      return send(runtime.dreams.trigger(agentId, mode), 202);
    }
    return send({ error: "NOT_FOUND" }, 404);
  } catch (error) {
    if (error instanceof Error && error.message === "INVALID_CURSOR")
      return send({ error: "INVALID_CURSOR" }, 400);
    if (error instanceof Error && conflicts.has(error.message))
      return send({ error: error.message }, 409);
    throw error;
  }
}
