// @ts-check
import { evaluateLogic } from "./web-logic.mjs";
import { deny, state } from "./society-state.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {Awaited<ReturnType<typeof prepareWebStep>>} Prepared */

/** @param {any} settings */
export function siteOptions({ logic, rooms, allowRemix, derivedFrom }) {
  return {
    playable: !!logic,
    ...(rooms?.length && { rooms }),
    ...(allowRemix && { allowRemix: true }),
    ...(derivedFrom && { derivedFrom }),
  };
}

/** @param {Db} db @param {string} id */
function site(db, id) {
  const row = db
    .prepare(
      `SELECT id,version,name,author_name AS authorName,description,place_id AS placeId,settings
 FROM web_versions WHERE id=? AND active=1`,
    )
    .get(id);
  if (!row) return;
  const settings = JSON.parse(String(row.settings));
  const { version, name, authorName, description, placeId } = row;
  return {
    site: {
      id,
      version: Number(version),
      name,
      authorName,
      description,
      placeId,
      ...siteOptions(settings),
    },
    settings,
  };
}

/** @param {Db} db @param {string} id @param {number} version @param {string} owner */
function saved(db, id, version, owner) {
  return db
    .prepare(
      "SELECT state,revision FROM web_saves WHERE id=? AND version=? AND owner=?",
    )
    .get(id, version, owner);
}

/** @param {Db} db @param {string} owner @param {{target:string,expectedVersion?:number,actionId?:string,room?:string}} selection */
export async function prepareWebStep(
  db,
  owner,
  { target: id, expectedVersion: version, actionId, room },
) {
  const current = site(db, id);
  if (!current || (version !== undefined && current.site.version !== version))
    return;
  const { site: summary, settings } = current;
  if (room !== undefined) {
    if (!settings.rooms?.includes(room)) return;
    owner = "room:" + room;
  }
  const old = saved(db, id, summary.version, owner);
  const revision = Number(old?.revision ?? 0);
  const base = { site: summary, owner, revision };
  if (!settings.logic)
    return { ...base, page: undefined, error: undefined, state: undefined };
  const script = db
    .prepare("SELECT data FROM web_files WHERE id=? AND version=? AND path=?")
    .get(id, summary.version, settings.logic)?.data;
  if (!(script instanceof Uint8Array)) return;
  const result = await evaluateLogic({
    source: Buffer.from(script).toString("utf8"),
    state: String(old?.state ?? "{}"),
    action: actionId ?? null,
    clock: state({ db }).now,
  });
  return { ...base, ...result };
}

/** @param {Db} db @param {string} id @param {number} version */
export function activeVersion(db, id, version) {
  return !!db
    .prepare("SELECT 1 FROM web_versions WHERE id=? AND version=? AND active=1")
    .get(id, version);
}

// The interpreter runs outside the transaction. Switches of edition and another
// visitor's intervening save must not let a stale result overwrite current play.
/** @param {Db} db @param {string} owner @param {{target:string,expectedVersion:number,room?:string}} args @param {Prepared} step */
export function commitWebStep(
  db,
  owner,
  { target, expectedVersion: version, room },
  step,
) {
  if (room !== undefined) owner = "room:" + room;
  if (
    !step ||
    step.owner !== owner ||
    step.site.id !== target ||
    step.site.version !== version ||
    !activeVersion(db, target, version)
  )
    deny();
  if (step.error) deny(step.error);
  if (!step.page || !step.state) deny();
  if (
    Number(saved(db, target, version, owner)?.revision ?? 0) !== step.revision
  )
    deny("GAIA_VERSION_CONFLICT");
  db.prepare(
    `INSERT INTO web_saves(id,version,owner,state,revision) VALUES(?,?,?,?,?)
 ON CONFLICT(id,version,owner) DO UPDATE SET state=excluded.state, revision=excluded.revision`,
  ).run(target, version, owner, step.state, step.revision + 1);
  return { target, version, ...(room && { room }), page: step.page };
}

/** @param {Db} db @param {any} result */
export function visibleWebStep(db, result) {
  if (
    result.action === "web.act" &&
    result.page &&
    !activeVersion(db, result.target, result.version)
  ) {
    const { page, ...saved } = result;
    return { ...saved, withdrawn: true };
  }
  return result;
}
