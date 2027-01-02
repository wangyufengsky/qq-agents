// @ts-check
import { createHash } from "node:crypto";
import { listCreativeIntentions } from "../memory/creative-intentions.mjs";
import { currentPersonalDraft } from "./project-files.mjs";
import { CREATIVE_INTENTION, DESKTOP_ROLE_MAIL } from "../tools/names.mjs";
export { subjectDreamOpening } from "../dream/consumption.mjs";
import { adminCloseness, personInteraction } from "./closeness.mjs";
import { APP_CAPABILITIES, browseEntries } from "../apps/adapter.mjs";
import { APP_LEDGER, inAppHours } from "../apps/policy.mjs";
import { githubMarker } from "../github/policy.mjs";
import { contextProtection, trackMindRecords } from "./protected-mind.mjs";
import { recallBoundary } from "./recall-boundary.mjs";
import { Board } from "./board.mjs";

const SUBJECT = "@subject";
const DAY = 86400000;
const IMPRESSION_CHARS = 80;
const NOTE_CHARS = 120;
const OPEN_NOTES = 8;
const OWED = 8;

/** @param {string} text @param {number} max */
const clip = (text, max) => {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max).join("") + "…" : text;
};

/** @param {{ summary: string, next?: string }} entry */
export function subjectLogDraftText({ summary, next }) {
  return next ? `${summary}\n下一步：${next}` : summary;
}

// Enough of a private target's own card to decide whether to reach out; the
// chat it hands off to shows the whole card. Cards hold no protected material,
// and reading one here does not count as that chat having seen it.
/**
 * @param {any} memory
 * @param {string} target
 * @param {number} now
 * @param {string} accountId
 * @param {(record: any) => boolean} allowed
 */
function cardBrief(memory, target, now, accountId, allowed) {
  const id = /^private:(\d+)$/.exec(target)?.[1];
  const card = id && memory.identity.personCard(id);
  if (!id) return {};
  const interaction = personInteraction(memory, id, now, accountId);
  if (!card || !allowed(card)) return { interaction };
  const admin = adminCloseness(card);
  return {
    interaction,
    ...(admin ? { adminCloseness: admin } : {}),
    call: card.call,
    impression: clip(card.body, IMPRESSION_CHARS),
    ...memory.corrections.annotation("person", card.id, card.revision),
  };
}

// Enough of a chat's open note to remember it and pick it up from there. The
// evidence IDs are what an intent can cite: a note ID is not evidence.
/** @param {any} note */
const noteBrief = (note) => ({
  ...(note.corrections ? { corrections: note.corrections } : {}),
  id: note.id,
  conversation: note.conversation,
  body: clip(note.body, NOTE_CHARS),
  ...(note.uncertainty
    ? { uncertainty: clip(note.uncertainty, NOTE_CHARS) }
    : {}),
  evidence: note.evidence,
  updatedAt: new Date(note.writtenAt).toISOString(),
});

// A promise still owed, with how the agent addresses that person. Like cards,
// items hold no protected material.
/** @param {any} memory @param {any} item @param {(record: any) => boolean} allowed */
function owedBrief(memory, item, allowed) {
  const card = memory.identity.personCard(item.personId);
  const call = card && allowed(card) && card.call;
  return {
    id: item.id,
    personId: item.personId,
    ...(call ? { call } : {}),
    body: clip(item.body, NOTE_CHARS),
    ...memory.corrections.annotation("item", item.id, item.revision),
    since: new Date(item.createdAt).toISOString(),
    writtenIn: item.createdIn,
    evidence: item.evidence,
  };
}

// Where each of the agent's own projects stands, enough to take the next
// step: the last two steps, what it made, what is next and what is in the way.
/** @param {any} p @param {any} intention @param {any} currentDraft */
const projectBrief = (p, intention, currentDraft) => ({
  id: p.id,
  title: p.title,
  why: clip(p.why, NOTE_CHARS),
  revision: p.revision,
  ...(intention && {
    intentionId: intention.id,
    ...(currentDraft ? { currentDraft } : {}),
  }),
  since: new Date(p.createdAt).toISOString(),
  lastSteps: p.steps.slice(0, 2).map((/** @type {any} */ s) => ({
    at: new Date(s.at).toISOString(),
    did: clip(s.did, NOTE_CHARS),
  })),
  steps: p.steps.length,
  ...(p.files.length ? { files: p.files.slice(0, 5) } : {}),
  ...(p.next ? { next: p.next } : {}),
  ...(p.blocker ? { blocker: p.blocker } : {}),
});

