// @ts-check
// A model session meets a person card once: when that person first comes up
// there, and again only after the card changes. A new session starts with
// none seen, so a card never repeats turn after turn.
import { adminCloseness, personInteraction } from "./closeness.mjs";
import { resolveMessage, scopeFor } from "../memory/message-ids.mjs";

const MAX_CARDS_PER_TURN = 10;
const QQ = /^\d{5,12}$/;
// What the transport writes into the body for at and reply segments; read
// only when an archived message kept no segments.
const MENTION = /\[提及 QQ:(\d{5,12})\]/g;
const QUOTE = /\[引用:([^\]\s]{1,128})\]/g;
// Source withdrawal and an administrator closeness can change without a new card revision.
// Show that update once, then retain the same quiet card behavior.
/** @param {any} card */
export const personCardSeenKey = (card) => {
  const recalled = (card.recalledEvidence || [])
    .map((/** @type {any} */ source) => source.recalled.eventId)
    .sort()
    .join(",");
  // Contact counts move every day and are not a reason to show a card again;
  // an administrator's statement is.
  const admin = card.adminCloseness ?? adminCloseness(card);
  const relationship = admin ? ":admin-closeness:" + admin : "";
  return `${card.id}:${card.revision}${recalled ? ":recalled:" + recalled : ""}${relationship}`;
};

/** @param {any} event An archived events row. */
export function references(event) {
  const segments = JSON.parse(event.payload || "{}").segments;
  if (!Array.isArray(segments))
    return {
      mentions: [...event.body.matchAll(MENTION)].map((x) => x[1]),
      replies: [...event.body.matchAll(QUOTE)].map((x) => x[1]),
    };
  const of = (/** @type {string} */ type, /** @type {string} */ key) =>
    segments
      .filter((s) => s?.type === type && s.data?.[key] != null)
      .map((s) => String(s.data[key]));
  return { mentions: of("at", "qq"), replies: of("reply", "id") };
}

// Who wrote the quoted message, when this source knows it exactly; a reply to
// something never archived, or to an id two messages share, names no one.
/** @param {any} db @param {any} event @param {string} messageId */
export function quotedMessage(db, event, messageId) {
  try {
    return resolveMessage(db, scopeFor(event), messageId);
  } catch (error) {
    if (error instanceof Error && error.message === "AMBIGUOUS_MESSAGE_ID")
      return undefined;
    throw error;
  }
}
/** @param {any} db @param {any} event @param {string} messageId */
export const quotedSender = (db, event, messageId) =>
  quotedMessage(db, event, messageId)?.sender_id;

// Who this turn is about, in order: who spoke in the new messages, the other
// side of a private chat (even with nothing new, as when an intent or a timer
// opens the conversation), then whom those messages mention or reply to.
/** @param {any} memory @param {string} conversation @param {any[]} items @param {string} accountId */
export function peopleInTurn(memory, conversation, items, accountId) {
  const incoming = items.filter((x) => x.direction === "in");
  const people = new Set(incoming.map((x) => x.senderId));
  people.add(/^private:(\d+)$/.exec(conversation)?.[1]);
  const row = memory.db.prepare(
    "SELECT * FROM events WHERE agent_id=? AND id=?",
  );
  for (const item of incoming) {
    const event = row.get(memory.agentId, item.id);
    if (!event) continue;
    const { mentions, replies } = references(event);
    for (const id of mentions) people.add(id);
    for (const id of replies) people.add(quotedSender(memory.db, event, id));
  }
  return [...people].filter((id) => QQ.test(id || "") && id !== accountId);
}

// The name this QQ last showed, so the model can tell whom a card is about.
/** @param {any} memory @param {string} id */
function lastName(memory, id) {
  const row = memory.db
    .prepare("SELECT names FROM people WHERE agent_id=? AND qq=?")
    .get(memory.agentId, id);
  return row ? JSON.parse(row.names).at(-1) : undefined;
}

/**
 * @param {any} memory Bound agent memory.
 * @param {string} conversation
 * @param {any[]} items Records this turn shows the model.
 * @param {{fresh: boolean, accountId: string, now?: number, personIds?: string[], allowed?: (card: any) => boolean, brief?: boolean}} options
 */
export function personCardsForTurn(memory, conversation, items, options) {
  const shown = options.fresh
    ? {}
    : { ...memory.state(conversation).personCardsShown };
  const cards = [];
  for (const id of options.personIds ??
    peopleInTurn(memory, conversation, items, options.accountId)) {
    if (cards.length >= MAX_CARDS_PER_TURN) break;
    const card = memory.identity.personCard(id);
    if (
      !card ||
      shown[id] === personCardSeenKey(card) ||
      (options.allowed && !options.allowed(card))
    )
      continue;
    const admin = adminCloseness(card);
    const nickname = !options.brief && lastName(memory, id);
    const impression = options.brief
      ? Array.from(card.body).slice(0, 120).join("")
      : card.body;
    cards.push({
      personId: card.personId,
      ...(nickname ? { nickname } : {}),
      call: card.call,
      impression,
      ...(impression !== card.body && { truncated: true }),
      ...(options.brief
        ? fromPrivate(memory, card, conversation)
          ? { fromPrivate: true }
          : {}
        : {
            interaction: personInteraction(
              memory,
              id,
              options.now ?? Date.now(),
              options.accountId,
            ),
          }),
      ...(admin ? { adminCloseness: admin } : {}),
      ...(card.recalledEvidence?.length
        ? { recalledEvidence: card.recalledEvidence }
        : {}),
      ...memory.corrections.annotation("person", card.id, card.revision),
      revision: card.revision,
      ...(!options.brief && { updatedAt: card.updatedAt }),
      ...(card.author === "admin" ? { editedBy: "admin" } : {}),
    });
    shown[id] = personCardSeenKey(card);
  }
  return { cards, shown };
}

