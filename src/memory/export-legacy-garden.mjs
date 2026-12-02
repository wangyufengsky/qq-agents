// @ts-check
import { gardenEvidenceAllowed } from "../gaia/property-gift-evidence.mjs";
import { propertyPrincipalKey } from "../gaia/property-ownership.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @param {Db} db @param {string} name */
function hasTable(db, name) {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
      .get(name),
  );
}

/** Explicit offline exports from a legacy, unpaired source use its original ownership.
 * @param {Db} db @param {Record<string,unknown>} row */
export function legacyGardenExportAllowed(db, row) {
  if (
    row.kind !== "garden.observation" &&
    row.kind !== "garden.item_gift" &&
    row.kind !== "garden.gift"
  )
    return gardenEvidenceAllowed(db, row, false);
  const payload = JSON.parse(String(row.payload));
  const generation = payload?.generation;
  if (
    typeof generation !== "string" ||
    !generation ||
    payload.worldId !== undefined
  )
    return false;
  const hasIdentity = hasTable(db, "home_identities");
  const owned =
    hasIdentity &&
    db
      .prepare(
        "SELECT 1 FROM home_identities WHERE agent_id=? AND generation=? AND active=1",
      )
      .get(String(row.agent_id), generation);
  if (row.kind === "garden.observation") return !hasIdentity || !!owned;
  if (!owned) return false;
  if (row.kind === "garden.item_gift") {
    const owner = propertyPrincipalKey({
      kind: "agent",
      id: String(row.agent_id),
      generation,
    });
    return (
      hasTable(db, "garden_item_transfers") &&
      Boolean(
        db
          .prepare(
            "SELECT 1 FROM garden_item_transfers WHERE id=? AND recipient=?",
          )
          .get(payload.transferId ?? null, owner),
      )
    );
  }
  return (
    hasTable(db, "garden_gifts") &&
    Boolean(
      db
        .prepare(
          "SELECT 1 FROM garden_gifts WHERE id=? AND recipient_kind='agent' AND recipient_id=?",
        )
        .get(payload.giftId ?? null, String(row.agent_id)),
    )
  );
}
