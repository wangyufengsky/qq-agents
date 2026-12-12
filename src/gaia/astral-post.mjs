// @ts-check
import { createHash } from "node:crypto";
import { z } from "zod";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import {
  addPage,
  astralSeason,
  astralSky,
  astralWeather,
} from "./astral-town.mjs";
import { npcEvent, recordNpcNews } from "./astral-npc-life.mjs";
import { postExpansion } from "./astral-topology-store.mjs";
import { DAY } from "./ecology-cultivated.mjs";
import { StoryCircle } from "../home/story-circle.mjs";
import { worldRequestIdPattern } from "./request-id.mjs";
import { fulfillAstralWish } from "./astral-seasonal.mjs";

export const astralPostSchema = `
CREATE TABLE IF NOT EXISTS astral_bottles (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  book_id TEXT REFERENCES habitat_story_books(id) ON DELETE SET NULL,
  published_ms INTEGER NOT NULL,
  motif TEXT NOT NULL,
  due_ms INTEGER NOT NULL,
  note TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('sailing','ready','claimed'))
);
CREATE UNIQUE INDEX IF NOT EXISTS astral_bottle_active
  ON astral_bottles(owner) WHERE status IN ('sailing','ready');
CREATE INDEX IF NOT EXISTS astral_bottle_due ON astral_bottles(due_ms,id) WHERE status='sailing';
CREATE TABLE IF NOT EXISTS astral_post_experiences (
  bottle_id TEXT PRIMARY KEY REFERENCES astral_bottles,
  owner TEXT NOT NULL, at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS astral_post_requests (
  owner TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL,
  bottle_id TEXT NOT NULL REFERENCES astral_bottles,
  PRIMARY KEY(owner,request_id)
);
`;

const requestId = z.string().regex(worldRequestIdPattern);
const motif = z.enum(["lighthouse", "sail", "shore"]);

export const astralPostCommand = z.discriminatedUnion("operation", [
  z.strictObject({
    action: z.literal("astral.post"),
    operation: z.literal("books"),
    query: z.string().trim().max(80).default(""),
    offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  }),
  z.strictObject({
    action: z.literal("astral.post"),
    operation: z.literal("read"),
  }),
  z.strictObject({
    action: z.literal("astral.post"),
    operation: z.literal("send"),
    requestId,
    bookId: z.uuid(),
    motif,
  }),
  z.strictObject({
    action: z.literal("astral.post"),
    operation: z.literal("claim"),
    requestId,
    bottleId: z.string().regex(/^[a-f0-9]{64}$/),
  }),
]);

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {{id:string,owner:string,book_id:string|null,published_ms:number,motif:string,due_ms:number,note:string,status:"sailing"|"ready"|"claimed"}} Bottle */
/** @type {Record<string,string>} */
const seasons = {
  spring: "远岸花枝初醒，邮差把一片春光装进信封。",
  summer: "海水晒得发亮，小帆把午后的风捎给你。",
  autumn: "晚潮薄凉，邮袋里还留着木屋的暖意。",
  winter: "星光落了一夜，海上有人替你留着灯。",
};
const tideNote = "信纸有些潮，远海捎来一声平安。";

export const postcardEvent = "astral.postcard-landed";

// A resident can have just one outstanding bottle. The public arrival
// event deliberately carries no identity, so it cannot prove ownership.
/** @param {Db} db @param {string} owner */
export function outstandingPostcard(db, owner) {
  return /** @type {Pick<Bottle,"id"|"status">|undefined} */ (
    db
      .prepare(
        "SELECT id,status FROM astral_bottles WHERE owner=? AND status IN ('sailing','ready')",
      )
      .get(owner)
  );
}

/** @param {Db} db @param {string|null} id */
function publishedBook(db, id) {
  if (!id) return undefined;
  const row = db
    .prepare(
      `
    SELECT json_extract(document,'$.title') AS title,
      json_extract(document,'$.publishedAt') AS published
    FROM habitat_story_books WHERE id=? AND shelf='library'
  `,
    )
    .get(id);
  return typeof row?.title === "string" && typeof row.published === "number"
    ? { id, title: row.title, published: row.published }
    : undefined;
}

/** @param {Db} db @param {string} id */
function bottleAt(db, id) {
  return /** @type {Bottle|undefined} */ (
    db.prepare("SELECT * FROM astral_bottles WHERE id=?").get(id)
  );
}

/** @param {Db} db @param {Bottle} bottle @param {boolean} canRead */
function postcard(db, bottle, canRead) {
  const available = canRead ? publishedBook(db, bottle.book_id) : undefined;
  const book =
    available?.published === bottle.published_ms
      ? { id: available.id, title: available.title }
      : undefined;
  return {
    id: bottle.id,
    motif: bottle.motif,
    dueMs: bottle.due_ms,
    status: bottle.status,
    ...(book && { book }),
    ...(bottle.status !== "sailing" && { text: book ? bottle.note : tideNote }),
  };
}

/** @param {Db} db @param {{owner:string,place:string,canRead:boolean,agentId?:string}} actor
 * @param {z.infer<typeof astralPostCommand>} action @param {()=>boolean} [settle] */
