import { chatText } from "../memory/chat-word-mask.mjs";
import { liveInput } from "./live-input.mjs";
import { quotedMessage, references } from "./person-cards.mjs";
import { prepared, recallBoundary } from "./recall-boundary.mjs";

const TALK = new Set(["message.received", "message.sent"]);
const JOINT =
  /你(?:们俩|俩|们两(?:个|位)|们).{0,24}(?:分工|分一下|分头|各自负责|商量谁)/u;
const ASSIGNMENT = /接活|接手|分工|负责|认领|接任务|接单/u;
const MAX_OPTIONAL = 2;
const REQUIRED_CHARS = 2400;

export function groupRecall(runtime, ctx, history, focus, accountId) {
  const agent = runtime.agent(ctx.agentId);
  if (
    !ctx.conversation.startsWith("group:") ||
    !agent.behavior.relationshipRecallGroups.includes(ctx.conversation.slice(6))
  )
    return null;
  const memory = runtime.memory.bind(ctx.agentId);
  const boundary = recallBoundary(runtime, ctx);
  const read = prepared(
    memory.db,
    "SELECT * FROM events WHERE agent_id=? AND id=? AND connection_id=? AND conversation=?",
  );
  const get = (id) =>
    typeof id === "string"
      ? read.get(ctx.agentId, id, agent.connectionId, ctx.conversation)
      : undefined;
  const live = (id) => liveInput(runtime, ctx.agentId, ctx.conversation, id);
  const visible = (row) =>
    row && boundary.allowed(memory.event(row, ctx.conversation, true));
  const available = (row) =>
    visible(row) &&
    TALK.has(row.kind) &&
    (row.direction === "in"
      ? live(row.id)
      : !memory.recallAnnotation(row.id).recalled);

  const correctionAllowed = ({ sourceId }) => Boolean(available(get(sourceId)));
  const annotation = (type, id, revision) => {
    const entries =
      memory.corrections.annotation(type, id, revision).corrections || [];
    const publicEntries = entries.filter(correctionAllowed);
    return {
      ...(publicEntries.length
        ? {
            corrections: publicEntries.map(({ current, scope, sourceId }) => ({
              current,
              scope,
              sourceId,
            })),
          }
        : {}),
      ...(entries.length ? { needsReview: true } : {}),
    };
  };
  const inGroup = (item) =>
    item.createdIn === ctx.conversation &&
    item.writtenIn === ctx.conversation &&
    item.evidence?.length &&
    boundary.allowed(item);
  const isOptional = (id) => result.optional.some((item) => item.id === id);
  const result = {
    correctionAllowed,
    required: [],
    optional: [],
    // Keep the ordinary reminders within the same source boundary as recall.
    allowsPersonItem: (item) =>
      item.kind !== "boundary" &&
      !isOptional(item.id) &&
      inGroup(item) &&
      item.evidence.every((id) => available(get(id))) &&
      !annotation("item", item.id, item.revision).needsReview,
    // Revalidate the displayed IDs without consulting the session's seen set.
    reviewPersonItems: (ids) =>
      ids
        .filter((id) => !isOptional(id))
        .map((id) => {
          const item = memory.identity.personItem(id);
          return item &&
            (item.status === "open" || item.kind === "promise") &&
            result.allowsPersonItem(item)
            ? {
                id,
                personId: item.personId,
                kind: item.kind,
                revision: item.revision,
                ...(item.status === "open"
                  ? { body: item.body }
                  : { status: item.status, outcome: item.outcome }),
                sourceIds: item.evidence,
              }
            : { id, needsReview: true };
        }),
  };
  const require = (entry) => {
    if (JSON.stringify([...result.required, entry]).length <= REQUIRED_CHARS)
      result.required.push(entry);
    else result.moreRequired = (result.moreRequired || 0) + 1;
  };
  const incoming = (
    focus
      ? [focus]
      : history.items.filter((item) => item.direction === "in").reverse()
  )
    .map(({ id }) => live(id))
    .filter(visible);
  const peers = new Set(
    runtime.config.agents
      .filter((peer) => peer.id !== ctx.agentId && peer.connectionId)
      .map((peer) => runtime.connection(peer.connectionId).accountId),
  );
  const people = new Map();
  const currentIds = new Set(history.items.map(({ id }) => id));
  if (focus) currentIds.add(focus.id);
  const cited = new Set();
  for (const current of incoming) {
    const { mentions, replies } = references(current);
    const targets = replies.map((id) => quotedMessage(memory.db, current, id));
    const addressed = new Set([
      ...mentions.filter((id) => id !== "all"),
      ...targets
        .filter(available)
        .map((row) => (row.direction === "out" ? accountId : row.sender_id))
        .filter(Boolean),
    ]);
    if (addressed.size && !addressed.has(accountId)) continue;
    for (const id of [current.sender_id, ...addressed])
      if (id && id !== accountId) people.set(id, true);

    // An unnamed joint request can refer to a peer only when that role is
    // the sole recent peer speaker in this group.
    if (!addressed.size && JOINT.test(current.body)) {
      const recent = prepared(
        memory.db,
        `SELECT id,sender_id,observed_at FROM events
         WHERE agent_id=? AND connection_id=? AND conversation=? AND seq<?
         AND kind='message.received' ORDER BY seq DESC LIMIT 12`,
      ).all(ctx.agentId, agent.connectionId, ctx.conversation, current.seq);
      const participants = new Set(
        recent
          .filter((row) => {
            const age =
              Date.parse(current.observed_at) - Date.parse(row.observed_at);
            return (
              peers.has(row.sender_id) &&
              age >= 0 &&
              age <= 300000 &&
              visible(live(row.id))
            );
          })
          .map((row) => row.sender_id),
      );
      if (participants.size === 1) {
        const [id] = participants;
        if (!people.has(id)) people.set(id, false);
      }
    }

    for (const row of targets) {
      if (!available(row)) {
        result.quoteNeedsReview = true;
        continue;
      }
      if (cited.has(row.id)) continue;
      cited.add(row.id);
      if (result.optional.length >= MAX_OPTIONAL || currentIds.has(row.id))
        continue;
      result.optional.push({
        id: row.id,
        quotedBy: current.id,
        senderId: row.direction === "out" ? accountId : row.sender_id,
        occurredAt: row.occurred_at,
        ...(row.body.length <= 500
          ? { body: chatText(memory.db, row.body) }
          : { continuation: { tool: "memory_read", id: row.id, offset: 0 } }),
        ...annotation("event", row.id),
      });
    }
  }

  for (const [personId, direct] of people) {
    const card = memory.identity.personCard(personId);
    if (
      card?.call &&
      card.evidence?.length &&
      card.evidence.every((id) => available(get(id))) &&
      boundary.allowed(card) &&
      !annotation("person", card.id, card.revision).needsReview
    )
      require({
        personId,
        id: card.id,
        call: card.call,
        sourceIds: card.evidence,
      });
    for (const item of memory.identity.personItems(personId)) {
      if (!inGroup(item)) continue;
      const known = item.evidence.map(get);
      if (!known.every(visible)) continue;
      const subject = {
        personId,
        id: item.id,
        revision: item.revision,
        sourceIds: item.evidence,
      };
      const review = annotation("item", item.id, item.revision);
      if (item.kind === "boundary") {
        if (!direct && !ASSIGNMENT.test(item.body)) continue;
        if (!known.some((row) => row.sender_id === personId)) continue;
        require({
          ...subject,
          ...(item.status !== "open"
            ? { status: item.status, needsReview: true }
            : review.needsReview || !known.every(available)
              ? { ...review, needsReview: true }
              : { boundary: item.body }),
        });
      } else if (
        [item, ...(item.history || [])].some(
          (entry) =>
            entry.writtenIn === ctx.conversation &&
            entry.evidence?.some((id) => cited.has(id)),
        )
      ) {
        if (review.needsReview || !known.every(available)) {
          require({ ...subject, ...review, needsReview: true });
          continue;
        }
        const related = {
          ...subject,
          kind: item.kind,
          status: item.status,
          body: item.body,
          ...(item.outcome ? { outcome: item.outcome } : {}),
        };
        if (item.status !== "open") require(related);
        else if (result.optional.length < MAX_OPTIONAL)
          result.optional.push(related);
      }
    }
  }
  return { ...result, personIds: [...people.keys()] };
}

