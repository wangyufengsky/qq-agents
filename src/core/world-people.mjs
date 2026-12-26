// @ts-check
import { qqAccountId } from "./config.mjs";
import { identityAnchors } from "./prompts.mjs";
import {
  administratorSpeaker,
  newerContact,
  recentChats,
} from "./elsewhere-sources.mjs";
import {
  personCardsForTurn,
  personItemBrief,
  pendingPromiseResult,
  recordPersonItems,
  retainedPersonItems,
} from "./person-cards.mjs";
import { recallBoundary } from "./recall-boundary.mjs";
import { WORLD } from "./world-scope.mjs";

const peopleLimit = 2;
const itemLimit = 3;
/** @typedef {import("../gaia/resident-signals.mjs").ResidentPresence} Presence */
/** @typedef {{agentId:string, personId:string, generation:string}} Peer */

// A remembered name or an old avatar cannot establish a present binding.
/** @param {any} runtime @param {string} owner @param {string[]} [personIds] @returns {Peer[]} */
export function worldPeers(runtime, owner, personIds) {
  const { peers } = identityAnchors(runtime.config, runtime.agent(owner));
  return peers.flatMap((/** @type {any} */ { agentId, accountId }) => {
    if (
      !accountId ||
      (personIds && !personIds.includes(accountId)) ||
      !runtime.worldResidents?.enabled(agentId)
    )
      return [];
    try {
      const current = runtime.worldResidents.presence(agentId);
      if (current && current.generation === runtime.home.generation(agentId))
        return [
          { agentId, personId: accountId, generation: current.generation },
        ];
    } catch {
      // An unavailable peer must not withhold anyone else's live input.
    }
    return [];
  });
}

/** @param {any[]} items */
function selectItems(items) {
  const selected = [];
  for (const kind of ["boundary", "promise", "shared"]) {
    const first = items.find((x) => x.kind === kind);
    if (first) selected.push(first);
  }
  for (const item of items) {
    if (selected.length === itemLimit) break;
    if (item.kind !== "shared" && !selected.includes(item)) selected.push(item);
  }
  return selected;
}

