// @ts-check
import { createHash } from "node:crypto";
import { creationView } from "./world-packs.mjs";
import { societyObjectSources } from "./society.mjs";
import { creationPlaceLabel, creationScenesView } from "./creation-scene.mjs";

/** @typedef {import("./kernel.mjs").WorldKernel} WorldKernel */

/** @template {object} T
 * @param {WorldKernel} world @param {string} agentId
 * @param {T & {place:{id:string,label:string,ownerAgentId?:string,visited?:boolean},entities:{id:string}[],exits:{id:string,label:string}[],observationId:string,availableActions:unknown[],society?:{items:{id:string,placeId?:string|null,version?:number,work?:{name:string,description:string,creatorAvatarId:string}}[],itemPage?:{after:string|null}}}} base
 */
export function projectCreationRole(world, agentId, base) {
  const scenes = creationScenesView(world, agentId);
  const itemIds = base.society?.itemPage
    ? base.society.items.map(({ id }) => id)
    : undefined;
  const { privateDisplays, ...content } = creationView(world, agentId, {
    itemIds,
    roomOwner: base.place.visited ? base.place.ownerAgentId : undefined,
  });
  const creation = { ...content, scenes };
  const ids = new Set(content.entities.map((entry) => entry.id));
  const extra = (base.society?.items ?? []).flatMap((item) =>
    item.work && item.placeId === base.place.id && !ids.has(item.id)
      ? [
          {
            id: item.id,
            version: item.version,
            kind: "created-item",
            label: item.work.name,
            description: item.work.description,
            creatorAvatarId: item.work.creatorAvatarId,
            state: { displayed: false },
          },
        ]
      : [],
  );
  const objects = [...content.entities, ...extra];
  const sources = societyObjectSources(world, agentId, objects);
  return {
    ...base,
    place: {
      ...base.place,
      label: creationPlaceLabel(world, base.place.id) ?? base.place.label,
    },
    exits: base.exits.map((exit) => ({
      ...exit,
      label: creationPlaceLabel(world, exit.id) ?? exit.label,
    })),
    creation,
    entities: [
      ...base.entities,
      ...privateDisplays,
      ...objects.map((entry) => {
        const source = sources.get(entry.id);
        return {
          ...entry,
          revision: entry.version,
          ...(source && { source }),
        };
      }),
    ],
    availableActions: [
      ...base.availableActions,
      ...(content.availableActions ?? []),
      ...scenes.availableActions,
    ],
    observationId: createHash("sha256")
      .update(
        JSON.stringify([
          base.observationId,
          creation,
          privateDisplays,
          [...sources.values()],
        ]),
      )
      .digest("hex"),
  };
}

/** @param {ReturnType<typeof projectCreationRole>} current @param {ReturnType<typeof projectCreationRole>} prior */
export function creationStillVisible(current, prior) {
  const check = (
    /** @type {{id:string}[]|undefined} */ live,
    /** @type {{id:string}[]|undefined} */ seen,
  ) => {
    const present = new Set((live ?? []).map(({ id }) => id));
    return (seen ?? []).every(({ id }) => present.has(id));
  };
  return (
    check(current.creation.scenes.spaces, prior.creation.scenes.spaces) &&
    check(
      current.creation.scenes.activities,
      prior.creation.scenes.activities,
    ) &&
    check(current.creation.scenes.proposals, prior.creation.scenes.proposals) &&
    check(current.creation.items, prior.creation.items) &&
    check(current.creation.entities, prior.creation.entities)
  );
}
