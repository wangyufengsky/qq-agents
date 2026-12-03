// @ts-check
import { createHash } from "node:crypto";
import { areaKind } from "../../public/home-space/area-kinds.mjs";
import { habitatResidents } from "../gaia/client-view.mjs";

/** @param {object} value */
const fingerprint = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** @param {object} value */
export function projectionTag(value) {
  return '"' + fingerprint(value) + '"';
}

/**
 * @param {import("./service.mjs").HomeService} home
 * @param {string|null} owner
 * @param {string} reader
 */
export function paperContent(home, owner, reader) {
  if (!owner || !["intro", "works", "gifts"].includes(reader))
    throw Error("INVALID_REQUEST");
  const view = home.rooms.display(owner);
  const items =
    reader === "intro"
      ? view.items.filter(({ slot }) => slot === "intro" || slot === "tagline")
      : reader === "works"
        ? view.items.filter(({ slot }) => slot.startsWith("work-"))
        : [];
  const content = {
    ownerAgentId: view.ownerAgentId,
    identityGeneration: view.identityGeneration,
    audience: view.audience,
    reader,
    enabled: view.enabled,
    publishing: view.publishing,
    items,
    giftShelf: reader === "gifts" ? view.giftShelf : [],
  };
  return {
    ...content,
    revision: fingerprint(content),
    slots: items.map((item) => ({
      slot: item.slot,
      revision: fingerprint(item),
    })),
  };
}

/** @param {any} runtime */
export function paperOverview(runtime) {
  return {
    ...runtime.home.overview(),
    habitatResidents: habitatResidents(runtime),
  };
}

/**
 * @param {any} runtime
 * @param {URLSearchParams} query
 * @param {{standalone?:boolean,overview?:ReturnType<typeof paperOverview>,desktop?:object}} [options]
 */
export function paperProjection(
  runtime,
  query,
  { standalone = false, overview, desktop } = {},
) {
  const type = query.get("paperType");
  if (type === null) return undefined;
  const owner = query.get("paperOwner");
  const reader = query.get("paperReader");
  if (
    !["living", "hall", "room", "study"].includes(type) ||
    (type === "room" ? !owner : owner !== null || reader !== null)
  )
    throw Error("INVALID_REQUEST");

  // The standalone study uses a packaged paper scene. World facilities read
  // their actual scene through the existing server policy.
  let scene = null;
  if (!(standalone && areaKind(type).route.paper.synthetic)) {
    try {
      scene = runtime.home.read(type, owner ?? undefined);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !["HOME_ROOM_NOT_FOUND", "HOME_SOURCE_DENIED"].includes(error.message)
      )
        throw error;
    }
  }
  const content =
    scene && reader !== null ? paperContent(runtime.home, owner, reader) : null;
  const sceneVersion = scene && {
    identityGeneration: scene.identityGeneration,
    capabilities: scene.capabilities,
    revision: fingerprint([
      scene.layoutRevision,
      scene.layout,
      scene.capabilities,
    ]),
  };
  return {
    scene: sceneVersion,
    content: content && {
      reader,
      ownerAgentId: content.ownerAgentId,
      identityGeneration: content.identityGeneration,
      revision: content.revision,
      slots: content.slots,
    },
    ...(overview && { overview }),
    ...(desktop && { desktop }),
  };
}
