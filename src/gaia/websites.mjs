// @ts-check
import { commitWebStep, siteOptions } from "./web-play.mjs";
import { creatorName } from "./exhibitions.mjs";
import { deny, expected, fact, outputId } from "./society-state.mjs";

export const websiteSchema = `
CREATE TABLE IF NOT EXISTS web_versions(
 id TEXT NOT NULL, version INTEGER NOT NULL, author TEXT NOT NULL REFERENCES avatars(entity_id),
 author_name TEXT NOT NULL, place_id TEXT NOT NULL REFERENCES places,
 name TEXT NOT NULL, description TEXT NOT NULL, entry TEXT NOT NULL, settings TEXT NOT NULL DEFAULT '{}', active INTEGER NOT NULL,
 PRIMARY KEY(id,version)
);
CREATE TABLE IF NOT EXISTS web_files(
 id TEXT NOT NULL, version INTEGER NOT NULL, path TEXT NOT NULL, data BLOB NOT NULL,
 PRIMARY KEY(id,version,path), FOREIGN KEY (id,version) REFERENCES web_versions
);
CREATE TABLE IF NOT EXISTS web_saves(
  id TEXT NOT NULL,version INTEGER NOT NULL,owner TEXT NOT NULL,state TEXT NOT NULL,revision INTEGER NOT NULL,
  PRIMARY KEY(id,version,owner), FOREIGN KEY(id,version) REFERENCES web_versions
);
`;

/** @typedef {{path:string, data:Buffer}} Asset */
/** @typedef {{id:string,version:number,name:string,authorName:string}} Origin */
/** @typedef {(selection:any)=>{assets:Asset[],derivedFrom?:Origin}|undefined} ReadAssets */
/** @typedef {import("./society-state.mjs").Context & {exhibit?:import("./exhibitions.mjs").Access, readAssets?:ReadAssets,webStep?:import("./web-play.mjs").Prepared}} Context */
/** @typedef {{id:string, version:number, authorName:string, name:string, description:string, placeId:string, owned?:boolean,playable?:boolean,allowRemix?:boolean,derivedFrom?:Origin,rooms?:string[],editions?:number[]}} Site */

/** @param {import("node:sqlite").DatabaseSync} db @param {string} placeId @param {string} [avatar] @returns {Site[]} */
export function websites(db, placeId, avatar) {
  const rows = db
    .prepare(
      `SELECT id, version, name, description, author_name AS authorName, place_id AS placeId, author= ? AS owned, settings
    FROM web_versions WHERE active=1 AND (place_id=? OR author=?) ORDER BY rowid`,
    )
    .all(avatar ?? null, placeId, avatar ?? null);
  return rows.map(
    ({ owned, settings, ...site }) =>
      /** @type {Site} */ ({
        ...site,
        ...siteOptions(JSON.parse(String(settings))),
        ...(owned && {
          owned: true,
          editions: db
            .prepare(
              "SELECT version FROM web_versions WHERE id=? ORDER BY version DESC",
            )
            .all(site.id)
            .map((row) => Number(row.version)),
        }),
      }),
  );
}

/** @param {Context} ctx @param {any} selection */
function selected(ctx, selection) {
  if (
    !ctx.readAssets ||
    !ctx.db
      .prepare("SELECT 1 FROM places WHERE id=? AND access='public'")
      .get(selection.placeId)
  )
    deny();
  const result = ctx.readAssets(selection);
  if (!result?.assets.length) deny();
  return result;
}

/** @param {Context} ctx @param {any} args */
export function webAction(ctx, args) {
  const {
    db,
    actor: { avatar },
  } = ctx;
  if (args.action === "web.act")
    return commitWebStep(db, "avatar:" + avatar, args, ctx.webStep);
  if (args.action === "web.preview") {
    const {
      projectId,
      workId,
      entry,
      files = [],
      placeId,
      name,
      description,
    } = args;
    const selection = {
      projectId,
      workId,
      entry,
      files: [
        entry,
        ...files.filter((/** @type {string} */ path) => path !== entry),
        ...(args.logic && !files.includes(args.logic) ? [args.logic] : []),
      ],
      ...(args.logic && { logic: args.logic }),
      placeId,
      name,
      description,
    };
    if (args.rooms && !args.logic) deny();
    const { assets, derivedFrom } = selected(ctx, selection);
    // Only the author can read this receipt. Never put a project or file handle in the public view.
    return {
      ...selection,
      ...(args.rooms && { rooms: [...new Set(args.rooms)] }),
      ...(derivedFrom && { derivedFrom }),
      ...(args.allowRemix && { allowRemix: true }),
      bytes: assets.reduce((n, a) => n + a.data.length, 0),
    };
  }
  const current =
    args.target &&
    db
      .prepare(
        "SELECT version, place_id AS placeId FROM web_versions WHERE id=? AND author=? AND active=1",
      )
      .get(args.target, avatar);
  if (args.target) {
    if (!current) deny();
    expected(current, args.expectedVersion);
    db.prepare("UPDATE web_versions SET active=0 WHERE id=? AND active=1").run(
      args.target,
    );
  }
  const target = args.target ?? outputId("site");
  // Returning to an older edition preserves the later saves and their version numbers.
  const version = current
    ? Number(
        db
          .prepare("SELECT max(version) AS latest FROM web_versions WHERE id=?")
          .get(target)?.latest,
      ) + 1
    : 1;
  const members = [avatar];
  if (args.action === "web.switch") {
    if (current.version === args.version) deny("GAIA_VERSION_CONFLICT");
    const edition = db
      .prepare(
        `UPDATE web_versions SET active=1 WHERE id=? AND version=? AND author=?
      AND place_id IN (SELECT id FROM places WHERE access='public') RETURNING place_id`,
      )
      .get(target, args.version, avatar);
    if (!edition) deny();
    const eventSeq = fact(ctx, "society.web.published", {
      target,
      members,
      publicPlace: String(edition.place_id),
      payload: { version: args.version },
    });
    return { target, version: args.version, eventSeq };
  }
  if (args.action === "web.withdraw") {
    return {
      target,
      version,
      eventSeq: fact(ctx, "society.web.withdrawn", {
        target,
        members,
        publicPlace: current.placeId,
      }),
    };
  }
  const receipt = db
    .prepare(
      "SELECT result FROM avatar_receipts WHERE avatar_id=? AND request_id=?",
    )
    .get(avatar, args.previewId);
  if (!receipt) deny();
  const preview = JSON.parse(receipt.result);
  if (preview.action !== "web.preview" || preview.status !== "succeeded")
    deny();
  const { entry, placeId, name, description } = preview;
  const { assets, derivedFrom } = selected(ctx, preview);
  const authorName = creatorName(ctx, avatar);
  if (!authorName) deny();
  db.prepare(
    "INSERT INTO web_versions(id,version,author,author_name,place_id,name,description,entry,settings,active) VALUES(?,?,?,?,?,?,?,?,?,1)",
  ).run(
    target,
    version,
    avatar,
    authorName,
    placeId,
    name,
    description,
    entry,
    JSON.stringify({
      logic: preview.logic,
      rooms: preview.rooms,
      allowRemix: preview.allowRemix,
      derivedFrom,
    }),
  );
  const insert = db.prepare(
    "INSERT INTO web_files(id,version,path,data) VALUES(?,?,?,?)",
  );
  for (const file of assets) insert.run(target, version, file.path, file.data);
  return {
    target,
    version,
    eventSeq: fact(ctx, "society.web.published", {
      target,
      members,
      publicPlace: placeId,
    }),
  };
}
