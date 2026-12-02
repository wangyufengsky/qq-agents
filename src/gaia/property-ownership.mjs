// @ts-check
import { giftShelfCapacity } from "../../public/garden-art/gifts.js";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {{kind:"agent"|"admin"|"archive",id:string,generation:string}} Principal */

export const propertyOwnershipSchema = `
CREATE TABLE property_principals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('agent','admin','archive')),
  identity TEXT NOT NULL,
  generation TEXT NOT NULL,
  avatar_id TEXT UNIQUE REFERENCES avatars(entity_id),
  UNIQUE(kind,identity,generation)
);
CREATE TABLE property_garden_items (
  entity_id TEXT PRIMARY KEY REFERENCES society_items(id),
  original_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  usable INTEGER NOT NULL CHECK(usable IN (0,1)),
  consumed INTEGER NOT NULL CHECK(consumed IN (0,1)),
  source_id TEXT,
  slot INTEGER CHECK(slot BETWEEN 1 AND ${giftShelfCapacity}),
  description TEXT NOT NULL,
  public_note TEXT NOT NULL,
  event_note TEXT NOT NULL,
  craft_meta TEXT
);
CREATE TABLE property_transfers (
  id TEXT PRIMARY KEY,
  item TEXT NOT NULL REFERENCES society_items(id),
  giver TEXT NOT NULL REFERENCES property_principals(id),
  recipient TEXT NOT NULL REFERENCES property_principals(id),
  source TEXT NOT NULL,
  result TEXT NOT NULL,
  at INTEGER NOT NULL,
  delivery_live INTEGER NOT NULL DEFAULT 0 CHECK(delivery_live IN (0,1)),
  CHECK(giver<>recipient)
);
CREATE INDEX property_transfers_recipient ON property_transfers(recipient,at);
CREATE TABLE property_garden_loans (
  item TEXT PRIMARY KEY REFERENCES society_items(id),
  event_id TEXT NOT NULL,
  owner TEXT NOT NULL REFERENCES property_principals(id)
);
CREATE INDEX property_garden_loans_event ON property_garden_loans(event_id);
CREATE TABLE property_garden_batch_transfers (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  harvest_id TEXT NOT NULL REFERENCES property_garden_harvests(id),
  giver_kind TEXT NOT NULL,
  giver_id TEXT NOT NULL,
  recipient_kind TEXT NOT NULL,
  recipient_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK(quantity>0),
  input_batch_id TEXT
);
CREATE TABLE property_garden_received_batches (
  id TEXT PRIMARY KEY,
  transfer_id TEXT NOT NULL UNIQUE REFERENCES property_garden_batch_transfers(id),
  source_harvest_id TEXT NOT NULL REFERENCES property_garden_harvests(id),
  owner TEXT NOT NULL REFERENCES property_principals(id),
  crop_id TEXT NOT NULL,
  quality TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK(quantity>=0),
  last_use TEXT
);
CREATE TABLE property_garden_gift_spend (
  day INTEGER NOT NULL,
  agent_id TEXT NOT NULL,
  used INTEGER NOT NULL CHECK(used>=0),
  PRIMARY KEY(day,agent_id)
);
`;

/** @param {Principal} principal */
export function propertyPrincipalKey({ kind, id, generation }) {
  return JSON.stringify([kind, id, generation]);
}

/** @param {string} key @returns {Principal} */
export function legacyPropertyPrincipal(key) {
  const value = JSON.parse(key);
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    !["agent", "admin"].includes(value[0]) ||
    typeof value[1] !== "string" ||
    !value[1] ||
    typeof value[2] !== "string" ||
    !value[2]
  )
    throw Error("GAIA_DATABASE_INCOMPATIBLE");
  return { kind: value[0], id: value[1], generation: value[2] };
}

/** @param {Db} db @param {Principal} principal @param {string|null} [avatarId] */
export function registerPropertyPrincipal(db, principal, avatarId = null) {
  if (!db.isTransaction) throw Error("GAIA_RULE_STATE_INVALID");
  const key = propertyPrincipalKey(principal);
  db.prepare(
    `INSERT INTO property_principals(id,kind,identity,generation,avatar_id) VALUES(?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET avatar_id=excluded.avatar_id
     WHERE property_principals.avatar_id IS NULL AND excluded.avatar_id IS NOT NULL`,
  ).run(key, principal.kind, principal.id, principal.generation, avatarId);
  const stored = db
    .prepare("SELECT avatar_id FROM property_principals WHERE id=?")
    .get(key);
  if (avatarId && stored?.avatar_id !== avatarId)
    throw Error("GAIA_DATABASE_INCOMPATIBLE");
  return key;
}

/** @param {Db} db @param {string} avatarId */
export function propertyPrincipalForAvatar(db, avatarId) {
  return db
    .prepare("SELECT id FROM property_principals WHERE avatar_id=?")
    .get(avatarId)?.id;
}

/** @param {Db} db @param {string} avatarId */
export function ownerForBoundAvatar(db, avatarId) {
  const source = db
    .prepare("SELECT agent_id,generation FROM avatars WHERE entity_id=?")
    .get(avatarId);
  if (!source) throw Error("GAIA_AVATAR_UNBOUND");
  return registerAvatarOwner(
    db,
    avatarId,
    String(source.agent_id),
    typeof source.generation === "string" ? source.generation : null,
  );
}

