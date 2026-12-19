// @ts-check
import { settleAstralVisitor } from "./astral-visitors.mjs";
import { settleAstralBottle } from "./astral-post.mjs";
import { returnStand } from "./stand-loans.mjs";
import { expireActivity } from "./society-activities.mjs";
import { expireGift, expireItemUse, expireProposal } from "./society-items.mjs";
import { expireCreationProposal } from "./creation-scene.mjs";
import { settleCultivatedGrowth } from "./ecology-cultivated-jobs.mjs";
import { settlePlantStage } from "./ecology-growth.mjs";
import { settlePackRule } from "./world-packs.mjs";
import {
  expireAstralHold,
  settleAstralMeetings,
  settleAstralNpc,
} from "./astral-npcs.mjs";
import {
  settleAstralSeason,
  settleAstralWeatherBoundary,
} from "./astral-town.mjs";

/** @typedef {import("./society-state.mjs").State} State */

import { settleExhibition } from "./exhibitions.mjs";
const rules = {
  "exhibition-open": settleExhibition,
  "exhibition-invite-expire": settleExhibition,
  stand: returnStand,
  activity: expireActivity,
  gift: expireGift,
  use: expireItemUse,
  proposal: expireProposal,
  scene: expireCreationProposal,
  pack: settlePackRule,
  stage: settlePlantStage,
  cultivated: settleCultivatedGrowth,
  "astral-hold": expireAstralHold,
  "astral-bottle": settleAstralBottle,
  "astral-visitor": settleAstralVisitor,
  "astral-npc": settleAstralNpc,
  "astral-meeting": settleAstralMeetings,
  "astral-season": settleAstralSeason,
  "astral-weather": settleAstralWeatherBoundary,
};
/** @typedef {{kind:"native"|"astral-journey"|keyof typeof rules,id:string,dueMs:number}} Deadline */

/**
 * The extension stores own their state and rules. Their deadlines share the
 * native clock and ordering, including the durable tie-break between sources.
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {number} [schemaVersion] Supply the existing schema for an offline snapshot.
 */
