// @ts-check
import { randomUUID } from "node:crypto";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {{kind:"system"|"agent"|"admin",id:string,generation?:string}} Principal */
/** @typedef {{balance:number,seeds:Record<string,number>,fertilizer:number}} Account */
/** @typedef {{kind:"seed",id:string,quantity:number}|{kind:"fertilizer",id?:never,quantity:number}} Stock */
/** @typedef {{id?:string,cropId:string,plantedBy:string,quality:string,quantity:number,harvestedAt:number,plantId?:string|null,harvestMeta?:unknown,lastUse?:string|null,craftSource?:{cropName:string,leafShape?:string,maturedDay?:number}}} Harvest */

export const gardenCommandReceiptsSchema = `
CREATE TABLE property_garden_actions (
  seq INTEGER PRIMARY KEY,
  actor_kind TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_generation TEXT,
  turn_id TEXT,
  request_id TEXT NOT NULL,
  action TEXT NOT NULL,
  at INTEGER NOT NULL,
  digest TEXT NOT NULL,
  result TEXT NOT NULL,
  UNIQUE(actor_kind,actor_id,request_id)
);
CREATE INDEX property_garden_actions_turn ON property_garden_actions(actor_id,turn_id);
CREATE TABLE IF NOT EXISTS property_garden_receipt_fences (
  agent_id TEXT PRIMARY KEY,
  generation TEXT NOT NULL
);
`;

/** An unbound legacy receipt remains historical. Its frozen, still
 * authorized recipient can replay the original input without claiming authorship.
 * @param {Db} db @param {string} agentId @param {string|undefined} generation
 * @param {unknown} recorded
 */
export function gardenReceiptActorMatches(db, agentId, generation, recorded) {
  if (typeof generation !== "string") return false;
  if (recorded != null) return recorded === generation;
  return Boolean(
    db
      .prepare(
        `
    SELECT 1 FROM property_garden_receipt_fences AS f
    JOIN habitat_residents AS r USING(agent_id,generation)
    JOIN ecology_garden_settings AS s ON s.id=1
    JOIN json_each(s.settings,'$.roles') AS grant ON grant.key=f.agent_id AND grant.value=f.generation
    WHERE f.agent_id=? AND f.generation=? AND r.active=1
  `,
      )
      .get(agentId, generation),
  );
}

export const legacyGardenReplay = Symbol("legacyGardenReplay");

/** @param {Db} db @param {string} agentId @param {string} turnId */
export function gardenTurnUsed(db, agentId, turnId) {
  return Number(
    db
      .prepare(
        `SELECT
    (SELECT count(*) FROM property_garden_actions WHERE actor_kind='agent'
     AND actor_id=? AND turn_id=? AND action<>'set_board_note')
    + (SELECT count(*) FROM avatar_receipts r JOIN avatars a ON a.entity_id=r.avatar_id
       WHERE a.agent_id=? AND json_extract(r.result,'$.npcTurn')=?) AS used`,
      )
      .get(agentId, turnId, agentId, turnId)?.used,
  );
}

/** @param {{enabled:boolean,market:boolean}} crop */
export const gardenSeedAvailable = (crop) => crop.enabled && crop.market;

/** @param {unknown} saved @param {unknown} recorded */
export function replayGardenActionReceipt(saved, recorded) {
  const result = { ...JSON.parse(String(saved)), replayed: true };
  if (recorded == null)
    Object.defineProperty(result, legacyGardenReplay, { value: true });
  return result;
}

export const gardenEconomySchema = `
CREATE TABLE property_garden_craft_facilities (
  id TEXT PRIMARY KEY,
  built_day INTEGER NOT NULL,
  built_at INTEGER NOT NULL,
  builder_kind TEXT NOT NULL,
  builder_id TEXT NOT NULL,
  builder_generation TEXT
);
CREATE TABLE property_garden_craft_sources (
  harvest_id TEXT PRIMARY KEY, leaf_shape TEXT, crop_name TEXT, matured_day INTEGER
);
${gardenCommandReceiptsSchema}
CREATE TABLE property_garden_accounts (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  balance INTEGER NOT NULL CHECK(balance>=0)
);
CREATE TABLE property_garden_stock (
  kind TEXT NOT NULL CHECK(kind IN ('seed','fertilizer')),
  id TEXT NOT NULL CHECK((kind='seed' AND id<>'') OR (kind='fertilizer' AND id='')),
  quantity INTEGER NOT NULL CHECK(quantity>=0),
  PRIMARY KEY(kind,id)
);
CREATE TABLE property_garden_ledger (
  seq INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  actor_kind TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_generation TEXT,
  action TEXT NOT NULL,
  delta INTEGER NOT NULL,
  balance INTEGER NOT NULL CHECK(balance>=0)
);
CREATE TABLE property_garden_harvests (
  id TEXT PRIMARY KEY,
  crop_id TEXT NOT NULL,
  planted_by TEXT NOT NULL,
  quality TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK(quantity>=0),
  harvested_at INTEGER NOT NULL,
  last_use TEXT,
  plant_id TEXT,
  harvest_meta TEXT
);
`;