/** @param {Db} db @param {string} avatarId @param {string} agentId @param {string|null} generation */
export function registerAvatarOwner(db, avatarId, agentId, generation) {
  const owner =
    generation && !agentId.startsWith("retired:")
      ? /** @type {const} */ ({ kind: "agent", id: agentId, generation })
      : /** @type {const} */ ({
          kind: "archive",
          id: avatarId,
          generation: generation ?? "unrecorded",
        });
  const existing = db
    .prepare(
      "SELECT id,kind,generation FROM property_principals WHERE avatar_id=?",
    )
    .get(avatarId);
  const key = propertyPrincipalKey(owner);
  if (existing?.id === key) return key;
  if (existing && agentId.startsWith("retired:")) return String(existing.id);
  if (existing) {
    // Embodiment only adopts a generationless avatar through its own host boundary.
    if (
      !generation ||
      existing.kind !== "archive" ||
      existing.generation !== "unrecorded"
    )
      throw Error("GAIA_DATABASE_INCOMPATIBLE");
    db.prepare("UPDATE property_principals SET avatar_id=NULL WHERE id=?").run(
      existing.id,
    );
    registerPropertyPrincipal(db, owner, avatarId);
    for (const [table, field] of [
      ["society_items", "owner"],
      ["society_gifts", "sender"],
      ["society_gifts", "recipient"],
      ["property_transfers", "giver"],
      ["property_transfers", "recipient"],
      ["property_garden_loans", "owner"],
    ])
      db.prepare(`UPDATE ${table} SET ${field}=? WHERE ${field}=?`).run(
        key,
        existing.id,
      );
    return key;
  }
  return registerPropertyPrincipal(db, owner, avatarId);
}

/** Requires a dedicated schema upgrade connection with FK enforcement disabled
 * before BEGIN. Recheck every reference once the two tables have been rebuilt.
 * @param {Db} db */
export function upgradePropertyOwnership(db) {
  if (
    !db.isTransaction ||
    db.prepare("PRAGMA foreign_keys").get()?.foreign_keys !== 0
  )
    throw Error("GAIA_RULE_STATE_INVALID");
  db.exec(propertyOwnershipSchema);
  const owners = db
    .prepare(
      "SELECT entity_id,agent_id,generation FROM avatars ORDER BY entity_id",
    )
    .all();
  for (const row of owners) {
    const avatar = String(row.entity_id);
    // Earlier avatars lacked a generation. A retired alias also need not prove
    // the original agent ID. Neither row authorizes a current agent by name.
    registerPropertyPrincipal(
      db,
      row.generation && !String(row.agent_id).startsWith("retired:")
        ? {
            kind: "agent",
            id: String(row.agent_id),
            generation: String(row.generation),
          }
        : {
            kind: "archive",
            id: avatar,
            generation: String(row.generation ?? "unrecorded"),
          },
      avatar,
    );
  }
  db.exec(`
    CREATE TABLE society_items_next (
      id TEXT PRIMARY KEY REFERENCES entities, owner TEXT REFERENCES property_principals(id),
      placement TEXT NOT NULL CHECK(placement IN ('public','stored')),
      item_type TEXT NOT NULL, use_limit INTEGER NOT NULL, portable INTEGER NOT NULL CHECK(portable IN (0,1)),
      origin_seq INTEGER REFERENCES events, CHECK(placement='public' OR owner IS NOT NULL)
    );
    INSERT INTO society_items_next
    SELECT i.id,p.id,i.placement,i.item_type,i.use_limit,i.portable,i.origin_seq
    FROM society_items i LEFT JOIN property_principals p ON p.avatar_id=i.owner;
    DROP TABLE society_items;
    ALTER TABLE society_items_next RENAME TO society_items;

    CREATE TABLE society_gifts_next (
      id TEXT PRIMARY KEY,
      item TEXT NOT NULL REFERENCES society_items,
      sender TEXT NOT NULL REFERENCES property_principals(id),
      recipient TEXT NOT NULL REFERENCES property_principals(id),
      item_version INTEGER NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL CHECK(status IN ('pending','accepted','declined','canceled','expired')),
      due_ms INTEGER NOT NULL,
      root_seq INTEGER NOT NULL REFERENCES events,
      CHECK(sender<>recipient)
    );
    INSERT INTO society_gifts_next
    SELECT g.id,g.item,s.id,r.id,g.item_version,g.version,g.status,g.due_ms,g.root_seq
    FROM society_gifts g
    LEFT JOIN property_principals s ON s.avatar_id=g.sender
    LEFT JOIN property_principals r ON r.avatar_id=g.recipient;
    DROP TABLE society_gifts;
    ALTER TABLE society_gifts_next RENAME TO society_gifts;
    CREATE UNIQUE INDEX society_item_gift ON society_gifts(item) WHERE status='pending';
    INSERT INTO property_transfers(id,item,giver,recipient,source,result,at)
      SELECT g.id,g.item,g.sender,g.recipient,'gaia',json_object('eventSeq',e.seq),e.at_ms
      FROM society_gifts g JOIN society_event_audiences a ON a.target=g.id AND a.root_seq=g.root_seq
      JOIN events e ON e.seq=a.seq AND e.type IN ('society.item.delivered','society.item.accepted')
      WHERE g.status='accepted';
  `);
  if (db.prepare("PRAGMA foreign_key_check").get())
    throw Error("GAIA_DATABASE_INCOMPATIBLE");
}
