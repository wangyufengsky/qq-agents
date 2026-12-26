// @ts-check
import { readFileSync } from "node:fs";
import { z } from "zod";
import { checkAstralBlueprintSize } from "../../public/home-space/astral-blueprint.mjs";
import { compatibleNpcTraits } from "../../public/home-space/astral-workshop-npc-rules.mjs";
import {
  astralContentIdPattern,
  astralAnchorKinds,
  astralTerrainSymbolPattern,
  tileSize,
  validatePixelBlueprint,
  validatePixelCatalog,
} from "../../public/home-space/astral-tiles.mjs";

const id = z.string().regex(astralContentIdPattern);
const label = z.string().trim().min(1).max(60);
const text = z.string().trim().min(1).max(500);
const version = z.literal(1);
const anchorRef = z.string().refine((ref) => {
  const parts = ref.split("/");
  return (
    parts.length === 2 &&
    parts.every((part) => astralContentIdPattern.test(part))
  );
});
const actions = z
  .array(
    z.discriminatedUnion("type", [
      z.strictObject({ type: z.literal("move"), anchor: anchorRef }),
      z.strictObject({ type: z.literal("say"), text }),
      z.strictObject({
        type: z.literal("trade"),
        character: id,
        anchor: anchorRef.optional(),
      }),
      z.strictObject({ type: z.literal("remember"), text }),
      z.strictObject({ type: z.literal("schedule"), event: id }),
      z.strictObject({ type: z.literal("forage"), anchor: anchorRef }),
    ]),
  )
  .max(60);
const personality = z.union([
  z.array(id).max(2),
  z.strictObject({ from: z.array(id).min(2).max(100) }),
]);
const character = {
  traits: personality.optional(),
  actions: actions.optional(),
  persona: z.string().min(1).max(200).optional(),
};
const routine = z.strictObject({
  hour: z.number().min(0).lt(24),
  activity: z.enum([
    "closed",
    "trade",
    "settling",
    "forage",
    "roost",
    "hosting",
    "brewing",
    "tidying",
    "handoff",
    "home",
    "watching",
    "strolling",
  ]),
  anchor: anchorRef,
  rainAnchor: anchorRef.optional(),
});
const point = z.tuple([z.number().int(), z.number().int()]);
const prefab = z.strictObject({
  id,
  label: label.optional(),
  parts: z.array(
    z.strictObject({
      shape: z.literal("tile"),
      ref: id,
      at: point,
      layer: z.enum(["ground", "standing", "overhead"]).optional(),
    }),
  ),
  footprint: z.array(z.unknown()).optional(),
  placement: z.literal("pier").optional(),
  lights: z.array(z.unknown()).optional(),
});

export const astralContentSchemas = {
  traits: z.strictObject({
    version,
    traits: z
      .array(
        z.strictObject({
          id,
          label,
          conflictsWith: z.array(id).default([]),
          toneHint: text,
          newsTail: z.string().max(30).optional(),
        }),
      )
      .max(100),
  }),
  character: z.strictObject({
    version,
    templates: z.array(z.strictObject({ id, ...character })).default([]),
    characters: z.array(
      z.strictObject({
        id,
        label,
        kind: z.enum(["human", "animal"]).default("human"),
        template: id.optional(),
        ...character,
        routine: z.array(routine).min(1).max(24).optional(),
        townRoutine: z.array(routine).min(1).max(24).optional(),
        homeAnchor: anchorRef.optional(),
        sprite: id.optional(),
        visitor: z.literal(true).optional(),
        expansion: z.enum(["town", "post", "archipelago"]).optional(),
        trade: z
          .strictObject({
            cropId: id,
            capacity: z.number().int().positive(),
            restockHour: z.number().int().min(0).max(23),
          })
          .optional(),
        forage: z
          .strictObject({
            food: id,
            reward: id,
            giftEvery: z.number().int().min(2).max(20),
          })
          .optional(),
      }),
    ),
  }),
  prefab: z.strictObject({
    version,
    palette: z.array(z.strictObject({ id, hex: z.string() })),
    tiles: z.array(
      z.strictObject({
        id,
        frames: z.array(z.array(z.string())),
        nightFrames: z.array(z.array(z.string())).optional(),
        frameMs: z.number().optional(),
      }),
    ),
    prefabs: z.array(prefab),
  }),
  island: z.strictObject({
    version,
    islands: z.array(
      z.strictObject({
        id,
        label,
        base: z.strictObject({
          legend: z.record(
            z.string().regex(astralTerrainSymbolPattern),
            z.strictObject({
              ref: id,
              terrain: z.enum(["land", "road", "water"]),
            }),
          ),
          rows: z.array(z.string()),
        }),
        objects: z
          .array(
            z.strictObject({
              id,
              ref: id,
              at: point,
              name: label.optional(),
            }),
          )
          .default([]),
        anchors: z.array(
          z.strictObject({
            id,
            kind: z.enum(astralAnchorKinds),
            at: point,
            label: label.optional(),
            required: z.boolean().optional(),
          }),
        ),
        access: z.strictObject({
          entry: id,
          cart: z.strictObject({ from: id, to: id, ref: id }).optional(),
        }),
      }),
    ),
  }),
  event: z.strictObject({
    version,
    events: z.array(
      z.strictObject({
        id,
        label,
        island: id,
        actor: id.optional(),
        actions,
      }),
    ),
  }),
};