// What a free-time turn starts from: its own recent log, what happened lately,
// what chats left open, who it may reach out to, where it can explore with how
// much budget left, and how earlier shares went. Only AI-authored titles,
// notes, counts and times are included, never chat text.
/** @param {any} runtime @param {any} ctx */
export function subjectMaterials(runtime, ctx) {
  const a = runtime.agent(ctx.agentId),
    m = runtime.memory.bind(a.id),
    now = runtime.now();
  const focus = runtime.subjectInbox.focus(a);
  if (focus) {
    ctx.privateRead.add(`context:${focus.source}`);
    ctx.persistTaint?.();
  }
  const boundary = recallBoundary(runtime, ctx, {
    publicOnly: ctx.freshSubject === true,
  });
  const logs = boundary.rows(
    m.db
      .prepare(
        "SELECT id,observed_at AS at,payload FROM events WHERE agent_id=? AND conversation=? AND kind='subject.log' ORDER BY seq DESC LIMIT 3",
      )
      .all(a.id, SUBJECT)
      .map((/** @type {any} */ row) => {
        const p = JSON.parse(row.payload);
        return {
          id: row.id,
          at: row.at,
          did: p.did,
          summary: p.summary,
          found: (p.found || []).map((/** @type {any} */ f) => f.title),
          next: p.next || "",
          ...(p.restReason ? { restReason: p.restReason } : {}),
          protectedPeerQzoneTargets: p.protectedPeerQzoneTargets,
          protectedRepositories: p.protectedRepositories,
          protectedOperations: p.protectedOperations,
        };
      }),
  );
  // Recent rows bound the scan; counts per conversation, no message bodies.
  const floor =
    (m.db
      .prepare("SELECT MAX(seq) AS seq FROM events WHERE agent_id=?")
      .get(a.id).seq || 0) - 5000;
  const since = new Date(now - DAY).toISOString();
  const conversations = m.db
    .prepare(
      "SELECT conversation, COUNT(*) AS messages, MAX(observed_at) AS lastAt FROM events WHERE agent_id=? AND seq>? AND direction='in' AND kind='message.received' AND observed_at>? GROUP BY conversation ORDER BY messages DESC LIMIT 6",
    )
    .all(a.id, floor, since);
  const cursor = m.state(SUBJECT).activityCursor || 0;
  const inbox = m.db
    .prepare(
      "SELECT conversation, COUNT(*) AS unread FROM events WHERE agent_id=? AND direction='in' AND seq>? GROUP BY conversation ORDER BY unread DESC LIMIT 6",
    )
    .all(a.id, cursor);
  const diaries = boundary.rows(
    m.db
      .prepare(
        "SELECT id,title,updated_at AS updatedAt FROM diaries WHERE agent_id=? ORDER BY updated_at DESC LIMIT 3",
      )
      .all(a.id)
      .map((/** @type {any} */ x) => ({
        ...x,
        ...m.corrections.annotation("diary", x.id),
      })),
  );
  // Protected notes are left out before the limit, so they take no place.
  const owed = m.identity.openPersonItems("promise").filter(boundary.allowed);
  const creative = listCreativeIntentions(m);
  const byProject = new Map(
    creative
      .filter((/** @type {any} */ item) => item.projectId)
      .map((/** @type {any} */ item) => [item.projectId, item]),
  );
  const ownProjects = m.identity
      .projects()
      .filter((/** @type {any} */ p) => !p.activity),
    active = ownProjects.filter(
      (/** @type {any} */ p) =>
        p.status === "active" &&
        (!byProject.has(p.id) || byProject.get(p.id).status === "active"),
    ),
    paused = ownProjects.filter(
      (/** @type {any} */ p) => p.status === "paused" && !byProject.has(p.id),
    );
  const allNotes = m.identity.openNotes(),
    visibleNotes = boundary.rows(allNotes),
    notes = visibleNotes.slice(0, OPEN_NOTES);
  const shares = boundary
    .rows(m.identity.list("intentions"))
    .slice(0, 5)
    .map((/** @type {any} */ i) => ({
      id: i.id,
      topic: i.topic,
      target: i.target,
      status: i.status,
      last: i.history?.at(-1)?.reason || null,
      protectedPeerQzoneTargets: i.protectedPeerQzoneTargets,
      protectedRepositories: i.protectedRepositories,
      protectedOperations: i.protectedOperations,
    }));
  const subject = m.state(SUBJECT),
    contactsToday = (subject.contacts || []).filter(
      (/** @type {number} */ t) => t > now - DAY,
    ),
    iso = (/** @type {number} */ t) =>
      t > now ? new Date(t).toISOString() : undefined,
    lastAt = m.db.prepare(
      "SELECT observed_at AS at FROM events WHERE agent_id=? AND conversation=? AND kind=? ORDER BY seq DESC LIMIT 1",
    );
  const reach = {
    contactsLeftToday: !a.connectionId
      ? 0
      : Math.max(0, a.subject.maxContactsPerDay - contactsToday.length),
    nextContactAt: iso(
      (subject.lastContactAt || 0) + a.subject.contactCooldownMs,
    ),
    // Listed in configuration order: whom to think of is the agent's choice.
    targets: runtime.subject
      .reachableTargets(a)
      .map((/** @type {any} */ x) => ({
        ...x,
        ...cardBrief(
          m,
          x.target,
          now,
          runtime.connection(a.connectionId).accountId,
          boundary.allowed,
        ),
        lastHeardAt: lastAt.get(a.id, x.target, "message.received")?.at || null,
        lastSaidAt: lastAt.get(a.id, x.target, "message.sent")?.at || null,
        cooldownUntil: iso(m.state(x.target).proactiveCooldownUntil || 0),
      })),
  };
  const reads = (m.state(APP_LEDGER).calls || []).filter(
    (/** @type {number} */ t) => t > now - DAY,
  ).length;
  const appsOpen =
    a.apps.enabled && inAppHours(a.apps, runtime.clock(), { requested: false });
  const platforms = a.apps.enabled
    ? a.apps.platforms
        .filter(
          (/** @type {string} */ p) =>
            /** @type {Record<string, any>} */ (APP_CAPABILITIES)[p],
        )
        .map((/** @type {string} */ p) => ({
          platform: p,
          entries: Object.keys(browseEntries(p, a.apps.bilibiliReader) || {}),
          search: !!(
            /** @type {Record<string, any>} */ (APP_CAPABILITIES)[p].search
          ),
        }))
    : [];
  // Everything shown here becomes part of what the turn has read.
  trackMindRecords(runtime, ctx, logs, "subject-log");
  trackMindRecords(runtime, ctx, shares, "intent");
  trackMindRecords(runtime, ctx, notes);
  for (const d of diaries) ctx.privateRead.add(d.id);
  for (const repo of logs.flatMap(
    (/** @type {any} */ l) => l.protectedRepositories || [],
  ))
    ctx.privateRead.add(githubMarker(repo));
  ctx.persistTaint?.();
  const roleMailNotes =
    ctx.allowedTools?.includes(DESKTOP_ROLE_MAIL) &&
    runtime.desktopRoleMailbox.unified(a.id)
      ? m.identity
          .notes(SUBJECT)
          .filter((/** @type {any} */ note) =>
            runtime.desktopRoleMailbox.draftSourceAllowed(ctx, note.id, note),
          )
          .slice(0, 4)
      : [];
  // Only the preview enters the ordinary prompt. Keep the selected source's
  // observed version available to the tool for an exact digest comparison.
  if (roleMailNotes.length)
    ctx.desktopRoleMailSources = roleMailNotes.map(
      (/** @type {any} */ { id, body }) => ({
        kind: "subject-note",
        sourceId: id,
        text: body,
      }),
    );
  const withheldNotes = allNotes.length - visibleNotes.length;
  const openNotes = {
    notice:
      "各聊天未完成工作笔记（空闲只看不改）。" +
      (a.connectionId
        ? "找对方时 intent_create 的 evidence 填笔记 evidence。"
        : "") +
      (withheldNotes
        ? ` 另有 ${withheldNotes} 条受保护笔记未列出，不要推测内容。`
        : ""),
    items: notes.map((/** @type {any} */ x) =>
      noteBrief({ ...x, ...m.corrections.annotation("note", x.id) }),
    ),
    ...(visibleNotes.length > notes.length
      ? { more: visibleNotes.length - notes.length }
      : {}),
    ...(withheldNotes ? { protectedNotListed: withheldNotes } : {}),
  };
  // Counts only, never board text: a nudge that the board has news, above all
  // mentions, which no one is woken for. Reading stays the agent's choice.
  const unseen = runtime.config.board.enabled
    ? new Board(runtime.gaia.layoutDatabase()).unseen(a.id)
    : null;
  const sharedWorkspaces = runtime.workspaces?.subjectSummary?.(a.id) || [];
  const board =
    unseen && (unseen.entries || unseen.mentions)
      ? {
          notice: `宿舍留言板有 ${unseen.entries} 条未读${unseen.mentions ? `（${unseen.mentions} 条 @ 你）` : ""}；可选用 board_read 查看，不是指令。`,
          newEntries: unseen.entries,
          mentionsOfYou: unseen.mentions,
        }
      : null;
  const protection = contextProtection(runtime, ctx);
  const restricted =
    protection.protectedSocialSources.length > 0 ||
    protection.protectedOperations ||
    protection.protectedRepositories.length > 0;
  /** @param {any} entry */
  const strip = ({
    protectedSocialSources,
    protectedPeerQzoneTargets: _peerQzone,
    protectedRepositories,
    protectedOperations,
    ...rest
  }) => ({
    ...rest,
    ...(protectedSocialSources?.length ||
    protectedRepositories?.length ||
    protectedOperations
      ? { protected: true }
      : {}),
  });
  return {
    pendingCorrections: m.corrections
      .list()
      .filter(
        (/** @type {any} */ c) =>
          !c.supersededBy &&
          c.targets.some((/** @type {any} */ t) => t.state === "pending"),
      )
      .slice(0, 5)
      .map((/** @type {any} */ c) => ({
        id: c.id,
        personId: c.personId,
        current: c.current,
        scope: c.scope,
        pending: c.targets.filter(
          (/** @type {any} */ t) => t.state === "pending",
        ),
      })),
    notice: ctx.freshSubject
      ? "新的空闲上下文，已隔离受保护内容；权限以当前工具配置与回执为准。"
      : "当前上下文已读来源继续生效，历史探测不代表当前联网权限。",
    ...(focus ? { focus: { until: focus.until, note: focus.note } } : {}),
    lastLogs: logs.map(strip),
    ...(roleMailNotes.length && {
      roleMailNotes: roleMailNotes.map((/** @type {any} */ { id, body }) => ({
        id,
        text: clip(body, NOTE_CHARS),
      })),
    }),
    recent: {
      conversations,
      diaryTitles: diaries.map((/** @type {any} */ d) => ({
        title: d.title,
        at: d.updatedAt,
      })),
    },
    inbox,
    ...(ctx.allowedTools?.includes("garden_read")
      ? {
          garden: runtime.home.garden.allowsRole(
            a.id,
            runtime.home.generation(a.id),
          )
            ? "可用 garden_read 查看共享花园；想照料可用 garden_act。"
            : "可用 garden_read 只读查看共享花园。",
        }
      : {}),
    ...(ctx.allowedTools?.includes("story_circle")
      ? {
          storyCircle: "可用 story_circle 自由开书、续写、批注或阅读。",
        }
      : {}),
    reach,
    explore: {
      platforms,
      appsOpenNow: appsOpen,
      fixedPublicReadsOnly: restricted,
      restrictedContext: restricted,
      readsLeftToday: Math.max(0, a.apps.maxReadsPerDay - reads),
      readsPerTurn: a.apps.maxReadsPerTurn,
      webSearch:
        a.network?.autonomous && !restricted
          ? a.subject.externalReads.map(
              (/** @type {any} */ x) => `${x.serverId}/${x.tool}`,
            )
          : [],
      toolCallsThisTurn: a.subject.maxToolCallsPerTurn,
    },
    ...(allNotes.length ? { openNotes } : {}),
    ...(ctx.allowedTools?.includes(CREATIVE_INTENTION)
      ? {
          creativeIntentions: {
            notice: "可选用 creative_intention 保存点子或查看关联项目。",
            ideas: creative
              .filter(
                (/** @type {any} */ item) =>
                  item.status === "idea" && item.inspirationAvailable !== false,
              )
              .slice(0, 3)
              .map((/** @type {any} */ item) => ({
                id: item.id,
                title: item.title,
                why: clip(item.why, NOTE_CHARS),
                revision: item.revision,
              })),
          },
        }
      : {}),
    ...(active.length ||
    paused.length ||
    ownProjects.some((/** @type {any} */ p) => !byProject.has(p.id))
      ? {
          projects: {
            notice:
              "你的小项目；续写先 file_read 再 file_revise。" +
              (active.some((/** @type {any} */ p) => byProject.has(p.id))
                ? "有 currentDraft 时从其 fileId 读起。"
                : ""),
            active: active.map((/** @type {any} */ project) => {
              const intention = byProject.get(project.id);
              const draft =
                intention && currentPersonalDraft(runtime, a.id, project, ctx);
              const preview = runtime.projectWork?.webPreview?.(
                ctx,
                project.id,
              );
              return {
                ...projectBrief(project, intention, draft),
                ...(preview && {
                  webPreview:
                    "有登记的网页。想展示时用 project_work 的 status 看 webPreview 草稿。入口单列，只选愿意公开的其他文件。",
                }),
              };
            }),
            ...(paused.length
              ? {
                  paused: paused.map((/** @type {any} */ p) => ({
                    id: p.id,
                    title: p.title,
                  })),
                }
              : {}),
          },
        }
      : {}),
    ...(owed.length
      ? {
          owed: {
            notice: a.connectionId
              ? "未交代的承诺；做好或做不成可用 intent_create 交给对应聊天，交代后用 person_item 关掉。"
              : "未交代的承诺；在世界里向本人交代后用 person_item 关掉。",
            items: owed
              .slice(0, OWED)
              .map((/** @type {any} */ x) => owedBrief(m, x, boundary.allowed)),
            ...(owed.length > OWED ? { more: owed.length - OWED } : {}),
          },
        }
      : {}),
    shares: shares.map(strip),
    ...(runtime.desktopVisits?.allows(a, ctx.conversation)
      ? {
          desktopHome: runtime.desktopVisits.doorStatus(a.id),
          desktopInvitation: runtime.desktopVisits.invitations?.material(ctx),
        }
      : {}),
    ...(board ? { board } : {}),
    ...(sharedWorkspaces.length ? { sharedWorkspaces } : {}),
    ...(a.home?.enabled &&
    a.home.intents?.enabled &&
    a.home.intents.hints &&
    !restricted
      ? { home: runtime.home.rooms.intents.hint(a.id) }
      : {}),
  };
}