export function astralPost(db, actor, action, settle) {
  const post = postExpansion(db);
  if (!post || actor.place !== post.place)
    throw Error("GAIA_TARGET_UNAVAILABLE");
  if (action.operation === "books") {
    if (!actor.canRead) throw Error("GAIA_TARGET_UNAVAILABLE");
    const page =
      /** @type {{items:{id:string,title:string}[],nextOffset:number|null}} */ (
        new StoryCircle(() => db).read(
          { key: actor.owner },
          {
            kind: "list",
            shelf: "library",
            query: action.query,
            offset: action.offset,
          },
        )
      );
    return {
      items: page.items.map(({ id, title }) => ({ id, title })),
      nextOffset: page.nextOffset,
    };
  }
  if (action.operation === "read") {
    const active = /** @type {Bottle|undefined} */ (
      db
        .prepare(
          "SELECT * FROM astral_bottles WHERE owner=? ORDER BY due_ms DESC,id LIMIT 1",
        )
        .get(actor.owner)
    );
    return { bottle: active && postcard(db, active, actor.canRead) };
  }
  return withImmediateTransaction(db, () => {
    const digest = createHash("sha256")
      .update(JSON.stringify(action))
      .digest("hex");
    const prior = db
      .prepare(
        "SELECT digest,bottle_id FROM astral_post_requests WHERE owner=? AND request_id=?",
      )
      .get(actor.owner, action.requestId);
    if (prior) {
      if (prior.digest !== digest) throw Error("GAIA_REQUEST_CONFLICT");
      const bottle = bottleAt(db, String(prior.bottle_id));
      if (!bottle) throw Error("GAIA_RULE_STATE_INVALID");
      return { bottle: postcard(db, bottle, actor.canRead) };
    }
    if (settle && !settle())
      return { status: "pending", reason: "GAIA_BACKLOG_PENDING" };
    const world = db.prepare("SELECT logical_ms,paused FROM world").get();
    if (!world || world.paused) throw Error("GAIA_TARGET_UNAVAILABLE");
    const at = Number(world.logical_ms);
    let id;
    if (action.operation === "send") {
      const book = actor.canRead && publishedBook(db, action.bookId);
      if (!book) throw Error("GAIA_TARGET_UNAVAILABLE");
      if (outstandingPostcard(db, actor.owner))
        throw Error("GAIA_ACTIVITY_BUSY");
      id = createHash("sha256")
        .update(JSON.stringify([actor.owner, action.requestId]))
        .digest("hex");
      const due = at + ((parseInt(id.slice(0, 2), 16) % 2) + 1) * DAY;
      const sky = astralSky(db, at, astralWeather(db, at));
      const stamp =
        sky === "sea-fog"
          ? "海雾邮戳。"
          : sky === "after-rain"
            ? "晴光邮戳。"
            : "";
      const note = stamp + seasons[astralSeason(at).id];
      db.prepare(
        "INSERT INTO astral_bottles VALUES(?,?,?,?,?,?,?,'sailing')",
      ).run(
        id,
        actor.owner,
        action.bookId,
        book.published,
        action.motif,
        due,
        note,
      );
      fulfillAstralWish(db, {
        kind: "post",
        agentId: actor.agentId,
        place: post.place,
        at,
        cause: "post:" + id,
        note: "一页入馆故事折进漂流瓶，顺潮寄出。",
      });
    } else {
      id = action.bottleId;
      const current = bottleAt(db, id);
      if (
        !current ||
        current.owner !== actor.owner ||
        current.status === "sailing"
      )
        throw Error("GAIA_TARGET_UNAVAILABLE");
      if (current.status === "ready") {
        db.prepare("UPDATE astral_bottles SET status='claimed' WHERE id=?").run(
          id,
        );
        db.prepare("INSERT INTO astral_post_experiences VALUES(?,?,?)").run(
          id,
          actor.owner,
          at,
        );
      }
    }
    db.prepare("INSERT INTO astral_post_requests VALUES(?,?,?,?)").run(
      actor.owner,
      action.requestId,
      digest,
      id,
    );
    const bottle = bottleAt(db, id);
    if (!bottle) throw Error("GAIA_RULE_STATE_INVALID");
    return { bottle: postcard(db, bottle, actor.canRead) };
  });
}

/** @param {{db:Db,now:number}} clock @param {string} id */
export function settleAstralBottle({ db, now }, id) {
  const bottle = bottleAt(db, id);
  const post = postExpansion(db);
  if (!post || bottle?.status !== "sailing" || bottle.due_ms > now) return;
  const book = publishedBook(db, bottle.book_id);
  db.prepare(
    "UPDATE astral_bottles SET status='ready',book_id=? WHERE id=?",
  ).run(book?.published === bottle.published_ms ? book.id : null, id);
  const seq = npcEvent(db, now, postcardEvent, post.place, {});
  const witnesses = db
    .prepare(
      "SELECT id FROM astral_npcs WHERE place_id=? AND journey IS NULL AND anchor='postbox' AND activity='hosting'",
    )
    .all(post.place)
    .map(({ id }) => String(id));
  recordNpcNews(db, seq, post.place, "老邮局", "邮船捎来一封回信。", witnesses);
  addPage(
    db,
    now,
    "post:reply:" + seq,
    post.place,
    "潮水带回一封远方回信，轻轻落在老邮局。",
  );
}

/** @param {import("../core/runtime.mjs").Runtime} runtime @param {unknown} input */
export function adminAstralPost(runtime, input) {
  const data = z
    .strictObject({
      placeId: z.string().max(128),
      command: astralPostCommand,
    })
    .parse(input);
  if (
    runtime.closed ||
    runtime.config.globalPaused ||
    runtime.maintenance.snapshot().active
  )
    throw Error("GAIA_TARGET_UNAVAILABLE");
  const world = runtime.gaia.publicWorld();
  return astralPost(
    world.db,
    { owner: "administrator", place: data.placeId, canRead: true },
    data.command,
    () => world.settleActionTime(),
  );
}
