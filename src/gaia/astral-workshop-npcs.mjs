// @ts-check
import { z } from "zod";
import { HomeStore } from "../home/store.mjs";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import { containsCredential } from "../core/secrets.mjs";
import {
  astralContentIdPattern,
  pixelPath,
  pixelWalkable,
} from "../../public/home-space/astral-tiles.mjs";
import {
  compatibleNpcTraits,
  npcShifts,
  npcStandingPixels,
} from "../../public/home-space/astral-workshop-npc-rules.mjs";
import {
  astralBlueprintAt,
  astralNpcWitnesses,
  marketPlace,
} from "./astral-npcs.mjs";
import { planPublicAstralRoute } from "./astral-navigation.mjs";
import {
  addPage,
  astralRain,
  astralSky,
  astralWeather,
} from "./astral-town.mjs";
import {
  npcEvent,
  recordNpcMoment,
  recordNpcNews,
} from "./astral-npc-life.mjs";
import { DAY, HOUR } from "./ecology-cultivated.mjs";
import { loadAstralContent } from "./astral-content.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {import("./astral-npcs.mjs").PixelBlueprint} Board */
const prefix = "astral-workshop-npc:";
const npcId = z.string().regex(/^npc-[a-f0-9-]{36}$/);
const keyId = z.string().regex(astralContentIdPattern);
const point = z.strictObject({
  placeId: z.string().regex(/^[a-z0-9][a-z0-9_.:-]{0,127}$/),
  anchorId: keyId,
});
/** @typedef {z.infer<typeof point>} Point */
const line = (/** @type {number} */ limit) =>
  z
    .string()
    .trim()
    .min(1)
    .refine(
      (value) =>
        Array.from(value).length <= limit &&
        !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) &&
        !containsCredential(value),
    );
const draft = z.strictObject({
  label: line(24),
  kind: z.enum(["human", "animal"]),
  persona: z.union([line(120), z.literal("")]),
  sprite: keyId,
  color: keyId,
  traits: z.array(keyId).max(2),
  day: point,
  rain: point.nullable(),
  night: point.nullable(),
});
/** @typedef {z.infer<typeof draft> & {shelter:Point,archived:boolean}} Design */
/** @typedef {Design & {id:string,revision:number}} PublishedNpc */
const operation = {
  id: npcId.optional(),
  requestId: z.uuid(),
  expectedRevision: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER - 1),
};
const change = z.discriminatedUnion("action", [
  z.strictObject({ ...operation, action: z.literal("save"), draft }),
  z.strictObject({ ...operation, action: z.literal("archive"), id: npcId }),
]);

// Use single-tile figures. The slot covers clothing (plumage for the bird).
const slots = new Map([
  ["tea-host", ["茶摊围裙", "7"]],
  ["pastry-chef", ["点心师外衣", "e"]],
  ["night-watcher", ["观星斗篷", "h"]],
  ["sea-poet", ["海边旅衣", "g"]],
  ["sea-botanist", ["采集手衣", "c"]],
  ["tail-bird", ["小尾鸟", "o"]],
  ["spring-keeper", ["汤屋围裙", "9"]],
  ["book-mender", ["修书马甲", "8"]],
  ["glass-artisan", ["玻璃围裙", "t"]],
  ["shell-elder", ["拾贝海衣", "m"]],
  ["meadow-farmer", ["风车马甲", "b"]],
  ["warm-cat", ["狸花猫", "s"]],
  ["shell-gull", ["衔贝白鸥", "o"]],
  ["tide-crab", ["潮池小蟹", "e"]],
]);
const colors = ["roof", "leaf", "rose", "gold", "fabric", "sea-mid", "amber"];
const content = loadAstralContent();
const appearances = content.characters.flatMap(({ sprite, kind }) => {
  const style = sprite && slots.get(sprite);
  const prefab = sprite && content.prefabs.get(sprite);
  return style && prefab
    ? [
        {
          id: prefab.id,
          kind,
          label: style[0],
          slot: style[1],
          parts: prefab.parts,
        },
      ]
    : [];
});
const swatches = content.palette.filter(({ id }) => colors.includes(id));

/** @param {PublishedNpc|Design} npc */
export function workshopNpcPixels(npc) {
  const appearance = appearances.find(({ id }) => id === npc.sprite);
  const color = swatches.find(({ id }) => id === npc.color);
  if (!appearance || !color) throw Error("GAIA_RULE_STATE_INVALID");
  return npcStandingPixels(
    appearance.parts,
    content.tiles,
    content.palette,
    appearance.slot,
    color.hex,
  );
}