/** A card the agent just wrote is already known to this session. @param {any} memory @param {string} conversation @param {any} card */
export function markPersonCardShown(memory, conversation, card) {
  const state = memory.state(conversation);
  memory.setState(conversation, {
    ...state,
    personCardsShown: {
      ...state.personCardsShown,
      [card.personId]: personCardSeenKey(card),
    },
  });
}

const MAX_ITEMS_PER_TURN = 12;
const MAX_ITEMS_PER_PERSON = 5;
// Boundaries first, as they change how to act right now; then what is owed;
// then what was shared.
const KIND_ORDER = ["boundary", "promise", "shared"];

// A later edit in another venue does not erase where this memory came from.
/** @param {any} memory @param {any} item @param {string} conversation */
function fromPrivate(memory, item, conversation) {
  const versions = [item, ...(item.history || [])];
  if (
    [item.createdIn, ...versions.map((v) => v.writtenIn)].some(
      (c) =>
        typeof c === "string" && c.startsWith("private:") && c !== conversation,
    )
  )
    return true;
  const ids = versions.flatMap((v) => v.evidence || []);
  return (
    ids.length > 0 &&
    !!memory.db
      .prepare(
        "SELECT 1 FROM events WHERE agent_id=? AND id IN (SELECT value FROM json_each(?)) AND conversation LIKE 'private:%' AND conversation<>? LIMIT 1",
      )
      .get(memory.agentId, JSON.stringify(ids), conversation)
  );
}

/** @param {any} memory @param {string} conversation @param {any} x */
export function personItemBrief(memory, conversation, x) {
  return {
    id: x.id,
    personId: x.personId,
    kind: x.kind,
    ...(x.status === "open"
      ? { body: x.body }
      : { status: x.status, outcome: x.outcome }),
    ...memory.corrections.annotation("item", x.id, x.revision),
    revision: x.revision,
    since: new Date(x.createdAt).toISOString(),
    ...(fromPrivate(memory, x, conversation) ? { fromPrivate: true } : {}),
  };
}

/** @param {any} x @param {any} seen */
export function pendingPromiseResult(x, seen) {
  return (
    x.kind === "promise" && x.status !== "open" && seen > 0 && seen < x.revision
  );
}

// Keep a closed promise only while a session still knows an older revision.
// The identity store's retention limit applies even to long-lived sessions.
/** @param {any} memory @param {Record<string,number>} [previous] */
export function retainedPersonItems(memory, previous = {}) {
  /** @type {Record<string,number>} */
  const shown = {};
  const results = [];
  for (const item of memory.identity.personItemsById(Object.keys(previous))) {
    const id = item.id,
      revision = previous[id];
    if (pendingPromiseResult(item, revision)) results.push(item);
    else if (item.status !== "open") continue;
    shown[id] = revision;
  }
  return { shown, results };
}

/** @param {Record<string,number>} shown @param {any[]} items */
export function recordPersonItems(shown, items) {
  for (const x of items) {
    if (x.status && x.status !== "open") delete shown[x.id];
    else shown[x.id] = x.revision;
  }
  return shown;
}

/**
 * The open items and newly settled promises for people in this turn, once per
 * model session and again after it changes, like the cards.
 * @param {any} memory Bound agent memory.
 * @param {string} conversation
 * @param {any[]} items Records this turn shows the model.
 * @param {{fresh: boolean, accountId: string, personIds?: string[], allowed?: (item: any) => boolean, reserved?: number}} options
 */
export function personItemsForTurn(memory, conversation, items, options) {
  const { shown, results } = retainedPersonItems(
    memory,
    options.fresh ? {} : memory.state(conversation).personItemsShown,
  );
  const available = [...results, ...memory.identity.openPersonItems()];
  const listed = [],
    /** @type {Map<string,string[]>} */ evidence = new Map(),
    /** @type {Record<string, number>} */ more = {};
  const personIds =
    options.personIds ??
    peopleInTurn(memory, conversation, items, options.accountId);
  for (const personId of personIds) {
    const unseen = available
      .filter(
        (x) =>
          x.personId === personId &&
          shown[x.id] !== x.revision &&
          (!options.allowed || options.allowed(x)),
      )
      .sort(
        (a, b) =>
          KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
          b.updatedAt - a.updatedAt,
      );
    const room = Math.min(
      MAX_ITEMS_PER_PERSON,
      MAX_ITEMS_PER_TURN - listed.length - (options.reserved ?? 0),
    );
    for (const x of unseen.slice(0, Math.max(0, room))) {
      listed.push(personItemBrief(memory, conversation, x));
      evidence.set(personId, [
        ...(evidence.get(personId) ?? []),
        ...(x.evidence ?? []),
      ]);
    }
    if (unseen.length > Math.max(0, room))
      more[personId] = unseen.length - Math.max(0, room);
  }
  return {
    items: listed,
    shown: recordPersonItems(shown, listed),
    more,
    evidence,
  };
}

/** An item the agent just wrote is already known to this session. @param {any} memory @param {string} conversation @param {any} item */
export function markPersonItemShown(memory, conversation, item) {
  const state = memory.state(conversation);
  memory.setState(conversation, {
    ...state,
    personItemsShown: recordPersonItems({ ...state.personItemsShown }, [item]),
  });
}