/** @param {Db} db */
function assertTransaction(db) {
  // Ecology and property participate in the caller's single write transaction.
  if (!db.isTransaction) throw Error("GAIA_RULE_STATE_INVALID");
}

/** @param {number} value @param {number} [minimum] */
function integer(value, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum)
    throw Error("GAIA_RULE_STATE_INVALID");
}

/** @param {Db} db */
function balanceOf(db) {
  const row = db
    .prepare("SELECT balance FROM property_garden_accounts WHERE singleton=1")
    .get();
  if (!row) throw Error("GARDEN_NOT_INITIALIZED");
  return Number(row.balance);
}

/** @param {Db} db @param {Account} account */
export function initializeGardenEconomy(db, account) {
  assertTransaction(db);
  integer(account.balance);
  db.prepare("INSERT INTO property_garden_accounts VALUES(1,?)").run(
    account.balance,
  );
  const stock = db.prepare("INSERT INTO property_garden_stock VALUES(?,?,?)");
  for (const [id, quantity] of Object.entries(account.seeds)) {
    integer(quantity);
    stock.run("seed", id, quantity);
  }
  integer(account.fertilizer);
  stock.run("fertilizer", "", account.fertilizer);
}

/** @param {Db} db @param {{account:Account,harvests:(Harvest & {id:string})[],ledger:{seq:number,at:number,actor:Principal,action:string,delta:number,balance:number}[]}} snapshot */
export function importGardenEconomy(db, { account, harvests, ledger }) {
  assertTransaction(db);
  initializeGardenEconomy(db, account);
  for (const harvest of harvests) addGardenHarvest(db, harvest);
  const save = db.prepare(`INSERT INTO property_garden_ledger
    (seq,at,actor_kind,actor_id,actor_generation,action,delta,balance) VALUES(?,?,?,?,?,?,?,?)`);
  for (const { seq, at, actor, action, delta, balance } of ledger) {
    integer(seq, 1);
    integer(balance);
    if (!Number.isSafeInteger(delta)) throw Error("GAIA_RULE_STATE_INVALID");
    save.run(
      seq,
      at,
      actor.kind,
      actor.id,
      actor.generation ?? null,
      action,
      delta,
      balance,
    );
  }
}

/** @param {Db} db @returns {Account} */
export function readGardenEconomy(db) {
  const balance = balanceOf(db);
  const entries = db
    .prepare("SELECT kind,id,quantity FROM property_garden_stock ORDER BY id")
    .all();
  return {
    balance,
    seeds: Object.fromEntries(
      entries
        .filter(({ kind }) => kind === "seed")
        .map(({ id, quantity }) => [id, Number(quantity)]),
    ),
    fertilizer: Number(
      entries.find(({ kind }) => kind === "fertilizer")?.quantity ?? 0,
    ),
  };
}

/** @param {Db} db @param {{actor:Principal,at:number,action:string,delta:number}} adjustment */
export function postGardenBalance(db, { actor, at, action, delta }) {
  assertTransaction(db);
  const current = balanceOf(db);
  if (!delta) return current;
  const balance = current + delta;
  if (balance < 0) throw Error("GARDEN_BALANCE_LOW");
  if (!Number.isSafeInteger(balance) || !Number.isSafeInteger(delta))
    throw Error("GARDEN_BALANCE_OVERFLOW");
  db.prepare(
    "UPDATE property_garden_accounts SET balance=? WHERE singleton=1",
  ).run(balance);
  db.prepare(
    `INSERT INTO property_garden_ledger(at,actor_kind,actor_id,actor_generation,action,delta,balance)
     VALUES(?,?,?,?,?,?,?)`,
  ).run(
    at,
    actor.kind,
    actor.id,
    actor.generation ?? null,
    action,
    delta,
    balance,
  );
  return balance;
}

