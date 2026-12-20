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

/** Keep just the current garden choice in the brief. Use the same filtered
 * actions as the full creation view. No timers or ballots live here.
 * @param {ReturnType<typeof projectCreationRole>["creation"]} creation
 * @param {number} now @param {boolean} active */
export function shelfOpportunity(creation, now, active) {
  const { scenes } = creation;
  const plans = scenes.shelfPlans;
  if (!plans) return;
  const proposal = scenes.proposals.find(
    (p) => p.woodNeeded !== undefined && p.status === "open" && p.dueMs > now,
  );
  const draft = plans.drafts[0];
  const at = plans.positions[0];
  if (!proposal && !at) return;
  const chosen = proposal ? proposal.design : draft;
  const view = {
    ...(chosen && { purpose: chosen.purpose, at: chosen.at }),
    observe: { focus: "creation" },
    label: "公共展架",
    ...(!proposal && draft && { name: draft.name, id: draft.id }),
    ...(proposal && {
      id: proposal.id,
      name: proposal.label,
      version: proposal.version,
      dueMs: proposal.dueMs,
      remainingMs: proposal.dueMs - now,
      woodNeeded: proposal.woodNeeded,
      contributed: proposal.contributed,
      ...(plans.changedProposal === proposal.id && {
        changed: true,
        hint: "场地已变，原图纸无法照建。",
      }),
    }),
  };
  if (!active) return view;
  const id = proposal?.id ?? draft?.id;
  const availableActions = scenes.availableActions.filter(
    (a) =>
      "target" in a &&
      a.target === id &&
      ["construct.sponsor", "construct.vote", "construct.withdraw"].includes(
        a.action,
      ),
  );
  const needsWood =
    id &&
    !plans.changedProposal &&
    (!proposal || (proposal.woodNeeded === 1 && !proposal.contributed)) &&
    !availableActions.some((a) => a.action === "construct.sponsor");
  const claim =
    needsWood &&
    creation.availableActions.find(
      (a) =>
        a.action === "materials.claim" &&
        "packId" in a &&
        a.packId === plans.pack.id &&
        a.version === plans.pack.version,
    );
  return {
    ...view,
    availableActions: claim ? [...availableActions, claim] : availableActions,
    ...(!proposal && {
      design: {
        draft: {
          action: "construct.design",
          at,
          templateRevision: plans.templateRevision,
          dryRun: true,
        },
        needs: ["name", "purpose"],
        hint: "先预览。想留下图纸时去掉 dryRun，用新请求号提交。两位居民各出一份木料后表决。",
      },
    }),
  };
}
