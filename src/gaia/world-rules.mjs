// @ts-check
import { expireActivity } from "./society-activities.mjs";
import { expireGift, expireItemUse, expireProposal } from "./society-items.mjs";
import { expireCreationProposal } from "./creation-scene.mjs";
import { settleCultivatedGrowth } from "./ecology-cultivated-jobs.mjs";
import { settlePlantStage } from "./ecology-growth.mjs";
import { settlePackRule } from "./world-packs.mjs";

/** @typedef {import("./society-state.mjs").State} State */

const rules = {
  activity: expireActivity,
  gift: expireGift,
  use: expireItemUse,
  proposal: expireProposal,
  scene: expireCreationProposal,
  pack: settlePackRule,
  stage: settlePlantStage,
  cultivated: settleCultivatedGrowth,
};
/** @typedef {{kind:"native"|keyof typeof rules,id:string,dueMs:number}} Deadline */

/**
 * The extension stores own their state and rules. Their deadlines share the
 * native clock and ordering, including the durable tie-break between sources.
 * @param {import("node:sqlite").DatabaseSync} db
 */
export function nextWorldDeadline(db) {
  const query = db.prepare(`
    WITH queued AS (
      SELECT id,due_ms AS dueMs,
        CASE WHEN rule='plant.stage-transition@1' THEN 'stage'
          WHEN growth_source IN ('pack','cultivated') THEN growth_source ELSE 'native' END AS kind
      FROM scheduled_rules WHERE blocked=0 AND due_ms<=:target ORDER BY dueMs,kind,id LIMIT 1
    ), activity AS (
      SELECT id,due_ms AS dueMs FROM society_activities
      WHERE status IN ('open','active') AND due_ms<=:target
      ORDER BY due_ms,id LIMIT 1
    ), gift AS (
      SELECT id,due_ms AS dueMs FROM society_gifts
      WHERE status='pending' AND due_ms<=:target ORDER BY due_ms,id LIMIT 1
    ), item_use AS (
      SELECT CAST(u.rowid AS TEXT) AS id,
        CASE WHEN holder.place_id<>item.place_id OR a.agent_id LIKE 'retired:%'
          THEN min(u.due_ms,:logical) ELSE u.due_ms END AS dueMs
      FROM society_item_uses u JOIN entities holder ON holder.id=u.avatar
      JOIN avatars a ON a.entity_id=u.avatar JOIN entities item ON item.id=u.item
      WHERE u.due_ms<=:target OR holder.place_id<>item.place_id OR a.agent_id LIKE 'retired:%'
      ORDER BY dueMs,id LIMIT 1
    ), proposal AS (
      SELECT id,due_ms AS dueMs FROM society_proposals
      WHERE status='open' AND due_ms<=:target ORDER BY due_ms,id LIMIT 1
    ), scene AS (
      SELECT id,due_ms AS dueMs FROM creation_space_proposals
      WHERE status='open' AND due_ms<=:target ORDER BY due_ms,id LIMIT 1
    )
    SELECT kind,id,dueMs FROM queued
    UNION ALL SELECT 'activity',id,dueMs FROM activity
    UNION ALL SELECT 'gift',id,dueMs FROM gift
    UNION ALL SELECT 'use',id,dueMs FROM item_use
    UNION ALL SELECT 'proposal',id,dueMs FROM proposal
    UNION ALL SELECT 'scene',id,dueMs FROM scene
    ORDER BY dueMs,kind,id LIMIT 1
  `);
  return (/** @type {number} */ logical, /** @type {number} */ target) =>
    /** @type {Deadline|undefined} */ (query.get({ logical, target }));
}

/** @param {State} ctx @param {Exclude<Deadline["kind"],"native">} kind @param {string} id */
export function settleWorldDeadline(ctx, kind, id) {
  rules[kind](ctx, id);
}