/** @param {Db} db @param {Stock} stock @param {number} delta @param {string} unavailable */
function changeStock(db, { kind, id = "", quantity }, delta, unavailable) {
  assertTransaction(db);
  integer(quantity, 1);
  const stored = db
    .prepare("SELECT quantity FROM property_garden_stock WHERE kind=? AND id=?")
    .get(kind, id);
  const next = Number(stored?.quantity ?? 0) + quantity * delta;
  if (next < 0) throw Error(unavailable);
  integer(next);
  db.prepare(
    `INSERT INTO property_garden_stock VALUES(?,?,?)
     ON CONFLICT(kind,id) DO UPDATE SET quantity=excluded.quantity`,
  ).run(kind, id, next);
  return next;
}

/** @param {Db} db @param {Stock} stock */
export function creditGardenStock(db, stock) {
  return changeStock(db, stock, 1, "GARDEN_STOCK_UNAVAILABLE");
}

/** @param {Db} db @param {Stock} stock */
export function consumeGardenStock(db, stock) {
  return changeStock(db, stock, -1, "GARDEN_STOCK_UNAVAILABLE");
}

/** @param {Db} db @param {{actor:Principal,at:number,cropId:string,autoBuyPrice?:number}} input */
export function consumeGardenSeed(db, { actor, at, cropId, autoBuyPrice }) {
  assertTransaction(db);
  const row = db
    .prepare(
      "SELECT quantity FROM property_garden_stock WHERE kind='seed' AND id=?",
    )
    .get(cropId);
  if (Number(row?.quantity ?? 0) > 0)
    return consumeGardenStock(db, { kind: "seed", id: cropId, quantity: 1 });
  if (autoBuyPrice === undefined) throw Error("GARDEN_SEED_UNAVAILABLE");
  integer(autoBuyPrice);
  postGardenBalance(db, {
    actor,
    at,
    action: "buy_seed_and_plant",
    delta: -autoBuyPrice,
  });
  return 0;
}

/** @param {Db} db @param {{quantity?:number}} [input] */
export function consumeGardenFertilizer(db, { quantity = 1 } = {}) {
  return consumeGardenStock(db, { kind: "fertilizer", quantity });
}

/** @param {Db} db @param {Harvest} harvest */
export function addGardenHarvest(
  db,
  {
    id = randomUUID(),
    cropId,
    plantedBy,
    quality,
    quantity,
    harvestedAt,
    plantId,
    harvestMeta,
    lastUse,
    craftSource,
  },
) {
  assertTransaction(db);
  integer(quantity);
  db.prepare(
    `INSERT INTO property_garden_harvests(id,crop_id,planted_by,quality,quantity,harvested_at,plant_id,harvest_meta,last_use)
     VALUES(?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    cropId,
    plantedBy,
    quality,
    quantity,
    harvestedAt,
    plantId ?? null,
    harvestMeta == null ? null : JSON.stringify(harvestMeta),
    lastUse ?? null,
  );
  if (craftSource)
    db.prepare("INSERT INTO property_garden_craft_sources VALUES(?,?,?,?)").run(
      id,
      craftSource.leafShape ?? null,
      craftSource.cropName,
      craftSource.maturedDay ?? null,
    );
  return id;
}

/** @param {Db} db @param {{id:string,quantity:number,use:string}} input */
export function consumeGardenHarvest(db, { id, quantity, use }) {
  assertTransaction(db);
  integer(quantity, 1);
  const harvest = db
    .prepare("SELECT * FROM property_garden_harvests WHERE id=?")
    .get(id);
  if (!harvest || Number(harvest.quantity) < quantity)
    throw Error("GARDEN_STOCK_UNAVAILABLE", {
      cause: {
        available: harvest?.quantity ?? 0,
        lastUse: harvest?.last_use ?? null,
      },
    });
  const remaining = Number(harvest.quantity) - quantity;
  db.prepare(
    "UPDATE property_garden_harvests SET quantity=?,last_use=? WHERE id=?",
  ).run(remaining, use, id);
  return {
    ...harvest,
    crop_id: String(harvest.crop_id),
    quality: String(harvest.quality),
    quantity: remaining,
    last_use: use,
  };
}
