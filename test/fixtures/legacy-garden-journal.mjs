import { GardenJournal } from "../../src/home/garden-journal.mjs";
const gardenTables = {
  facts: "garden_facts",
  archive: "garden_plant_archive",
  reads: "garden_journal_reads",
  start: "garden_history_start",
  actions: "garden_actions",
  harvests: "garden_harvests",
  events: "garden_events",
  clock: "SELECT clock FROM garden_state WHERE id=1",
};

export class LegacyGardenJournal extends GardenJournal {
  constructor(db) {
    super(db, gardenTables);
  }
  record({ type, clock, plants = [], actor, source, detail = {}, key }) {
    // An old clock-only save can replay growth without retained evidence of the exact crossing.
    const row = this.db
      .prepare(
        `INSERT INTO garden_facts(type,clock,plants,actor_kind,actor_id,source,detail,unique_key)
        SELECT :type, CASE WHEN replay THEN NULL ELSE :clock END, :plants, :actorKind, :actorId,
          CASE WHEN replay THEN 'legacy' ELSE :source END, :detail, :key
        FROM (SELECT EXISTS (
          SELECT 1 FROM garden_history_start
          WHERE legacy=1 AND :source NOT IN ('legacy','system','action') AND :clock < clock
        ) AS replay)
        WHERE 1
        ON CONFLICT(unique_key) DO NOTHING RETURNING id`,
      )
      .get({
        ":type": type,
        ":clock": clock,
        ":plants": JSON.stringify(plants),
        ":actorKind": actor?.kind ?? null,
        ":actorId": actor?.id ?? null,
        ":source": source,
        ":detail": JSON.stringify(detail),
        ":key": key ?? null,
      });
    return Number(row?.id) || undefined;
  }
}
