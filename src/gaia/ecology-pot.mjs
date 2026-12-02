// @ts-check

import { stageDeadline } from "./ecology-growth.mjs";

export const RULE_VERSION = 1;
const GROWTH_RULE = "plant.grow@1";
const GROWTH_INTERVAL_MS = 1000;

/** @typedef {{id:string, rule:string, entityId:string, dueMs:number}} Due */
/** @typedef {{id:string, kind:string, version:number, state:Record<string,unknown>}} Entity */
/** @typedef {{type:string,target:string,expectedVersion:number,moist:boolean}} PotCommand */
/** @typedef {{type:string,state?:Record<string,unknown>,payload:Record<string,unknown>,next?:Due}} RuleResult */

/** @param {number} atMs @returns {Due} */
function growthDue(atMs) {
  return {
    id: "plant-growth",
    rule: GROWTH_RULE,
    entityId: "plant",
    dueMs: atMs + GROWTH_INTERVAL_MS,
  };
}

/** @param {Record<string,unknown>} input @returns {PotCommand} */
export function normalizeMoistureCommand(input) {
  const { type, target, expectedVersion, moist } = input;
  if (
    type !== "set-moisture" ||
    Reflect.ownKeys(input).length !== 5 ||
    !["type", "requestId", "target", "expectedVersion", "moist"].every((key) =>
      Object.hasOwn(input, key),
    ) ||
    target !== "plant" ||
    typeof expectedVersion !== "number" ||
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 1 ||
    typeof moist !== "boolean"
  )
    throw Error("GAIA_COMMAND_INVALID");
  return { type, target, expectedVersion, moist };
}

/** @param {Entity} entity */
function plantState(entity) {
  const { stage, moist } = entity.state;
  if (
    entity.kind !== "plant" ||
    (stage !== "seed" && stage !== "sprout" && stage !== "flower") ||
    typeof moist !== "boolean"
  )
    throw Error("GAIA_RULE_STATE_INVALID");
  return { stage, moist };
}

/** @param {Pick<PotCommand,"moist">} command @param {Entity} entity @param {number} atMs */
export function setPotMoisture(command, entity, atMs) {
  const { moist } = command;
  if (entity.kind === "potted-plant") {
    const before = /** @type {import("./ecology-growth.mjs").StagedPlant} */ (
      entity.state
    );
    const next = stageDeadline(entity.id, before, atMs);
    return {
      type: "plant.moisture-set",
      state: { ...before, moist },
      payload: { moist },
      next: moist ? next : undefined,
      relatedDueId: next?.id,
      rebindCause: before.moist !== moist,
    };
  }
  const before = plantState(entity);
  const state = { ...before, moist };
  const next = before.stage === "flower" ? undefined : growthDue(atMs);
  return {
    type: "plant.moisture-set",
    state,
    payload: { moist },
    next: moist ? next : undefined,
    relatedDueId: next?.id,
    rebindCause: before.moist !== moist,
  };
}

/** @param {Entity} entity @param {number} atMs @returns {RuleResult} */
function grow(entity, atMs) {
  const before = plantState(entity);
  if (before.stage === "flower") throw Error("GAIA_RULE_STATE_INVALID");
  if (!before.moist)
    return { type: "plant.growth-blocked", payload: { reason: "dry" } };
  const stage = before.stage === "seed" ? "sprout" : "flower";
  return {
    type: "plant.grew",
    state: { stage, moist: true },
    payload: { stage },
    next: stage === "sprout" ? growthDue(atMs) : undefined,
  };
}

/** @type {ReadonlyMap<string, (entity: Entity, atMs: number) => RuleResult>} */
export const RULES = new Map([[GROWTH_RULE, grow]]);