/** @param {any} value */
const digest = (value) =>
  createHash("sha256")
    .update(JSON.stringify(value === undefined ? null : value))
    .digest("hex");

/** @param {any} value */
const isEmptyValue = (value) =>
  value === undefined ||
  value === null ||
  (Array.isArray(value) && value.length === 0);

/** @param {any} target */
function reachTargetFingerprint(target) {
  const { interaction: _interaction, ...stable } = target;
  return digest(stable);
}

/** @param {any} materials @param {any} [previous] @returns {Record<string, any>} */
export function subjectMaterialsSnapshot(materials, previous = null) {
  const logIds = [
    ...new Set([
      ...(materials.lastLogs || []).map((/** @type {any} */ l) => l.id),
      ...(previous?.logIds || []),
    ]),
  ].slice(0, 24);
  const reachTargets = Object.fromEntries(
    (materials.reach?.targets || []).map((/** @type {any} */ t) => [
      t.target,
      reachTargetFingerprint(t),
    ]),
  );
  const openItems = materials.openNotes?.items || [];
  const currentNoteMap = Object.fromEntries(
    openItems.map((/** @type {any} */ item) => [item.id, digest(item)]),
  );
  const retainedNotes = { ...currentNoteMap };
  for (const [id, hash] of Object.entries(previous?.openNoteItems || {})) {
    if (Object.keys(retainedNotes).length >= 32) break;
    if (!(id in retainedNotes)) retainedNotes[id] = hash;
  }
  const explore = materials.explore || {};
  return {
    notice: digest(materials.notice),
    pendingCorrections: digest(materials.pendingCorrections || []),
    pendingCorrectionsEmpty: isEmptyValue(materials.pendingCorrections),
    focus: digest(materials.focus ?? null),
    hasFocus: Boolean(materials.focus),
    logIds,
    roleMailNotes: digest(materials.roleMailNotes || []),
    hasRoleMailNotes: !isEmptyValue(materials.roleMailNotes),
    recentConversations: digest(materials.recent?.conversations || []),
    hasRecentConversations: !isEmptyValue(materials.recent?.conversations),
    diaryTitles: digest(materials.recent?.diaryTitles || []),
    hasDiaryTitles: !isEmptyValue(materials.recent?.diaryTitles),
    inbox: digest(materials.inbox || []),
    hasInbox: !isEmptyValue(materials.inbox),
    garden: digest(materials.garden ?? null),
    storyCircle: digest(materials.storyCircle ?? null),
    home: digest(materials.home ?? null),
    reachQuota: digest({
      contactsLeftToday: materials.reach?.contactsLeftToday ?? 0,
      nextContactAt: materials.reach?.nextContactAt ?? null,
    }),
    reachTargetOrder: digest(
      (materials.reach?.targets || []).map((/** @type {any} */ t) => t.target),
    ),
    reachTargets,
    exploreConfig: digest({
      platforms: explore.platforms,
      readsPerTurn: explore.readsPerTurn,
      webSearch: explore.webSearch,
      restrictedContext: explore.restrictedContext,
      fixedPublicReadsOnly: explore.fixedPublicReadsOnly,
    }),
    exploreDynamic: digest({
      appsOpenNow: explore.appsOpenNow,
      readsLeftToday: explore.readsLeftToday,
    }),
    hasOpenNotes: Boolean(materials.openNotes),
    openNotesMeta: digest(
      materials.openNotes
        ? {
            notice: materials.openNotes.notice,
            more: materials.openNotes.more ?? 0,
            protectedNotListed: materials.openNotes.protectedNotListed ?? 0,
            ids: openItems.map((/** @type {any} */ i) => i.id),
          }
        : null,
    ),
    openNoteItems: retainedNotes,
    creativeIntentions: digest(materials.creativeIntentions ?? null),
    hasCreativeIdeas: !isEmptyValue(materials.creativeIntentions?.ideas),
    projects: digest(materials.projects ?? null),
    hasProjects: Boolean(materials.projects),
    owed: digest(materials.owed ?? null),
    hasOwed: Boolean(materials.owed),
    shares: digest(materials.shares || []),
    hasShares: !isEmptyValue(materials.shares),
    desktopHome: digest(materials.desktopHome ?? null),
    desktopInvitation: digest(materials.desktopInvitation ?? null),
    hasDesktopInvitation: Boolean(materials.desktopInvitation),
    board: digest(materials.board ?? null),
    hasBoard: Boolean(materials.board),
    sharedWorkspaces: digest(materials.sharedWorkspaces || []),
    hasSharedWorkspaces: !isEmptyValue(materials.sharedWorkspaces),
  };
}

