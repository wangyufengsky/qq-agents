import { DatabaseSync } from "node:sqlite";
import { itemRestrictions } from "../src/gaia/property-state.mjs";

const [file, ...extra] = process.argv.slice(2);
if (!file || extra.length || file === ":memory:") {
  console.error("Usage: node scripts/gaia-property-check.mjs <world.sqlite>");
  process.exit(1);
}

let db;
try {
  db = new DatabaseSync(file, { readOnly: true });
  db.exec("PRAGMA query_only=ON; BEGIN");
  const world = db.prepare("SELECT logical_ms FROM world").get();
  if (!world) throw Error("GAIA_NOT_INITIALIZED");
  const checks = {
    duplicateShelfSlot: `SELECT d.entity_id AS id FROM property_garden_items d
      JOIN society_items i ON i.id=d.entity_id
      WHERE d.slot IS NOT NULL AND (i.owner,d.slot) IN (
        SELECT other.owner, detail.slot FROM property_garden_items detail
        JOIN society_items other ON other.id=detail.entity_id
        WHERE detail.slot IS NOT NULL GROUP BY other.owner,detail.slot HAVING count(*)>1
      )`,
    conflictingDisplay: `SELECT id FROM inventory WHERE
      (slot IS NOT NULL OR display_avatar IS NOT NULL) AND (
        placement<>'stored' OR consumed OR held OR (loaned AND display_avatar IS NOT NULL) OR
        (slot IS NOT NULL AND display_avatar IS NOT NULL) OR
        (display_avatar IS NOT NULL AND display_avatar IS NOT owner_avatar)
      )`,
    conflictingLocation: `SELECT id FROM inventory WHERE
      (placement='public' AND access IS NOT 'public') OR
      (placement='stored' AND (access IS NOT 'private' OR (kind <> 'garden' AND place_id IS NOT owner_room))) OR
      (lifecycle='planted' AND (placement<>'public' OR place_id<>'garden' OR portable))`,
    consumedWithLiveState: `SELECT id FROM inventory WHERE consumed AND
      (held OR loaned OR reserved OR portable OR placement<>'stored')`,
    conflictingLoan: `SELECT l.item AS id FROM property_garden_loans l JOIN inventory i ON i.id=l.item
      WHERE l.owner IS NOT i.owner OR i.placement<>'stored' OR i.held OR i.reserved`,
    staleUse: `SELECT DISTINCT u.item AS id FROM society_item_uses u JOIN inventory i ON i.id=u.item
      LEFT JOIN avatars a ON a.entity_id=u.avatar LEFT JOIN entities e ON e.id=u.avatar
      WHERE i.placement<>'public' OR i.loaned OR i.reserved OR u.due_ms<=(SELECT logical_ms FROM world)
        OR a.agent_id LIKE 'retired:%' OR e.place_id IS NOT i.place_id`,
    staleGift: `SELECT DISTINCT g.item AS id FROM society_gifts g JOIN inventory i ON i.id=g.item
      WHERE g.status='pending' AND (
        g.sender IS NOT i.owner OR g.item_version<>i.version OR i.placement<>'stored' OR i.held OR
        i.loaned OR i.consumed OR g.due_ms<=(SELECT logical_ms FROM world)
      )`,
  };
  const hasTableFollowup = db
    .prepare(
      "SELECT 1 FROM sqlite_schema WHERE name='ecology_garden_table_followups' AND type='table'",
    )
    .get();
  checks.staleLoan = hasTableFollowup
    ? `SELECT l.item AS id FROM property_garden_loans l
      LEFT JOIN ecology_garden_table_followups f ON f.id=l.event_id
      WHERE f.id IS NULL OR f.kind<>'window_lamp' OR f.result IS NOT NULL`
    : "SELECT item AS id FROM property_garden_loans";
  const issues = Object.fromEntries(
    Object.entries(checks).map(([check, sql]) => [
      check,
      db
        .prepare(
          `WITH inventory AS (
      SELECT i.id,i.owner,i.placement,i.portable,e.place_id,e.version,p.access,
        a.room_id AS owner_room,a.entity_id AS owner_avatar,
        d.slot,o.display_avatar,o.lifecycle,CASE WHEN d.entity_id IS NOT NULL THEN 'garden' ELSE 'world' END AS kind,
        ${itemRestrictions}
      FROM society_items i JOIN entities e ON e.id=i.id LEFT JOIN places p ON p.id=e.place_id
      LEFT JOIN property_principals principal ON principal.id=i.owner
      LEFT JOIN avatars a ON a.entity_id=principal.avatar_id
      LEFT JOIN property_garden_items d ON d.entity_id=i.id
      LEFT JOIN pack_objects o ON o.entity_id=i.id
    ) SELECT id FROM (${sql}) ORDER BY id`,
        )
        .all()
        .map(({ id }) => id),
    ]),
  );
  db.exec("COMMIT");
  const consistent = Object.values(issues).every((ids) => ids.length === 0);
  console.log(JSON.stringify({ consistent, issues }, null, 2));
  if (!consistent) process.exitCode = 2;
} catch {
  console.error("GAIA_PROPERTY_CHECK_FAILED");
  process.exitCode = 1;
} finally {
  db?.close();
}