export function groupRecallMaterial(recall, displayedPersonItemIds = []) {
  if (!recall) return undefined;
  const { required, optional, quoteNeedsReview, moreRequired } = recall;
  const personItems = recall.reviewPersonItems(displayedPersonItemIds);
  return {
    required,
    optional,
    ...(personItems.length ? { personItems } : {}),
    ...(quoteNeedsReview
      ? { quoteNeedsReview: "引用原文已撤回、缺失或无法核对。" }
      : {}),
    ...(moreRequired
      ? {
          moreRequired,
          continuation: { tool: "person_items" },
        }
      : {}),
  };
}

export function trackGroupRecall(ctx, material) {
  if (!material) return;
  for (const item of [
    ...material.required,
    ...material.optional,
    ...(material.personItems || []),
  ]) {
    if (item.id) ctx.privateRead.add(item.id);
    for (const sourceId of item.sourceIds || []) ctx.privateRead.add(sourceId);
    for (const correction of item.corrections || [])
      ctx.privateRead.add(correction.sourceId);
  }
}

export function groupRecallLine(material, replay) {
  if (
    !material ||
    (!material.required.length &&
      !material.optional.length &&
      !material.quoteNeedsReview)
  )
    return "";
  // Keep the relationship and correction metadata, but let the full replay
  // own the speech text. A pointer or partial replay is insufficient.
  const replayBodies = new Map(
    [
      ...(replay?.items ?? []),
      ...(replay?.quoted ?? []),
      ...(replay?.earlier ?? []),
    ]
      .filter(
        (row) =>
          row.body &&
          !row.bodyTruncated &&
          !row.summaryOmitted &&
          !row.bodyOmitted,
      )
      .map(({ id, body }) => [id, body]),
  );
  let reused = false;
  const optional = material.optional.map((item) => {
    if (item.quotedBy && item.body && replayBodies.get(item.id) === item.body) {
      const { body: _body, ...reference } = item;
      reused = true;
      return { ...reference, inReplay: true };
    }
    return item;
  });
  const reuseNotice = reused ? "inReplay 表示同 ID 的原话见历史回放。" : "";
  return `本轮相关相处与原话（历史资料。称呼和边界只用于调整做法。needsReview 表示旧判断需核对，以当前纠正和来信为准。${reuseNotice}）：${JSON.stringify({ ...material, optional })}`;
}