/** @param {any} runtime @param {any} ctx @param {Presence} venue @param {any[]} heard */
export function worldPeopleForTurn(runtime, ctx, venue, heard) {
  const memory = runtime.memory.bind(ctx.agentId);
  const state = ctx.initialSession ? {} : memory.state(WORLD);
  const now = runtime.now();
  const { allowed } = recallBoundary(runtime, ctx);
  const accountId = qqAccountId(runtime.config, runtime.agent(ctx.agentId));
  const peers = worldPeers(runtime, ctx.agentId);
  const encounters = Object.fromEntries(
    peers.flatMap(({ agentId, generation }) => {
      const previous = state.worldEncounters?.[agentId];
      return previous?.generation === generation ? [[agentId, previous]] : [];
    }),
  );
  const participants = [];
  for (const { agentId, personId, generation } of peers) {
    const resident = venue.residents.find(
      (r) => r.agentId === agentId && r.generation === generation,
    );
    const speech = heard.findLastIndex(
      ({ speaker }) =>
        speaker.agentId === agentId && speaker.generation === generation,
    );
    if (!resident && speech < 0) continue;
    const previous = encounters[agentId];
    const meeting =
      !!resident &&
      (previous?.visitEpoch !== resident.visitEpoch ||
        previous.ownEpoch !== venue.visitEpoch);
    // The venue itself records an encounter even when the two-person cap
    // leaves this peer's notes unread. Don't drain that backlog on each wake.
    if (meeting)
      encounters[agentId] = {
        generation,
        visitEpoch: resident.visitEpoch,
        ownEpoch: venue.visitEpoch,
        since: now,
      };
    participants.push({
      speech,
      meeting,
      previous,
      person: { agentId, personId, present: !!resident },
    });
  }
  const administrator = heard.findLastIndex((item) =>
    administratorSpeaker(runtime, item),
  );
  if (administrator >= 0)
    participants.push({
      speech: administrator,
      meeting: false,
      previous: undefined,
      person: {
        administrator: true,
        personId: runtime.config.desktopHome.administratorQq,
      },
    });
  const candidates = [];
  for (const { speech, meeting, previous, person } of participants) {
    const { personId } = person;
    const {
      cards: [card],
      shown,
    } = personCardsForTurn(memory, WORLD, [], {
      personIds: [personId],
      accountId,
      fresh: ctx.initialSession,
      brief: true,
      allowed: (x) =>
        (meeting ||
          !previous ||
          state.personCardsShown?.[personId] ||
          x.updatedAt > previous.since) &&
        allowed(x),
    });
    // During a visit, don't trickle omitted history into the next few turns.
    const unseen = memory.identity
      .personItems(personId)
      .filter((/** @type {any} */ x) => {
        const seen = state.personItemsShown?.[x.id];
        if (x.status !== "open")
          return pendingPromiseResult(x, seen) && allowed(x);
        if (meeting && x.kind === "promise") return allowed(x);
        if (
          seen === x.revision ||
          (!meeting && !seen && previous && x.updatedAt <= previous.since)
        )
          return false;
        return allowed(x);
      });
    const selected = selectItems(unseen);
    if (!meeting && speech < 0 && !card && !selected.length) continue;
    candidates.push({
      speech,
      meeting,
      hasPromise: selected.some(
        (x) => x.kind === "promise" && x.status === "open",
      ),
      hasContent: !!card || !!selected.length,
      seenKey: shown[personId],
      evidence: selected.flatMap((x) => x.evidence),
      person: {
        ...person,
        ...(card && { card }),
        ...(selected.length && {
          items: selected.map((x) => personItemBrief(memory, WORLD, x)),
        }),
        ...(unseen.length > selected.length && {
          more: unseen.length - selected.length,
        }),
      },
    });
  }
  const chosen = candidates
    .sort(
      (a, b) =>
        // QQ continuations are attached only after choosing the two people.
        Number(b.speech >= 0) - Number(a.speech >= 0) ||
        Number(b.hasContent) - Number(a.hasContent) ||
        b.speech - a.speech ||
        Number(b.meeting) - Number(a.meeting) ||
        Number(b.hasPromise) - Number(a.hasPromise),
    )
    .slice(0, peopleLimit);
  /** @type {Record<string,string>} */
  const cardKeys = {};
  for (const { person, seenKey } of chosen)
    if (person.card) cardKeys[person.personId] = seenKey;
  // Only the peers actually selected for this input can receive a QQ clue.
  const config = runtime.agent(ctx.agentId).behavior.elsewhere;
  const elsewhereShown = { ...state.elsewhereShown };
  const evidence = new Set(chosen.flatMap((c) => c.evidence));
  const people = chosen.map(({ person }) => {
    const { personId } = person;
    if (!config?.enabled) return person;
    const last = recentChats(memory, personId, WORLD, {
      now,
      since: now - config.windowMs,
      accountId,
      allowed,
    }).at(-1);
    if (!last || !newerContact(memory, elsewhereShown[personId], last))
      return person;
    elsewhereShown[personId] = last.id;
    if (evidence.has(last.id)) return person;
    const privateChat = last.conversation.startsWith("private:");
    return {
      ...person,
      recent: {
        where: privateChat ? "private" : last.conversation,
        lastAt: new Date(last.at).toISOString(),
        ...(privateChat && { fromPrivate: true }),
        continuation: { tool: "memory_read", id: last.id },
      },
    };
  });
  return { people, encounters, cardKeys, elsewhereShown };
}

/** @param {any} memory @param {any} ctx */
export function commitWorldPeople(memory, ctx) {
  const staged = ctx.worldTurn.relationships;
  if (!staged) return;
  const { people, encounters, cardKeys, elsewhereShown } =
    /** @type {ReturnType<typeof worldPeopleForTurn>} */ (staged);
  const state = memory.state(WORLD);
  if (state.lastTurnId !== ctx.turnId) return;
  const cards = people.flatMap(({ personId, card }) =>
    card
      ? [
          {
            id: cardKeys[personId].split(":")[0],
            personId,
            revision: card.revision,
          },
        ]
      : [],
  );
  const elsewhere = people.flatMap((p) =>
    p.recent
      ? [
          {
            personId: p.personId,
            where: p.recent.where,
            id: p.recent.continuation.id,
          },
        ]
      : [],
  );
  const displayed = people.flatMap((p) => p.items ?? []);
  const items = displayed.map(({ id, revision }) => ({ id, revision }));
  const { shown } = retainedPersonItems(
    memory,
    ctx.initialSession ? {} : state.personItemsShown,
  );
  memory.store.transaction(() => {
    memory.setState(WORLD, {
      ...state,
      worldEncounters: encounters,
      elsewhereShown,
      personCardsShown: {
        ...(!ctx.initialSession && state.personCardsShown),
        ...cardKeys,
      },
      personItemsShown: recordPersonItems(shown, displayed),
    });
    if (cards.length || items.length || elsewhere.length)
      memory.identity.put("model_turns", {
        ...memory.identity.get("model_turns", ctx.turnId),
        ...(cards.length && { personCards: cards }),
        ...(items.length && { personItems: items }),
        ...(elsewhere.length && { elsewhere }),
      });
  });
}
