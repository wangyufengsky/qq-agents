// @ts-check
import { importGardenEconomy } from "./property-economy.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {Parameters<typeof importGardenEconomy>[1]} Snapshot */

/** @param {Db} db @param {string} table */
function hasTable(db, table) {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
      .get(table),
  );
}

/** @param {string} kind @returns {Snapshot["ledger"][number]["actor"]["kind"]} */
function ledgerActorKind(kind) {
  if (kind === "agent" || kind === "admin" || kind === "system") return kind;
  throw Error("GAIA_DATABASE_INCOMPATIBLE");
}

/** Read the frozen source database without running the old Garden constructor.
 * @param {Db} db @returns {Snapshot|undefined} */
export function readLegacyGardenEconomy(db) {
  const hasState = hasTable(db, "garden_state");
  const hasLedger = hasTable(db, "garden_ledger");
  const hasHarvests = hasTable(db, "garden_harvests");
  if (!hasState && !hasLedger && !hasHarvests) return undefined;
  if (!hasState || !hasLedger || !hasHarvests)
    throw Error("GAIA_DATABASE_INCOMPATIBLE");
  const state = db
    .prepare("SELECT balance,seeds,fertilizer FROM garden_state WHERE id=1")
    .get();
  if (!state) {
    if (
      db.prepare("SELECT 1 FROM garden_ledger LIMIT 1").get() ||
      db.prepare("SELECT 1 FROM garden_harvests LIMIT 1").get()
    )
      throw Error("GAIA_DATABASE_INCOMPATIBLE");
    return undefined;
  }
  const seeds = JSON.parse(String(state.seeds));
  if (!seeds || typeof seeds !== "object" || Array.isArray(seeds))
    throw Error("GAIA_DATABASE_INCOMPATIBLE");

  const columns = new Set(
    db
      .prepare("PRAGMA table_info(garden_harvests)")
      .all()
      .map(({ name }) => name),
  );
  const plantColumn = columns.has("plant_id") ? "plant_id" : "NULL";
  const metaColumn = columns.has("harvest_meta") ? "harvest_meta" : "NULL";
  const batches =
    db.prepare(`SELECT id,crop_id,planted_by,quality,quantity,harvested_at,last_use,
    ${plantColumn} AS plant_id,${metaColumn} AS harvest_meta FROM garden_harvests ORDER BY rowid`);
  return {
    account: {
      balance: Number(state.balance),
      seeds,
      fertilizer: Number(state.fertilizer),
    },
    harvests: batches.all().map((row) => ({
      id: String(row.id),
      cropId: String(row.crop_id),
      plantedBy: String(row.planted_by),
      quality: String(row.quality),
      quantity: Number(row.quantity),
      harvestedAt: Number(row.harvested_at),
      lastUse: row.last_use == null ? null : String(row.last_use),
      plantId: row.plant_id == null ? null : String(row.plant_id),
      harvestMeta:
        row.harvest_meta == null ? null : JSON.parse(String(row.harvest_meta)),
    })),
    ledger: db
      .prepare(
        "SELECT seq,at,actor_kind,actor_id,action,delta,balance FROM garden_ledger ORDER BY seq",
      )
      .all()
      .map((row) => ({
        seq: Number(row.seq),
        at: Number(row.at),
        actor: {
          kind: ledgerActorKind(String(row.actor_kind)),
          id: String(row.actor_id),
        },
        action: String(row.action),
        delta: Number(row.delta),
        balance: Number(row.balance),
      })),
  };
}

/** The old ledger predates per-command generations. For compatibility only,
 * preserve the actor generation that could read the old receipt at the cut.
 * @param {Db} source
 */
export function readLegacyGardenReceiptFences(source) {
  if (
    !["garden_actions", "garden_state", "home_identities"].every((name) =>
      hasTable(source, name),
    )
  )
    return [];
  return source
    .prepare(
      `
    SELECT h.agent_id,h.generation
    FROM home_identities AS h JOIN garden_state AS s ON s.id=1
    JOIN json_each(s.settings,'$.roles') AS grant ON grant.key=h.agent_id AND grant.value=h.generation
    WHERE h.active=1 AND EXISTS (
      SELECT 1 FROM garden_actions AS a WHERE a.actor_kind='agent' AND a.actor_id=h.agent_id
    )
    ORDER BY h.agent_id
  `,
    )
    .all();
}

/** @param {Db} source @param {Db} destination */
export function migrateLegacyGardenEconomy(source, destination) {
  const snapshot = readLegacyGardenEconomy(source);
  if (!snapshot) return false;
  importGardenEconomy(destination, snapshot);
  const fence = destination.prepare(
    "INSERT INTO property_garden_receipt_fences VALUES(?,?)",
  );
  for (const row of readLegacyGardenReceiptFences(source))
    fence.run(row.agent_id, row.generation);
  if (hasTable(source, "garden_actions")) {
    const save = destination.prepare(
      "INSERT INTO property_garden_actions VALUES(?,?,?,NULL,?,?,?,?,?,?)",
    );
    for (const row of source
      .prepare("SELECT * FROM garden_actions ORDER BY seq")
      .iterate())
      save.run(
        row.seq,
        row.actor_kind,
        row.actor_id,
        row.turn_id,
        row.request_id,
        row.action,
        row.at,
        row.digest,
        row.result,
      );
  }
  if (hasTable(source, "garden_facilities")) {
    const target = destination.prepare(
      "INSERT INTO property_garden_craft_facilities VALUES(?,?,?,?,?,NULL)",
    );
    for (const row of source
      .prepare("SELECT * FROM garden_facilities ORDER BY id")
      .iterate())
      target.run(
        row.id,
        row.built_day,
        row.built_at,
        row.builder_kind,
        row.builder_id,
      );
  }
  if (hasTable(source, "garden_facts")) {
    const target = destination.prepare(
      "INSERT OR IGNORE INTO property_garden_craft_sources VALUES(?,?,?,?)",
    );
    for (const row of source
      .prepare(
        `SELECT json_extract(detail,'$.harvestId') AS harvestId,
      json_extract(detail,'$.leafShape') AS leafShape,json_extract(detail,'$.cropName') AS cropName,
      json_extract(detail,'$.maturedDay') AS maturedDay FROM garden_facts
      WHERE type='harvest' AND json_type(detail,'$.harvestId')='text' ORDER BY id`,
      )
      .iterate())
      target.run(row.harvestId, row.leafShape, row.cropName, row.maturedDay);
  }
  return true;
}
