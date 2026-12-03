// @ts-check
import { createHash } from "node:crypto";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import { state } from "./society-state.mjs";
import { worldPackSchema } from "./pack-protocol.mjs";

/** @typedef {import("./pack-protocol.mjs").WorldPack} WorldPack */
/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {{id:string,version:number,digest:string,status:"installed"|"retired"|"unavailable",manifest:WorldPack}} Pack */

const invalid = () => Error("GAIA_PACK_INVALID");

/** @param {{id:string}[]} rows */
function unique(rows) {
  if (new Set(rows.map(({ id }) => id)).size !== rows.length) throw invalid();
}

/** @param {WorldPack} manifest */
function validateReferences(manifest) {
  const { items, rules, recipes, materials, spaces, activities } = manifest;
  const required = manifest.requires ?? [];
  if (
    required.some((dep) => dep.packId === manifest.packId) ||
    new Set(required.map((dep) => dep.packId)).size !== required.length
  )
    throw invalid();
  for (const list of [items, rules, recipes, materials, spaces, activities])
    unique(list);
  for (const recipe of recipes) {
    unique(recipe.materials);
    if (!items.some(({ id }) => id === recipe.itemId)) throw invalid();
    for (const wanted of recipe.materials) {
      const material = materials.find(({ id }) => id === wanted.id);
      if (!material || wanted.count > material.count) throw invalid();
    }
  }
  if (
    activities.some(({ spaceId }) => !spaces.some(({ id }) => id === spaceId))
  )
    throw invalid();
  if (rules.some(({ itemId }) => !items.find(({ id }) => id === itemId)?.plant))
    throw invalid();
  for (const item of items) {
    if (!item.plant) continue;
    const chain = rules.filter(({ itemId }) => itemId === item.id);
    const transitions = new Map(chain.map((rule) => [rule.from, rule.to]));
    if (!chain.length || transitions.size !== chain.length) throw invalid();
    const visited = new Set();
    let step = item.plant.initial;
    while (step !== item.plant.harvestStage) {
      if (visited.has(step)) throw invalid();
      visited.add(step);
      const to = transitions.get(step);
      if (!to) throw invalid();
      step = to;
    }
    if (visited.size !== chain.length) throw invalid();
  }
}

/** @param {unknown} raw */
export function verifyWorldPack(raw) {
  const parsed = worldPackSchema.safeParse(raw);
  if (!parsed.success) throw invalid();
  const manifest = parsed.data;
  validateReferences(manifest);
  const digest = createHash("sha256")
    .update(JSON.stringify(manifest))
    .digest("hex");
  return { manifest, digest };
}

/** @param {Record<string,import("node:sqlite").SQLOutputValue>} row @returns {Pack} */
function hydrate(row) {
  const { manifest, digest } = verifyWorldPack(
    JSON.parse(String(row.manifest)),
  );
  if (
    row.digest !== digest ||
    row.pack_id !== manifest.packId ||
    row.version !== manifest.version ||
    (row.status !== "installed" && row.status !== "retired")
  )
    throw invalid();
  return {
    id: manifest.packId,
    version: manifest.version,
    digest,
    status: row.status,
    manifest,
  };
}

/** @typedef {Record<string,import("node:sqlite").SQLOutputValue>} PackRow */
/** A damaged declaration stays visible to the operator without contributing executable content.
 * @param {PackRow} row @returns {Pack} */
function readRecord(row) {
  try {
    return hydrate(row);
  } catch (error) {
    if (
      !(error instanceof SyntaxError) &&
      !(error instanceof Error && error.message === "GAIA_PACK_INVALID")
    )
      throw error;
    const id = String(row.pack_id),
      version = Number(row.version);
    return {
      id,
      version,
      digest: String(row.digest),
      status: "unavailable",
      manifest: {
        schemaVersion: 1,
        packId: id,
        version,
        label: id,
        materials: [],
        items: [],
        recipes: [],
        rules: [],
        spaces: [],
        activities: [],
      },
    };
  }
}

/** Resolve each fixed dependency at most once per catalog read, including shared transitive dependencies.
 * @param {Db} db */
