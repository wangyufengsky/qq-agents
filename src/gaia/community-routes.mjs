// @ts-check

/** @param {import("node:sqlite").DatabaseSync} db @param {string} room */
export function connectLivingToRoom(db, room) {
  db.prepare(
    `
    INSERT OR IGNORE INTO connections(from_id,to_id)
    SELECT 'living',? WHERE EXISTS (SELECT 1 FROM places WHERE id='living' AND access='public')
    UNION ALL
    SELECT ?,'living' WHERE EXISTS (SELECT 1 FROM places WHERE id='living' AND access='public')
  `,
  ).run(room, room);
}

/** @param {import("node:sqlite").DatabaseSync} db */
export function connectLivingToHallNeighbors(db) {
  // Keep the direction of imported hall connections when adding living routes.
  db.exec(`
    INSERT OR IGNORE INTO connections(from_id,to_id)
    SELECT 'living',c.to_id FROM connections c JOIN places p ON p.id=c.to_id
    WHERE c.from_id='hall' AND p.access='public' AND p.id NOT IN ('living','hall')
      AND EXISTS (SELECT 1 FROM places WHERE id='living' AND access='public')
    UNION ALL
    SELECT c.from_id,'living' FROM connections c JOIN places p ON p.id=c.from_id
    WHERE c.to_id='hall' AND p.access='public' AND p.id NOT IN ('living','hall')
      AND EXISTS (SELECT 1 FROM places WHERE id='living' AND access='public');
  `);
}
