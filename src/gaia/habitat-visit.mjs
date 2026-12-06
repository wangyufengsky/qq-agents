// @ts-check

/**
 * A private-room scene follows current world presence and the current home
 * generations. Legacy invitations and communication windows carry no seating.
 * @param {import("../core/runtime.mjs").Runtime} runtime
 * @param {string} viewerId @param {string} ownerId
 */
export function assertPrivateRoomPresence(runtime, viewerId, ownerId) {
  const world = runtime.gaia.boundWorld(viewerId);
  if (!world || runtime.gaia.boundWorld(ownerId) !== world)
    throw Error("AUDIENCE_DENIED");
  const viewer = world.residentPresence(viewerId);
  const room = world.privateRoom(viewer.placeId);
  if (
    !room?.active ||
    room.ownerAgentId !== ownerId ||
    room.ownerGeneration !== runtime.home.generation(ownerId) ||
    viewer.generation !== runtime.home.generation(viewerId)
  )
    throw Error("AUDIENCE_DENIED");
}
