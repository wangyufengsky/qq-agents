// @ts-check
import { z } from "zod";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import { HomeStore } from "../home/store.mjs";
import { validateSavedBlueprint } from "../home/astral-layout.mjs";
import { checkAstralBlueprintSize } from "../../public/home-space/astral-blueprint.mjs";
import {
  workshopBlueprint,
  workshopStation,
} from "../../public/home-space/astral-workshop-blueprint.mjs";
import {
  tileColumns,
  tileRows,
} from "../../public/home-space/astral-tiles.mjs";
import { astralContentSchemas, loadAstralContent } from "./astral-content.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {import("../../public/home-space/astral-tiles.mjs").PixelRoomBlueprint} Blueprint */
/** @typedef {{label:string,archived:boolean,blueprint:Blueprint}} Template */

const prefix = "astral-workshop:";
const id = z.string().regex(/^workshop-[a-f0-9-]{36}$/);
const label = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value));
const island = astralContentSchemas.island.shape.islands.element.shape;
const draft = z.strictObject({
  version: z.literal(1),
  rows: z.array(z.string().length(tileColumns)).length(tileRows),
  objects: island.objects.unwrap().max(120),
  anchors: island.anchors.max(120),
  access: island.access,
});
const revision = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER - 1);
const operation = {
  id: id.optional(),
  requestId: z.uuid(),
  expectedRevision: revision,
};
const change = z.discriminatedUnion("action", [
  z.strictObject({ ...operation, action: z.literal("save"), label, draft }),
  z.strictObject({ ...operation, action: z.literal("archive"), id }),
]);

export function workshopCatalog() {
  const { blueprints, prefabs, tiles, palette } = loadAstralContent();
  const boards = /** @type {Map<string, Blueprint>} */ (blueprints);
  const objects = new Set([
    ...[...boards.values()].flatMap((board) =>
      board.objects.map(({ ref }) => ref),
    ),
    "sea-bench",
    "warm-lamp",
    "wood-sign",
    "star-planter",
  ]);
  const carts = new Set(
    [...boards.values()].flatMap(({ access }) =>
      access.cart ? [access.cart.ref] : [],
    ),
  );
  const allowed = [...prefabs.values()].filter(
    ({ id }) => objects.has(id) || carts.has(id),
  );
  const refs = new Set([
    "grass",
    "sand",
    "cobble",
    "pier-planks",
    "sea",
    "shore",
    ...allowed.flatMap(({ parts }) => parts.map(({ ref }) => ref)),
  ]);
  return {
    prefabs: allowed,
    tiles: tiles.filter(({ id }) => refs.has(id)),
    palette,
    placeable: [...objects],
  };
}

/** @param {Db} db @param {string} id */
export function readWorkshopTemplate(db, id) {
  const { layoutRevision: revision, layout } = new HomeStore(db).read(
    prefix + id,
    null,
  );
  const template = /** @type {Template|null} */ (layout);
  return template && { id, revision: Number(revision), ...template };
}

/** @param {Db} db */
export function listWorkshopTemplates(db) {
  return db
    .prepare(
      `
    SELECT substr(scene_key,?) AS id, revision,
           json_extract(layout,'$.label') AS label
    FROM habitat_scene_layouts AS latest
    WHERE scene_key GLOB ? AND json_extract(layout,'$.archived')=0
      AND revision=(SELECT MAX(revision) FROM habitat_scene_layouts WHERE scene_key=latest.scene_key)
    ORDER BY label,id
  `,
    )
    .all(prefix.length + 1, prefix + "*")
    .map(({ id, label, revision }) => ({
      id: String(id),
      label: String(label),
      revision: Number(revision),
    }));
}

/** @param {import("../core/runtime.mjs").Runtime & {updateMaintenance?:boolean}} runtime @param {unknown} input @param {{preview?:boolean}} [options] */
export function saveWorkshopTemplate(runtime, input, { preview = false } = {}) {
  if (
    runtime.closed ||
    runtime.updateMaintenance ||
    runtime.maintenance.snapshot().active
  )
    throw Error("UPDATE_IN_PROGRESS");
  const result = change.safeParse(input);
  if (!result.success) throw Error("HOME_SCENE_INVALID");
  const action = result.data;
  const templateId = action.id ?? "workshop-" + action.requestId.toLowerCase();
  const db = runtime.gaia.layoutDatabase();
  const store = new HomeStore(db);
  const key = prefix + templateId;
  const validate = () => {
    const current = readWorkshopTemplate(db, templateId);
    if (current?.archived || (action.id && !current))
      throw Error("HOME_REVISION_CONFLICT");
    if (action.action === "archive") {
      if (!current) throw Error("HOME_REVISION_CONFLICT");
      return {
        label: current.label,
        archived: true,
        blueprint: current.blueprint,
      };
    }
    const catalog = workshopCatalog();
    let blueprint;
    try {
      checkAstralBlueprintSize(JSON.stringify(action.draft));
      if (
        action.draft.objects.some(({ ref }) => !catalog.placeable.includes(ref))
      )
        throw Error("请选择内置摆件。");
      const station = action.draft.anchors.find(
        ({ id }) => id === workshopStation,
      );
      if (
        station?.kind !== "point" ||
        station.required === false ||
        action.draft.access.entry === workshopStation
      )
        throw Error("请设置有效的街坊站位点。");
      blueprint = workshopBlueprint(action.draft, catalog);
    } catch (cause) {
      throw Error("HOME_SCENE_INVALID", { cause });
    }
    return {
      label: action.label,
      archived: false,
      blueprint: validateSavedBlueprint(blueprint, { allowGrid: true }),
    };
  };
  if (preview) {
    if (action.action !== "save") throw Error("HOME_SCENE_INVALID");
    return validate();
  }
  return withImmediateTransaction(db, () => {
    if (store.hasRequestOutside(key, action.requestId, prefix + "*"))
      throw Error("HOME_REQUEST_CONFLICT");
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
    );
    return {
      id: templateId,
      revision: saved.layoutRevision,
      archived: saved.layout.archived,
    };
  });
}