export function nextWorldDeadline(db, schemaVersion = 6) {
  const schedules = db
    .prepare(
      "SELECT 1 FROM sqlite_schema WHERE name='society_exhibition_schedules'",
    )
    .get();
  const unifiedGrowth = schemaVersion >= 6;
  const society = schemaVersion >= 4;
  const creation = schemaVersion >= 5;
  const separatePacks = schemaVersion === 5;
  const astral = Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE name='astral_npcs'").get(),
  );
  const meetings =
    astral &&
    db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE name='astral_npc_meeting_due'",
      )
      .get();
  const town = db
    .prepare("SELECT 1 FROM sqlite_schema WHERE name='astral_town_clock'")
    .get();
  // Consecutive calendar windows share a valid endpoint. Weather expires
  // only when the world advances past an endpoint with no admitted successor.
  const gardenWindows =
    town &&
    db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE name='ecology_garden_windows'",
      )
      .get();
  const loans =
    astral &&
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name='property_garden_loans'")
      .get();
  const bottles = db
    .prepare("SELECT 1 FROM sqlite_schema WHERE name='astral_bottles'")
    .get();
  const visitors = db
    .prepare("SELECT 1 FROM sqlite_schema WHERE name='astral_visitor_clock'")
    .get();
  const query = db.prepare(`
    WITH queued AS (
      SELECT id,due_ms AS dueMs,
        ${
          unifiedGrowth
            ? `CASE WHEN rule='plant.stage-transition@1' THEN 'stage'
          WHEN growth_source IN ('pack','cultivated') THEN growth_source ELSE 'native' END`
            : "'native'"
        } AS kind
      FROM scheduled_rules WHERE ${unifiedGrowth ? "blocked=0 AND " : ""}due_ms<=:target
      ORDER BY dueMs,kind,id LIMIT 1
    ) ${
      society
        ? `, activity AS (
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
    )`
        : ""
    }
    ${
      creation
        ? `, scene AS (
      SELECT id,due_ms AS dueMs FROM creation_space_proposals
      WHERE status='open' AND due_ms<=:target ORDER BY dueMs,id LIMIT 1
    )`
        : ""
    }
    ${
      separatePacks
        ? `, pack AS (
      SELECT entity_id AS id,due_ms AS dueMs FROM pack_due
      WHERE blocked=0 AND due_ms<=:target ORDER BY dueMs,id LIMIT 1
    )`
        : ""
    }
    SELECT kind,id,dueMs FROM (
    SELECT kind,id,dueMs FROM queued
    ${schedules ? `UNION ALL SELECT kind,id,due_ms FROM society_exhibition_schedules WHERE due_ms<=:target` : ""}
    ${
      society
        ? `
    UNION ALL SELECT 'activity',id,dueMs FROM activity
    UNION ALL SELECT 'gift',id,dueMs FROM gift
    UNION ALL SELECT 'use',id,dueMs FROM item_use
    UNION ALL SELECT 'proposal',id,dueMs FROM proposal`
        : ""
    }
    ${creation ? "UNION ALL SELECT 'scene',id,dueMs FROM scene" : ""}
    ${separatePacks ? "UNION ALL SELECT 'pack',id,dueMs FROM pack" : ""}
    ${
      astral
        ? `
    UNION ALL SELECT 'astral-hold',id,due_ms FROM astral_npc_holds WHERE status='held' AND due_ms<=:target
    UNION ALL SELECT 'astral-npc',id,due_ms FROM astral_npcs WHERE due_ms<=:target
    UNION ALL SELECT 'astral-journey',avatar,due_ms FROM astral_avatar_journeys WHERE due_ms<=:target`
        : ""
    }
    ${
      loans
        ? `UNION ALL SELECT 'stand',l.event_id,json_extract(e.payload,'$.untilMs')
      FROM property_garden_loans l JOIN events e ON e.seq=CAST(substr(l.event_id,7) AS INTEGER)
      WHERE l.event_id GLOB 'stand:*' AND e.type='society.stand.accepted' AND json_extract(e.payload,'$.untilMs')<=:target`
        : ""
    }
    ${bottles ? "UNION ALL SELECT 'astral-bottle',id,due_ms FROM astral_bottles WHERE status='sailing' AND due_ms<=:target" : ""}
    ${visitors ? "UNION ALL SELECT 'astral-visitor','visit',next_ms FROM astral_visitor_clock WHERE next_ms<=:target" : ""}
    ${meetings ? "UNION ALL SELECT 'astral-meeting',CAST(due_ms AS TEXT),due_ms FROM astral_npc_meeting_due WHERE due_ms<=:target" : ""}
    ${town ? "UNION ALL SELECT 'astral-season',CAST(next_season_ms AS TEXT),next_season_ms FROM astral_town_clock WHERE next_season_ms<=:target" : ""}
    ${
      gardenWindows
        ? `UNION ALL SELECT 'astral-weather','garden-window',dueMs FROM (
      SELECT CASE
        WHEN weather_ms IS NULL THEN max(head.start_world,:logical)
        WHEN head.start_world IS NULL OR head.start_world>weather_ms THEN weather_ms+1
      END AS dueMs
      FROM astral_town_clock LEFT JOIN (
        SELECT start_world FROM ecology_garden_windows ORDER BY end_world LIMIT 1
      ) head ON 1
    ) WHERE dueMs<=:target`
        : ""
    }
    ) ORDER BY dueMs,CASE kind WHEN 'astral-season' THEN 1 WHEN 'astral-npc' THEN 2 WHEN 'astral-meeting' THEN 3 ELSE 0 END,kind,id LIMIT 1
  `);
  return (/** @type {number} */ logical, /** @type {number} */ target) =>
    /** @type {Deadline|undefined} */ (
      query.get(society ? { logical, target } : { target })
    );
}

/** @param {State & {exhibitionRuntime?:any}} ctx @param {keyof typeof rules} kind @param {string} id */
export function settleWorldDeadline(ctx, kind, id) {
  rules[kind](ctx, id);
}
