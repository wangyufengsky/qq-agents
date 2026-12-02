import { prepareGardenCraftFromLots } from "../../src/home/garden-craft.mjs";

/** @param {Database} db */
function harvestLots(db) {
  return db
    .prepare(
      `SELECT lot.id,lot.crop_id,lot.quality,lot.plant_id,lot.harvest_meta,
       CASE WHEN lot.crop_id='lambs-ear' THEN (
         SELECT json_extract(fact.detail,'$.leafShape') FROM garden_facts fact
         WHERE fact.type='harvest' AND json_extract(fact.detail,'$.harvestId')=lot.id
       ) END AS leaf_shape
       FROM garden_harvests lot WHERE lot.quantity>0 ORDER BY lot.rowid`,
    )
    .all()
    .map((row) => ({
      id: String(row.id),
      cropId: String(row.crop_id),
      quality: String(row.quality),
      ...(row.plant_id && { plantId: String(row.plant_id) }),
      ...(typeof row.harvest_meta === "string" && {
        meta: /** @type {HarvestMeta} */ (JSON.parse(row.harvest_meta)),
      }),
      ...(typeof row.leaf_shape === "string" && { leafShape: row.leaf_shape }),
    }));
}

/** @param {Database} db @param {State} state @param {Lot} lot @param {GiftContext} context */
function provenance(db, state, lot, context) {
  const { cropId, quality, plantId, leafShape, meta } = lot;
  const cropName = state.settings.crops[cropId]?.name ?? cropId;
  if (!plantId) return { cropId, cropName, quality };
  const harvest = db
    .prepare(
      `SELECT id,clock,json_extract(detail,'$.maturedDay') AS matured_day,
    json_extract(detail,'$.cropName') AS crop_name FROM garden_facts
    WHERE type='harvest' AND json_extract(detail,'$.harvestId')=?`,
    )
    .get(lot.id);
  const carers =
    harvest?.clock == null
      ? []
      : db
          .prepare(
            `SELECT DISTINCT actor_kind AS kind,actor_id AS id,
      json_extract(detail,'$.actorGeneration') AS generation
    FROM garden_facts AS fact,json_each(fact.plants) AS plant
    WHERE fact.type IN ('planted','water','fertilize') AND fact.clock<=? AND fact.id<?
      AND json_extract(plant.value,'$.plantId')=?
    ORDER BY fact.id`,
          )
          .all(harvest.clock, harvest.id, plantId)
          .flatMap(({ kind, id, generation }) => {
            if (
              typeof id !== "string" ||
              (kind !== "admin" && kind !== "agent")
            )
              return [];
            const carer = context.recipient({ kind, id });
            return carer && carer.generation === generation ? [carer.name] : [];
          });
  return {
    cropId,
    cropName:
      typeof harvest?.crop_name === "string" ? harvest.crop_name : cropName,
    quality,
    plantId,
    ...meta,
    ...(leafShape && { leafShape }),
    ...(typeof harvest?.matured_day === "number" && {
      maturedDay: harvest.matured_day,
    }),
    ...(carers.length && { carers: [...new Set(carers)] }),
  };
}

/** @param {Database} db @param {State} state @param {GiftContext} context
 * @param {{recipeId:string, harvestIds:string[],price:number}} action @param {boolean} hasRack */
export function prepareGardenCraft(db, state, context, action, hasRack) {
  return prepareGardenCraftFromLots(action, hasRack, harvestLots(db), (lot) =>
    provenance(db, state, lot, context),
  );
}