/** @param {Db} db @param {string} id @param {number} [revision] @returns {PublishedNpc|null} */
export function readWorkshopNpc(db, id, revision) {
  if (!npcId.safeParse(id).success) return null;
  if (revision !== undefined) {
    const row = db
      .prepare(
        "SELECT layout FROM habitat_scene_layouts WHERE scene_key=? AND revision=?",
      )
      .get(prefix + id, revision);
    return row ? { ...JSON.parse(String(row.layout)), id, revision } : null;
  }
  const { layout, layoutRevision } = new HomeStore(db).read(prefix + id, null);
  return layout && { id, revision: Number(layoutRevision), ...layout };
}

/** @param {Db} db @returns {PublishedNpc[]} */
function activeWorkshopNpcs(db) {
  return db
    .prepare(
      `
    SELECT substr(scene_key,?) AS id, revision,layout
    FROM habitat_scene_layouts AS latest
    WHERE scene_key GLOB ? AND json_extract(layout,'$.archived')=0
      AND revision=(SELECT MAX(revision) FROM habitat_scene_layouts WHERE scene_key=latest.scene_key)
    ORDER BY json_extract(layout,'$.label'),id
  `,
    )
    .all(prefix.length + 1, prefix + "*")
    .map(({ id, revision, layout }) => ({
      id,
      revision: Number(revision),
      ...JSON.parse(String(layout)),
    }));
}

/** @param {Db} db @param {string} placeId */
export function workshopNpcAnchorUses(db, placeId) {
  return activeWorkshopNpcs(db).flatMap((npc) =>
    /** @type {const} */ (["day", "rain", "night"]).flatMap((shift) => {
      const at = shift === "rain" ? npc.shelter : npc[shift];
      return at?.placeId === placeId
        ? [
            {
              id: npc.id,
              label: npc.label,
              shift: npcShifts[shift],
              anchorId: at.anchorId,
            },
          ]
        : [];
    }),
  );
}

/** @param {Board|undefined|null} board @param {string} anchorId */
function reachableAnchor(board, anchorId) {
  const start = board?.anchors.find(({ id }) => id === board.access.entry);
  const target = board?.anchors.find(({ id }) => id === anchorId);
  return board &&
    start &&
    target &&
    pixelPath(pixelWalkable(board), start.at, target.at)
    ? target
    : undefined;
}

/** @param {Db} db @param {Point} from @param {Point} to @param {number} at */
function connected(db, from, to, at) {
  const origin = reachableAnchor(
    astralBlueprintAt(db, from.placeId),
    from.anchorId,
  );
  if (
    !origin ||
    !reachableAnchor(astralBlueprintAt(db, to.placeId), to.anchorId)
  )
    return false;
  return Boolean(
    planPublicAstralRoute(db, {
      origin: from.placeId,
      originAnchor: from.anchorId,
      destination: to.placeId,
      at,
      mode: "walk",
      npc: true,
      waitForWindows: true,
      goal: ({ start }, board) => {
        const goal = reachableAnchor(board, to.anchorId);
        const path =
          start &&
          board &&
          goal &&
          pixelPath(pixelWalkable(board), start, goal.at);
        return path ? { path } : undefined;
      },
    }),
  );
}

/** @param {Db} db @param {string} id */
function labelForIsland(db, id) {
  return String(
    db
      .prepare("SELECT label FROM habitat_world_islands WHERE place_id=?")
      .get(id)?.label ?? id,
  );
}

/** @param {Db} db */
export function workshopNpcCatalog(db) {
  const places = db
    .prepare(
      "SELECT place_id FROM habitat_world_islands ORDER BY label,place_id",
    )
    .all()
    .flatMap(({ place_id }) => {
      const id = String(place_id);
      const board = astralBlueprintAt(db, id);
      if (!board) return [];
      return [
        {
          id,
          label: labelForIsland(db, id),
          anchors: board.anchors
            .filter(({ id }) => reachableAnchor(board, id))
            .map(({ id, label, kind }) => ({ id, label: label ?? id, kind })),
        },
      ];
    });
  return {
    npcs: activeWorkshopNpcs(db).map(({ id, label }) => ({ id, label })),
    places,
    links: db
      .prepare(
        `SELECT from_id AS origin,to_id AS destination FROM connections
      JOIN places a ON a.id=from_id JOIN places b ON b.id=to_id
      WHERE a.access='public' AND b.access='public'`,
      )
      .all(),
    locators: { tea: marketPlace(db) },
    appearances,
    palette: content.palette,
    swatches,
    tiles: content.tiles.filter(({ id }) =>
      appearances.some(({ parts }) => parts.some(({ ref }) => ref === id)),
    ),
    traits: [...content.traits.values()].map(
      ({ id, label, conflictsWith }) => ({ id, label, conflictsWith }),
    ),
  };
}

