// @ts-check
import { makeExhibit, displayedItem } from "./exhibitions.mjs";
import { shelfRules } from "./society-items.mjs";
import { DAY } from "./ecology-cultivated.mjs";
import { shelfId } from "./shelf-construction.mjs";
import { deny, fact, local } from "./society-state.mjs";

/** @typedef {import("./society-state.mjs").Context & {exhibit?:import("./exhibitions.mjs").Access}} Context */
/** @typedef {import("node:sqlite").DatabaseSync} Db */

/** @param {Db} db */
function submissions(db) {
  return db
    .prepare(
      `SELECT e.seq,e.payload FROM events e JOIN society_event_audiences a USING(seq)
 WHERE e.type='society.shelf.submitted' AND NOT EXISTS(
 SELECT 1 FROM society_event_audiences w JOIN events withdrawn USING(seq)
 WHERE w.root_seq=e.seq AND withdrawn.type='society.shelf.withdrawn')
 ORDER BY e.seq`,
    )
    .all()
    .map((row) => ({
      entry: JSON.parse(String(row.payload)),
      seq: Number(row.seq),
    }));
}

/** @param {Pick<Context,"db"|"eligible"|"exhibit">} ctx @param {string} place @param {string} [avatar] */
export function displayShelf(ctx, place, avatar) {
  if (place !== "garden") return;
  const row = ctx.db
    .prepare(
      `SELECT json_extract(e.payload,'$.design') AS design,i.id,s.version,(SELECT logical_ms FROM world) AS now FROM society_items i JOIN events e ON i.origin_seq=e.seq JOIN entities s ON s.id=i.id
 WHERE i.id=? AND i.placement='public'`,
    )
    .get(shelfId);
  if (!row) return;
  const { name, at, purpose } = JSON.parse(String(row.design));
  const entries = submissions(ctx.db).flatMap(({ entry }) => {
    const live = displayedItem(ctx, place, entry);
    if (!live) return [];
    return [
      { id: entry.id, ...live, ...(entry.by === avatar && { owned: true }) },
    ];
  });
  const history = shelfRules(ctx.db, shelfId);
  const today = Math.floor(Number(row.now) / DAY) + 1;
  const offset =
    history.rule.shelfMode === "daily" && entries.length
      ? Math.max(0, today - Number(history.rule.effectiveDay)) % entries.length
      : 0;
  return {
    id: shelfId,
    version: Number(row.version),
    name,
    purpose,
    at,
    ...history,
    entries: offset
      ? [...entries.slice(offset), ...entries.slice(0, offset)]
      : entries,
  };
}

/** @param {Context} ctx @param {any} args */
export function shelfAction(ctx, args) {
  const by = ctx.actor.avatar;
  if (args.action === "shelf.withdraw") {
    const prior = submissions(ctx.db).find(
      ({ entry }) => entry.id === args.target && entry.by === by,
    );
    if (!prior) deny();
    const eventSeq = fact(ctx, "society.shelf.withdrawn", {
      target: args.target,
      root: prior.seq,
      publicPlace: "garden",
      members: [by],
    });
    return { target: args.target, eventSeq };
  }
  local(ctx, "garden");
  const shelf = displayShelf(ctx, "garden");
  if (!shelf) deny();
  const entry = makeExhibit(ctx, args.source, "garden");
  if (shelf.entries.some((e) => e.source.id === args.source.id))
    deny("GAIA_SOCIETY_CONFLICT");
  const eventSeq = fact(ctx, "society.shelf.submitted", {
    target: entry.id,
    publicPlace: "garden",
    members: [by],
    payload: entry,
  });
  return { target: entry.id, eventSeq };
}