/** @template {{id:string}} T @param {T[]} entries @param {string} kind */
function unique(entries, kind) {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  if (byId.size !== entries.length) throw Error(kind + " · ID 重复");
  return byId;
}

/**
 * @param {{traits:unknown,character:unknown,prefab:unknown,island:unknown,event:unknown}} input
 */
export function validateAstralContent(input) {
  const traits = unique(
    astralContentSchemas.traits.parse(input.traits).traits,
    "traits",
  );
  const roster = astralContentSchemas.character.parse(input.character);
  const templates = unique(roster.templates, "character.templates");
  const characters = unique(roster.characters, "character.characters");
  const art = astralContentSchemas.prefab.parse(input.prefab);
  const prefabs = unique(art.prefabs, "prefab");
  const islands = unique(
    astralContentSchemas.island.parse(input.island).islands,
    "island",
  );
  const events = unique(
    astralContentSchemas.event.parse(input.event).events,
    "event",
  );
  const { tileIds } = validatePixelCatalog({
    palette: art.palette,
    tiles: art.tiles,
    definitions: art.prefabs,
  });
  const anchors = new Set();
  const blueprints = new Map();
  const archipelagoIslands = new Set([
    "mist-hotspring",
    "driftwood-bookshop",
    "sea-glass-kiln",
    "tidal-cove",
    "windmill-meadow",
  ]);
  for (const island of islands.values()) {
    const refs = new Set(island.objects.map(({ ref }) => ref));
    for (const {
      sprite,
      routine,
      townRoutine,
      visitor,
      expansion,
    } of characters.values())
      if (
        sprite &&
        !visitor &&
        (expansion !== "archipelago" || archipelagoIslands.has(island.id)) &&
        [...(routine ?? []), ...(townRoutine ?? [])].some(
          ({ anchor, rainAnchor }) =>
            [anchor, rainAnchor].some((ref) =>
              ref?.startsWith(island.id + "/"),
            ),
        )
      )
        refs.add(sprite);
    if (island.access.cart) refs.add(island.access.cart.ref);
    const definitions = [...refs].map((ref) => {
      const result = prefabs.get(ref);
      if (!result) throw Error("island · 未知 prefab " + ref);
      return result;
    });
    const { rows, legend } = island.base;
    const usedSymbols = new Set(rows.join(""));
    const terrain = Object.entries(legend);
    if (terrain.some(([, { ref }]) => !tileIds.has(ref)))
      throw Error("island · " + island.id + " 的地形引用未知瓦片");
    const usedTerrain = terrain.filter(([symbol]) => usedSymbols.has(symbol));
    const tileRefs = new Set([
      ...usedTerrain.map(([, { ref }]) => ref),
      ...definitions.flatMap(({ parts }) => parts.map(({ ref }) => ref)),
    ]);
    const blueprint = validatePixelBlueprint({
      version: 1,
      grid: { unit: "tile", size: tileSize },
      base: { rows, legend: Object.fromEntries(usedTerrain) },
      palette: art.palette,
      tiles: art.tiles.filter(({ id }) => tileRefs.has(id)),
      definitions,
      objects: island.objects,
      anchors: island.anchors,
      access: island.access,
    });
    checkAstralBlueprintSize(JSON.stringify(blueprint));
    blueprints.set(island.id, blueprint);
    for (const { id } of island.anchors) anchors.add(island.id + "/" + id);
  }
  for (const trait of traits.values()) {
    if (
      new Set(trait.conflictsWith).size !== trait.conflictsWith.length ||
      trait.conflictsWith.some(
        (other) =>
          other === trait.id ||
          !traits.get(other)?.conflictsWith.includes(trait.id),
      )
    )
      throw Error("traits · " + trait.id + " 的互斥引用无效");
  }

  /** @param {string[]} choices @param {string} owner */
  function checkTraitIds(choices, owner) {
    if (
      new Set(choices).size !== choices.length ||
      choices.some((choice) => !traits.has(choice))
    )
      throw Error("character · " + owner + " 的性格不存在或重复");
  }

  /** @param {z.infer<typeof personality>} selection @param {string} owner */
  function legalTraitPairs(selection, owner) {
    const choices = Array.isArray(selection) ? selection : selection.from;
    checkTraitIds(choices, owner);
    const pairs = choices.flatMap((a, i) =>
      choices
        .slice(i + 1)
        .filter((b) => compatibleNpcTraits(traits.get(a), traits.get(b)))
        .map((b) => [a, b]),
    );
    if (!pairs.length)
      throw Error("character · " + owner + " 没有合法的二性格组合");
    return pairs;
  }

  /** @param {z.infer<typeof actions>} list @param {string} owner */
  function checkActions(list, owner) {
    for (const action of list) {
      if (
        ("anchor" in action && action.anchor && !anchors.has(action.anchor)) ||
        (action.type === "trade" && !characters.has(action.character)) ||
        (action.type === "schedule" && !events.has(action.event))
      )
        throw Error(owner + " · " + action.type + " 的引用不存在");
    }
  }
  for (const template of templates.values()) {
    const selection = template.traits;
    if (Array.isArray(selection) && selection.length < 2)
      checkTraitIds(selection, template.id);
    else if (selection) legalTraitPairs(selection, template.id);
    checkActions(template.actions ?? [], template.id);
  }
  const resolvedCharacters = [];
  for (const entry of characters.values()) {
    for (const routine of [entry.routine, entry.townRoutine]) {
      if (!routine) continue;
      const hours = routine.map(({ hour }) => Math.round(hour * 3_600_000));
      if (
        hours[0] !== 0 ||
        hours.some((hour, i) => i > 0 && hour <= hours[i - 1])
      )
        throw Error("character · 日程须从 0 时开始并按时序排列");
      for (const { anchor, rainAnchor } of routine)
        for (const reference of [anchor, rainAnchor])
          if (
            reference &&
            reference !== "garden/garden" &&
            !anchors.has(reference)
          )
            throw Error("character · 无效日程位置 " + reference);
    }
    if (entry.homeAnchor && !anchors.has(entry.homeAnchor))
      throw Error("character · 无效住所 " + entry.homeAnchor);
    if (entry.sprite && !prefabs.has(entry.sprite))
      throw Error("character · 无效角色外观 " + entry.sprite);
    if (entry.forage && entry.kind !== "animal")
      throw Error("character · 只有动物使用觅食配置");
    const template = entry.template && templates.get(entry.template);
    if (entry.template && !template)
      throw Error("character · 未知模板 " + entry.template);
    const selection = entry.traits ?? (template ? template.traits : undefined);
    const actions =
      entry.actions ?? (template ? template.actions : undefined) ?? [];
    if (entry.actions) checkActions(entry.actions, entry.id);
    if (entry.kind === "animal") {
      const traits = selection ?? [];
      if (!Array.isArray(traits) || traits.length > 1)
        throw Error("character · " + entry.id + " 最多使用一个动物习性");
      checkTraitIds(traits, entry.id);
      resolvedCharacters.push({ ...entry, traits, actions });
    } else {
      if (!selection)
        throw Error("character · " + entry.id + " 需要二性格配置");
      resolvedCharacters.push({
        ...entry,
        persona: entry.persona ?? (template ? template.persona : undefined),
        traits: selection,
        traitPairs: legalTraitPairs(selection, entry.id),
        actions,
      });
    }
  }
  for (const event of events.values()) {
    if (
      !islands.has(event.island) ||
      (event.actor && !characters.has(event.actor))
    )
      throw Error("event · " + event.id + " 的场所或角色不存在");
    checkActions(event.actions, event.id);
  }
  return {
    traits,
    characters: resolvedCharacters,
    prefabs,
    palette: art.palette,
    tiles: art.tiles,
    islands,
    events,
    blueprints,
  };
}

/** @param {keyof typeof astralContentSchemas} kind */
function readContent(kind) {
  return JSON.parse(
    readFileSync(
      new URL("./astral-content/" + kind + ".json", import.meta.url),
      "utf8",
    ),
  );
}

export function loadAstralContent() {
  return validateAstralContent({
    traits: readContent("traits"),
    character: readContent("character"),
    prefab: readContent("prefab"),
    island: readContent("island"),
    event: readContent("event"),
  });
}