/** @param {Db} db @param {Design} design @param {number} at */
export function workshopNpcSchedule(db, design, at) {
  const hour = (at % DAY) / HOUR;
  const day = hour >= 6 && hour < 18;
  const weather = day ? astralWeather(db, at) : null;
  const fog = day && astralSky(db, at, weather) === "sea-fog";
  const shelter = day && (astralRain(weather) || fog);
  const target = day ? (shelter ? design.shelter : design.day) : design.night;
  const next = hour < 6 ? 6 : fog ? 9 : day ? 18 : 30;
  return {
    target,
    shelter,
    due: at - (at % DAY) + next * HOUR,
    activity:
      design.kind === "animal"
        ? day && !shelter
          ? "strolling"
          : "roost"
        : day && !shelter
          ? "strolling"
          : "resting",
  };
}

/** @param {import("../core/runtime.mjs").Runtime & {updateMaintenance?:boolean}} runtime
 * @param {unknown} input @param {{preview?:boolean}} [options] */
export function saveWorkshopNpc(runtime, input, { preview = false } = {}) {
  if (
    runtime.closed ||
    runtime.updateMaintenance ||
    runtime.maintenance.snapshot().active
  )
    throw Error("UPDATE_IN_PROGRESS");
  const parsed = change.safeParse(input);
  if (!parsed.success) throw Error("HOME_SCENE_INVALID");
  const action = parsed.data;
  const id = action.id ?? "npc-" + action.requestId.toLowerCase();
  const world = runtime.gaia.publicWorld();
  const { db } = world;
  const key = prefix + id;
  const store = new HomeStore(db);
  const validate = () => {
    const at = world.clockState().logicalMs;
    const current = readWorkshopNpc(db, id);
    if (
      current?.archived ||
      (action.id && !current) ||
      (current?.revision ?? 0) !== action.expectedRevision
    )
      throw Error("HOME_REVISION_CONFLICT");
    if (action.action === "archive")
      return { ...store.read(key, null).layout, archived: true };
    const { draft } = action;
    if (
      !appearances.some(
        (item) => item.id === draft.sprite && item.kind === draft.kind,
      ) ||
      !swatches.some(({ id }) => id === draft.color) ||
      (draft.kind === "animal"
        ? draft.traits.length !== 0
        : draft.traits.length !== 2 ||
          !compatibleNpcTraits(
            content.traits.get(draft.traits[0]),
            content.traits.get(draft.traits[1]),
          ))
    )
      throw Error("HOME_SCENE_INVALID");
    const market = marketPlace(db);
    const tea = market && { placeId: market, anchorId: "tea-stall" };
    const local = astralBlueprintAt(db, draft.day.placeId);
    const from = local?.anchors.find(({ id }) => id === draft.day.anchorId);
    const eaves =
      local &&
      from &&
      local.anchors
        .flatMap((anchor) => {
          if (
            anchor.kind !== "door" &&
            !/屋檐|茶檐|门廊/u.test(anchor.label ?? "")
          )
            return [];
          const path = pixelPath(pixelWalkable(local), from.at, anchor.at);
          return path ? [{ id: anchor.id, steps: path.length }] : [];
        })
        .sort((a, b) => a.steps - b.steps)[0];
    const shelter =
      draft.rain ??
      (tea &&
      connected(db, draft.day, tea, at) &&
      connected(db, tea, draft.day, at)
        ? tea
        : eaves
          ? { ...draft.day, anchorId: eaves.id }
          : draft.day);
    const points = { day: draft.day, rain: shelter, night: draft.night };
    for (const shift of /** @type {const} */ (["day", "rain", "night"])) {
      const point = points[shift];
      if (!point) continue;
      if (
        !db
          .prepare("SELECT 1 FROM habitat_world_islands WHERE place_id=?")
          .get(point.placeId) ||
        !reachableAnchor(
          astralBlueprintAt(db, point.placeId),
          point.anchorId,
        ) ||
        Object.values(points).some(
          (other) => other && !connected(db, other, point, at),
        )
      )
        throw Object.assign(Error("HOME_SCENE_INVALID"), {
          npcShift: npcShifts[shift],
        });
    }
    return { ...draft, shelter, archived: false };
  };
  if (preview) {
    if (action.action !== "save") throw Error("HOME_SCENE_INVALID");
    return world.readSnapshot(() => {
      const design = /** @type {Design} */ (validate());
      return { pixels: workshopNpcPixels(design), shelter: design.shelter };
    });
  }
  const result = withImmediateTransaction(db, () => {
    if (store.hasRequestOutside(key, action.requestId, prefix + "*"))
      throw Error("HOME_REQUEST_CONFLICT");
    // Return a receipt even when the world currently owes time to older events.
    const prior = db
      .prepare(
        "SELECT 1 FROM habitat_scene_operations WHERE scene_key=? AND request_id=?",
      )
      .get(key, action.requestId);
    if (!prior && !world.settleActionTime()) return null;
    const saved = store.commit(
      key,
      {
        expectedRevision: action.expectedRevision,
        requestId: action.requestId,
        layout: action,
      },
      null,
      validate,
      runtime.now(),
      {
        afterWrite(_key, _input, { layoutRevision, layout }) {
          const at = world.clockState().logicalMs;
          const schedule = workshopNpcSchedule(db, layout, at);
          const first = layoutRevision === 1;
          const spawn = schedule.target ?? layout.day;
          if (first)
            db.prepare(
              "INSERT INTO astral_npcs(id,place_id,anchor,activity,due_ms) VALUES(?,?,?,?,?)",
            ).run(
              id,
              spawn.placeId,
              spawn.anchorId,
              schedule.activity,
              schedule.due,
            );
          else if (layout.archived) {
            db.prepare(
              "UPDATE astral_npcs SET activity='away',journey=NULL,footing=NULL,due_ms=? WHERE id=?",
            ).run(Number.MAX_SAFE_INTEGER, id);
          } else {
            // A change owns the next decision; the current walking or sailing leg owns its endpoint.
            db.prepare(
              `UPDATE astral_npcs SET due_ms=min(due_ms,?) WHERE id=?
            AND (journey IS NULL OR json_extract(journey,'$.segment.kind')='wait')`,
            ).run(at, id);
          }
          if (!first)
            db.prepare(
              `UPDATE astral_npc_turns SET status='done',reply=NULL,
            input=json_set(json_remove(input,'$.text'),'$.superseded',1)
            WHERE npc_id=? AND status IN ('pending','claimed')`,
            ).run(id);
          if (!first && !layout.archived) return;
          const place = first
            ? spawn.placeId
            : String(
                db
                  .prepare("SELECT place_id FROM astral_npcs WHERE id=?")
                  .get(id)?.place_id,
              );
          const kind = first ? "settled" : "archived";
          const seq = npcEvent(db, at, "astral.npc-" + kind, place, {
            npc: id,
            revision: layoutRevision,
          });
          addPage(
            db,
            at,
            "workshop:" + id + ":" + kind,
            place,
            first
              ? "岛上新搬来一位街坊，屋檐下亮起灯。"
              : "一位街坊收拾行囊出海，风物仍留岸边。",
          );
          if (first)
            recordNpcMoment(db, {
              seq,
              id,
              at,
              anchor: spawn.anchorId,
              phrase: "在岛上安顿下来，听了一会儿海风。",
              arrival: true,
            });
          const teaPlace = marketPlace(db) ?? place;
          recordNpcNews(
            db,
            seq,
            teaPlace,
            "茶摊",
            first
              ? `茶摊听说，新街坊「${layout.label}」今天搬来${labelForIsland(db, spawn.placeId)}安家了。`
              : `「${layout.label}」暂时乘船去远海走走，大家还记着常聊的近况。`,
            astralNpcWitnesses(db, teaPlace, "tea-stall"),
          );
        },
      },
    );
    return {
      id,
      revision: saved.layoutRevision,
      archived: saved.layout.archived,
    };
  });
  if (!result) throw Error("GAIA_BACKLOG_PENDING");
  return result;
}