function registryReader(db) {
  const query = db.prepare(
    "SELECT * FROM world_packs WHERE pack_id=? AND version=?",
  );
  /** @type {Map<string,Pack|undefined>} */
  const resolved = new Map();
  /** @param {string} id @param {number} version @param {PackRow} [row] @returns {Pack|undefined} */
  function get(id, version, row) {
    const key = id + "@" + version;
    if (resolved.has(key)) return resolved.get(key);
    resolved.set(key, undefined);
    const record = row ?? query.get(id, version);
    if (!record) return undefined;
    const pack = readRecord(record);
    if (
      pack.manifest.requires?.some((dep) => {
        const dependency = get(dep.packId, dep.version);
        return (
          !dependency ||
          dependency.status === "unavailable" ||
          dependency.digest !== dep.digest ||
          (pack.status === "installed" && dependency.status !== "installed")
        );
      })
    )
      pack.status = "unavailable";
    resolved.set(key, pack);
    return pack;
  }
  return get;
}

/** @param {Db} db @param {string} id @param {number} version */
export function packRecord(db, id, version) {
  return registryReader(db)(id, version);
}

/** @param {{db:Db}} world */
export function listWorldPacks(world) {
  state(world);
  if (Number(world.db.prepare("PRAGMA user_version").get()?.user_version) < 5)
    return [];
  const get = registryReader(world.db);
  return world.db
    .prepare("SELECT * FROM world_packs ORDER BY pack_id,version")
    .all()
    .map(
      (row) =>
        /** @type {Pack} */ (
          get(String(row.pack_id), Number(row.version), row)
        ),
    );
}

/** A repaired dependency can release pinned transitions that previously had no valid rule.
 * @param {Db} db */
function recoverPendingRules(db) {
  const get = registryReader(db);
  const affected = db
    .prepare(
      "SELECT DISTINCT p.pack_id,p.pack_version,p.digest FROM scheduled_rules d JOIN pack_objects p USING(entity_id) WHERE d.growth_source='pack' AND d.blocked=1",
    )
    .all();
  for (const row of affected) {
    const pack = get(String(row.pack_id), Number(row.pack_version));
    if (pack && pack.status !== "unavailable" && pack.digest === row.digest)
      db.prepare(
        "UPDATE scheduled_rules SET blocked=0 WHERE growth_source='pack' AND blocked=1 AND entity_id IN (SELECT entity_id FROM pack_objects WHERE pack_id=? AND pack_version=? AND digest=?)",
      ).run(row.pack_id, row.pack_version, row.digest);
  }
}

/** @param {{db:Db}} world @param {unknown} raw */
export function installWorldPack(world, raw) {
  const { manifest, digest } = verifyWorldPack(raw);
  const { packId, version } = manifest;
  return withImmediateTransaction(world.db, () => {
    state(world);
    const get = registryReader(world.db);
    for (const dep of manifest.requires ?? []) {
      const pinned = get(dep.packId, dep.version);
      if (
        !pinned ||
        pinned.status !== "installed" ||
        pinned.digest !== dep.digest
      )
        throw Error("GAIA_PACK_UNAVAILABLE");
    }
    const existing = get(packId, version);
    if (existing) {
      if (existing.status === "unavailable")
        throw Error("GAIA_PACK_UNAVAILABLE");
      if (existing.digest !== digest) throw Error("GAIA_PACK_CONFLICT");
      recoverPendingRules(world.db);
      return existing;
    }
    world.db
      .prepare("INSERT INTO world_packs VALUES(?,?,?,?,'installed')")
      .run(packId, version, digest, JSON.stringify(manifest));
    recoverPendingRules(world.db);
    return /** @type {Pack} */ ({
      id: packId,
      version,
      digest,
      status: "installed",
      manifest,
    });
  });
}

/** @param {{db:Db}} world @param {string} packId @param {number} version */
export function retireWorldPack(world, packId, version) {
  return withImmediateTransaction(world.db, () => {
    state(world);
    const existing = packRecord(world.db, packId, version);
    if (!existing) throw Error("GAIA_PACK_UNAVAILABLE");
    if (
      world.db
        .prepare("SELECT * FROM world_packs WHERE status='installed'")
        .all()
        .some((row) =>
          readRecord(row).manifest.requires?.some(
            (dep) => dep.packId === packId && dep.version === version,
          ),
        )
    )
      throw Error("GAIA_PACK_CONFLICT");
    world.db
      .prepare(
        "UPDATE world_packs SET status='retired' WHERE pack_id=? AND version=?",
      )
      .run(packId, version);
    return { ...existing, status: "retired" };
  });
}
