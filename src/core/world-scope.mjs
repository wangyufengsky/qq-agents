export const WORLD = "@world";

export function visitSpeechId(item, presence) {
  if (
    item.placeId === presence.placeId &&
    item.visitEpoch === presence.visitEpoch
  )
    return `heard:${item.eventSeq}`;
}

export function heardArchiveKey(presence, eventSeq) {
  return `gaia-resident:${presence.worldId}:${presence.generation}:${eventSeq}`;
}

export function spokenArchiveKey({ worldId, generation, eventSeq }) {
  return `gaia-spoke:${worldId}:${generation}:${eventSeq}`;
}

export function heardArchive(memory, presence, eventSeq) {
  return memory.db
    .prepare(
      "SELECT id,body,payload FROM events WHERE agent_id=? AND kind='gaia.heard' AND conversation='@world' AND origin='gaia' AND direction='in' AND dedupe=?",
    )
    .get(memory.agentId, heardArchiveKey(presence, eventSeq));
}