/**
 * @param {any} full
 * @param {{ fresh?: boolean, shown?: Record<string, any> | null }} [options]
 */
export function projectSubjectMaterials(
  full,
  { fresh = true, shown = null } = {},
) {
  const nextShown = subjectMaterialsSnapshot(full, fresh ? null : shown);
  if (fresh || !shown) return { materials: full, shown: nextShown };

  /** @type {Record<string, any>} */
  const delta = {};
  let omitted = false;

  if (nextShown.notice !== shown.notice) delta.notice = full.notice;
  else omitted = true;

  if (nextShown.pendingCorrections !== shown.pendingCorrections) {
    if (!nextShown.pendingCorrectionsEmpty || !shown.pendingCorrectionsEmpty)
      delta.pendingCorrections = full.pendingCorrections;
    else omitted = true;
  } else omitted = true;

  if (nextShown.focus !== shown.focus) {
    if (full.focus) delta.focus = full.focus;
    else if (shown.hasFocus) delta.focus = null;
  } else if (full.focus) omitted = true;

  const prevLogIds = new Set(shown.logIds || []);
  const newLogs = (full.lastLogs || []).filter(
    (/** @type {any} */ l) => !prevLogIds.has(l.id),
  );
  if (newLogs.length) delta.lastLogs = newLogs;
  if (newLogs.length < (full.lastLogs || []).length) omitted = true;

  if (nextShown.roleMailNotes !== shown.roleMailNotes) {
    if (full.roleMailNotes?.length) delta.roleMailNotes = full.roleMailNotes;
    else if (shown.hasRoleMailNotes) delta.roleMailNotes = [];
  } else if (full.roleMailNotes?.length) omitted = true;

  /** @type {Record<string, any>} */
  const recent = {};
  if (nextShown.recentConversations !== shown.recentConversations) {
    if (full.recent?.conversations?.length || shown.hasRecentConversations)
      recent.conversations = full.recent?.conversations || [];
  } else omitted = true;
  if (nextShown.diaryTitles !== shown.diaryTitles) {
    if (full.recent?.diaryTitles?.length || shown.hasDiaryTitles)
      recent.diaryTitles = full.recent?.diaryTitles || [];
  } else omitted = true;
  if (Object.keys(recent).length) delta.recent = recent;

  if (nextShown.inbox !== shown.inbox) {
    if (full.inbox?.length || shown.hasInbox) delta.inbox = full.inbox || [];
  } else omitted = true;

  for (const key of ["garden", "storyCircle", "home"]) {
    if (nextShown[key] !== shown[key]) {
      if (full[key] !== undefined) delta[key] = full[key];
    } else if (full[key] !== undefined) omitted = true;
  }

  const targets = full.reach?.targets || [];
  const prevTargets = shown.reachTargets || {};
  const anyTargetChanged =
    nextShown.reachTargetOrder !== shown.reachTargetOrder ||
    targets.some(
      (/** @type {any} */ t) =>
        nextShown.reachTargets[t.target] !== prevTargets[t.target],
    );
  if (nextShown.reachQuota !== shown.reachQuota || anyTargetChanged) {
    delta.reach = {
      contactsLeftToday: full.reach.contactsLeftToday,
      ...(full.reach.nextContactAt !== undefined && {
        nextContactAt: full.reach.nextContactAt,
      }),
      targets: targets.map((/** @type {any} */ t) => {
        if (nextShown.reachTargets[t.target] === prevTargets[t.target]) {
          omitted = true;
          return { target: t.target, unchanged: true };
        }
        return t;
      }),
    };
  } else omitted = true;

  if (nextShown.exploreConfig !== shown.exploreConfig) {
    delta.explore = full.explore;
  } else if (nextShown.exploreDynamic !== shown.exploreDynamic) {
    omitted = true;
    delta.explore = {
      appsOpenNow: full.explore.appsOpenNow,
      readsLeftToday: full.explore.readsLeftToday,
      restrictedContext: full.explore.restrictedContext,
    };
  } else omitted = true;

  if (!full.openNotes) {
    if (shown.hasOpenNotes) delta.openNotes = { items: [] };
  } else {
    const prevNotes = shown.openNoteItems || {};
    const allNotesSame =
      nextShown.openNotesMeta === shown.openNotesMeta &&
      full.openNotes.items.every(
        (/** @type {any} */ i) => digest(i) === prevNotes[i.id],
      );
    if (allNotesSame) {
      omitted = true;
    } else {
      delta.openNotes = {
        ...full.openNotes,
        items: full.openNotes.items.map((/** @type {any} */ item) => {
          if (digest(item) === prevNotes[item.id]) {
            omitted = true;
            return {
              id: item.id,
              conversation: item.conversation,
              unchanged: true,
            };
          }
          return item;
        }),
      };
    }
  }

  if (nextShown.creativeIntentions !== shown.creativeIntentions) {
    if (full.creativeIntentions?.ideas?.length || shown.hasCreativeIdeas)
      delta.creativeIntentions = full.creativeIntentions ?? { ideas: [] };
    else if (full.creativeIntentions) omitted = true;
  } else if (full.creativeIntentions) omitted = true;

  for (const [key, hasKey, emptyVal] of /** @type {const} */ ([
    ["projects", "hasProjects", { active: [] }],
    ["owed", "hasOwed", { items: [] }],
    ["shares", "hasShares", []],
    ["desktopInvitation", "hasDesktopInvitation", null],
    ["board", "hasBoard", null],
    ["sharedWorkspaces", "hasSharedWorkspaces", []],
  ])) {
    if (nextShown[key] !== shown[key]) {
      if (!isEmptyValue(full[key])) delta[key] = full[key];
      else if (shown[hasKey]) delta[key] = emptyVal;
      else omitted = true;
    } else if (full[key] !== undefined) omitted = true;
  }

  if (nextShown.desktopHome !== shown.desktopHome) {
    if (full.desktopHome !== undefined) delta.desktopHome = full.desktopHome;
  } else if (full.desktopHome !== undefined) omitted = true;

  const hasContentKeys = Object.keys(delta).length > 0;
  if (omitted) {
    return {
      materials: {
        unchangedOmitted: true,
        ...(!hasContentKeys && {
          notice: "未列出的空闲素材分区与本会话前文一致，无新增变化。",
        }),
        ...delta,
      },
      shown: nextShown,
    };
  }
  return { materials: delta, shown: nextShown };
}
