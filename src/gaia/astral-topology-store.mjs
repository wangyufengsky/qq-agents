// @ts-check
// Existing kernels can still traverse the shared places and connections.
export const astralTopologySchema = `
CREATE TABLE IF NOT EXISTS habitat_world_islands (
  place_id TEXT PRIMARY KEY REFERENCES places,
  label TEXT NOT NULL,
  event_seq INTEGER NOT NULL UNIQUE REFERENCES events
);
CREATE TABLE IF NOT EXISTS astral_workshop_islands (
  place_id TEXT PRIMARY KEY REFERENCES habitat_world_islands(place_id)
);
CREATE TABLE IF NOT EXISTS habitat_topology_requests (
  request_id TEXT PRIMARY KEY,
  digest TEXT NOT NULL,
  place_id TEXT NOT NULL REFERENCES places
);
CREATE TABLE IF NOT EXISTS habitat_connection_routes (
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  route TEXT NOT NULL CHECK(json_valid(route)),
  PRIMARY KEY(from_id,to_id),
  FOREIGN KEY(from_id,to_id) REFERENCES connections(from_id,to_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS astral_town_expansion (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  street TEXT NOT NULL REFERENCES places,
  reef TEXT NOT NULL REFERENCES places
);
CREATE TABLE IF NOT EXISTS astral_post_expansion (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  place_id TEXT NOT NULL REFERENCES places,
  installed_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS astral_archipelago_expansion (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  hotspring TEXT NOT NULL REFERENCES places,
  bookshop TEXT NOT NULL REFERENCES places,
  kiln TEXT NOT NULL REFERENCES places,
  cove TEXT NOT NULL REFERENCES places,
  windmill TEXT NOT NULL REFERENCES places,
  installed_ms INTEGER NOT NULL
);
`;

/** @param {import("node:sqlite").DatabaseSync} db */
export function townExpansion(db) {
  return /** @type {{street:string,reef:string}|undefined} */ (
    db.prepare("SELECT street,reef FROM astral_town_expansion").get()
  );
}

/** @param {string} placeId */
export function publicBlueprintKey(placeId) {
  return "astral-public:" + placeId;
}

/** @param {import("node:sqlite").DatabaseSync} db @param {string} placeId */
export function routeAnchorIds(db, placeId) {
  const anchors = db
    .prepare(
      `
    SELECT json_extract(r.route,'$.fromAnchorId') AS id
    FROM connections c JOIN habitat_connection_routes r USING(from_id,to_id) WHERE c.from_id=?
    UNION
    SELECT json_extract(r.route,'$.toAnchorId') AS id
    FROM connections c JOIN habitat_connection_routes r USING(from_id,to_id) WHERE c.to_id=?
  `,
    )
    .all(placeId, placeId);
  return anchors.map(({ id }) => id).filter((id) => typeof id === "string");
}

/** @param {import("node:sqlite").DatabaseSync} db */
export function postExpansion(db) {
  const row = db
    .prepare("SELECT place_id,installed_ms FROM astral_post_expansion")
    .get();
  return (
    row && { place: String(row.place_id), installed: Number(row.installed_ms) }
  );
}

/** @param {import("node:sqlite").DatabaseSync} db */
export function archipelagoExpansion(db) {
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE name='astral_archipelago_expansion'",
      )
      .get()
  )
    return undefined;
  const row = db
    .prepare(
      "SELECT hotspring,bookshop,kiln,cove,windmill,installed_ms FROM astral_archipelago_expansion",
    )
    .get();
  return (
    row && {
      hotspring: String(row.hotspring),
      bookshop: String(row.bookshop),
      kiln: String(row.kiln),
      cove: String(row.cove),
      windmill: String(row.windmill),
      installed: Number(row.installed_ms),
    }
  );
}
