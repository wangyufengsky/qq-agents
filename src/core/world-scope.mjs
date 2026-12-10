export const WORLD = "@world";

export function visitSpeechId(item, presence) {
  if (
    item.placeId === presence.placeId &&
    item.visitEpoch === presence.visitEpoch
  )
    return `heard:${item.eventSeq}`;
}
