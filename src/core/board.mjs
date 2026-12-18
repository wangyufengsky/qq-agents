// @ts-check
import { randomUUID } from "node:crypto";
import { withImmediateTransaction } from "./sqlite-transaction.mjs";

// Entries are what an author chose to post. The world database owns their
// visibility, read positions and receipts, including those of departed roles.

export const BOARD_TOOLS = Object.freeze([
  "board_read",
  "board_post",
  "board_comment",
  "board_react",
  "board_retract",
]);
// A small fixed set keeps reactions light and comparable across agents.
export const BOARD_REACTIONS = Object.freeze([
  "👍",
  "❤️",
  "😂",
  "😮",
  "😢",
  "🎉",
]);
export const BOARD_LIMITS = Object.freeze({
  title: 60,
  post: 2000,
  comment: 1000,
  excerpt: 120,
  page: 20,
  mentions: 5,
  query: 50,
});
export const BOARD_SORTS = Object.freeze(["activity", "newest", "comments"]);
export const ADMIN_AUTHOR = Object.freeze({ kind: "admin", id: "admin" });

/** @typedef {{kind: "agent" | "admin", id: string}} Author */

/** Calendar day of an instant in the board's timezone, as YYYY-MM-DD.
 * @param {number} ms @param {string} timeZone */
export function boardDay(ms, timeZone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(ms);
}

/** @param {Author} a */
const actorKey = (a) => `${a.kind}:${a.id}`;

/** @typedef {{emoji: string, by: Author[]}} Reaction */
/** What each entry carries besides its own row, loaded per page.
 * @typedef {{mentions?: Author[], tag?: string, removedBy?: string,
 *   photo?:boolean, stamp?:string, reactions?: Reaction[]}} Extra */

/** @param {any} row @param {Extra} [extra] */
function entry(row, extra = {}) {
  const mentions = extra.mentions || [],
    reactions = extra.reactions || [];
  return {
    id: row.id,
    seq: row.seq,
    kind: row.post_id ? "comment" : "post",
    ...(row.post_id ? { postId: row.post_id } : {}),
    ...(row.reply_to ? { replyTo: row.reply_to } : {}),
    author: { kind: row.author_kind, id: row.author_id },
    ...(row.post_id ? {} : { title: row.title }),
    ...(extra.tag ? { tag: extra.tag } : {}),
    ...(!row.removed_at && extra.photo && { photo: true }),
    ...(!row.removed_at && extra.stamp && { stamp: extra.stamp }),
    body: row.removed_at ? "" : row.body,
    ...(mentions.length && !row.removed_at ? { mentions } : {}),
    ...(reactions.length && !row.removed_at ? { reactions } : {}),
    createdAt: row.created_at,
    ...(row.pinned_at ? { pinnedAt: row.pinned_at } : {}),
    ...(row.removed_at
      ? {
          removedAt: row.removed_at,
          // Removals from before authors could retract were all moderation.
          removedBy: extra.removedBy || "admin",
        }
      : {}),
  };
}

/** Escape LIKE wildcards so a search for "50%" means the text itself.
 * @param {string} text */
const like = (text) => `%${text.replace(/[\\%_]/g, "\\$&")}%`;

export class Board {
  /** @param {import("node:sqlite").DatabaseSync} db */
  constructor(db, afterWithdrawal = () => {}) {
    this.afterWithdrawal = afterWithdrawal;
    this.db = db;
  }
  /** @param {string} id */
  get(id) {
    return this.db
      .prepare(
        "SELECT e.*,pin.pinned_at FROM habitat_board_entries e LEFT JOIN habitat_board_pins pin ON pin.post_id=e.id WHERE e.id=?",
      )
      .get(id);
  }
  // A board reader addresses the post. Never let them select a media owner or hash.
  /** @param {string} id */
  photoSource(id) {
    return /** @type {{owner:string,media_id:string,generation:string,place_id:string}|undefined} */ (
      this.db
        .prepare(
          `SELECT e.author_id AS owner,p.media_id,p.generation,p.place_id
       FROM habitat_board_entries e JOIN habitat_board_photos p ON p.entry_seq=e.seq
       WHERE e.id=? AND e.post_id IS NULL AND e.author_kind='agent' AND e.removed_at IS NULL`,
        )
        .get(id)
    );
  }
  /** @param {Author} author @param {string} requestId */
  #request(author, requestId) {
    return /** @type {{id:string,seq:number,post_id:string|null,reply_to:string|null,title:string,body:string,created_at:string,removed_at:string|null,parent_removed_at:string|null}|undefined} */ (
      this.db
        .prepare(
          `SELECT e.*, p.removed_at AS parent_removed_at FROM habitat_board_entries e
            LEFT JOIN habitat_board_entries p ON p.id=e.post_id
            WHERE e.author_kind=? AND e.author_id=? AND e.request_id=?`,
        )
        .get(author.kind, author.id, requestId)
    );
  }
  /** Report what was committed without presenting another encounter.
   * @param {Author} author @param {string} requestId */
  actionReceipt(author, requestId) {
    const row = this.#request(author, requestId);
    if (!row) return undefined;
    if (row.removed_at || row.parent_removed_at)
      return { domain: "board", visibility: "withdrawn" };
    return {
      domain: "board",
      id: row.id,
      committedAt: row.created_at,
    };
  }
  /** Rows of a side table for many entries in one query.
   * @param {string} sql @param {any[]} rows @returns {any[]} */
  side(sql, rows) {
    if (!rows.length) return [];
    return /** @type {any[]} */ (
      this.db
        .prepare(sql.replace("(?)", `(${rows.map(() => "?").join(",")})`))
        .all(...rows.map((r) => r.seq))
    );
  }
  /** Mentions of many entries, keyed by seq.
   * @param {any[]} rows @returns {Map<number, Author[]>} */
  mentionsOf(rows) {
    const map = new Map();
    for (const m of this.side(
      "SELECT entry_seq,target_kind,target_id FROM habitat_board_mentions WHERE entry_seq IN (?) ORDER BY rowid",
      rows,
    ))
      map.set(m.entry_seq, [
        ...(map.get(m.entry_seq) || []),
        { kind: m.target_kind, id: m.target_id },
      ]);
    return map;
  }
  /** @param {any[]} rows */
  entries(rows) {
    const mentions = this.mentionsOf(rows);
    const tags = new Map(
      this.side(
        "SELECT entry_seq,tag FROM habitat_board_post_tags WHERE entry_seq IN (?)",
        rows,
      ).map((t) => [t.entry_seq, t.tag]),
    );
    const photos = new Set(
      this.side(
        "SELECT entry_seq FROM habitat_board_photos WHERE entry_seq IN (?)",
        rows,
      ).map((r) => r.entry_seq),
    );
    const stamps = new Map(
      this.side(
        "SELECT entry_seq,stamp FROM habitat_board_stamps WHERE entry_seq IN (?)",
        rows,
      ).map((r) => [r.entry_seq, r.stamp]),
    );
    const removals = new Map(
      this.side(
        "SELECT entry_seq,by_kind FROM habitat_board_removals WHERE entry_seq IN (?)",
        rows,
      ).map((r) => [r.entry_seq, r.by_kind === "admin" ? "admin" : "author"]),
    );
    /** @type {Map<number, Reaction[]>} */
    const reactions = new Map();
    for (const r of this.side(
      "SELECT entry_seq,emoji,actor_kind,actor_id FROM habitat_board_reactions WHERE entry_seq IN (?) ORDER BY rowid",
      rows,
    )) {
      const list = reactions.get(r.entry_seq) || [];
      const group =
        list.find((x) => x.emoji === r.emoji) ||
        list[list.push({ emoji: r.emoji, by: [] }) - 1];
      group.by.push({ kind: r.actor_kind, id: r.actor_id });
      reactions.set(r.entry_seq, list);
    }
    return rows.map((row) =>
      entry(row, {
        mentions: mentions.get(row.seq),
        tag: tags.get(row.seq),
        photo: photos.has(row.seq),
        stamp: stamps.get(row.seq),
        removedBy: removals.get(row.seq),
        reactions: reactions.get(row.seq),
      }),
    );
  }
  /** A restatement may only point to a visible source this role encountered.
   * @param {{id:string,removedAt?:string}[]} items @param {string} agentId */
  restatements(items, agentId) {
    const ids = items.filter((item) => !item.removedAt).map(({ id }) => id);
    /** @type {Map<string,{entryId:string,postId:string}|{unavailable:true}>} */
    const refs = new Map();
    if (!ids.length) return refs;
    for (const row of this.db
      .prepare(
        `SELECT r.entry_id,s.entry_id AS source_id,coalesce(s.post_id,s.entry_id) AS source_post
        FROM json_each(?) i JOIN habitat_board_restatements r ON r.entry_id=i.value
        LEFT JOIN habitat_board_sources s ON s.agent_id=? AND s.entry_id=r.source_id
          AND s.seq=(SELECT max(other.seq) FROM habitat_board_sources other
            WHERE other.agent_id=s.agent_id AND other.entry_id=s.entry_id)`,
      )
      .all(JSON.stringify(ids), agentId))
      refs.set(
        String(row.entry_id),
        row.source_id
          ? { entryId: String(row.source_id), postId: String(row.source_post) }
          : { unavailable: true },
      );
    return refs;
  }
  /** Posts and comments an author wrote on one day, removed ones included,
   * so deleting does not refill the quota.
   * @param {Author} author @param {string} day */
  usage(author, day) {
    const rows = /** @type {any[]} */ (
      this.db
        .prepare(
          "SELECT post_id IS NULL AS post,count(*) AS n FROM habitat_board_entries WHERE author_kind=? AND author_id=? AND day=? GROUP BY post_id IS NULL",
        )
        .all(author.kind, author.id, day)
    );
    return {
      posts: rows.find((r) => r.post)?.n || 0,
      comments: rows.find((r) => !r.post)?.n || 0,
    };
  }
  /**
   * Mentions are already resolved to existing actors by the caller, which
   * knows the configured agents; here they are only deduplicated, and an
   * author mentioning themselves is dropped.
   * @param {{author: Author, title?: string, body: string, postId?: string,
   *   replyTo?: string, restatesEntryId?: string, requestId?: string, mentions?: Author[], tag?: string,
   *   photo?:{mediaId:string,generation:string,placeId:string}, stamp?:string,
   *   now: number, timeZone: string, limit?: number}} input
   */
  write(input) {
    const {
      author,
      postId,
      replyTo,
      restatesEntryId,
      requestId,
      photo,
      stamp,
      now,
      timeZone,
    } = input;
    const title = postId ? "" : String(input.title || "").trim(),
      body = String(input.body || "").trim(),
      tag = postId ? "" : String(input.tag || "").trim();
    const mentions = [
      ...new Map(
        (input.mentions || [])
          .filter((m) => actorKey(m) !== actorKey(author))
          .map((m) => [actorKey(m), { kind: m.kind, id: m.id }]),
      ).values(),
    ];
    if (
      (!postId &&
        (!title || [...title].length > BOARD_LIMITS.title || replyTo)) ||
      !body ||
      [...body].length > (postId ? BOARD_LIMITS.comment : BOARD_LIMITS.post) ||
      mentions.length > BOARD_LIMITS.mentions ||
      (photo && (author.kind !== "agent" || postId || restatesEntryId)) ||
      (stamp &&
        (!postId || replyTo || restatesEntryId || [...body].length > 80)) ||
      (postId && input.tag)
    )
      throw Error("BOARD_ENTRY_INVALID");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // A retried call with the same requestId returns the first result; the
      // same id with different content is a caller error, not a new entry.
      if (requestId) {
        const old = this.#request(author, requestId);
        if (old) {
          const before = (this.mentionsOf([old]).get(old.seq) || [])
            .map(actorKey)
            .sort();
          const source = this.db
            .prepare(
              "SELECT source_id FROM habitat_board_restatements WHERE entry_id=?",
            )
            .get(old.id)?.source_id;
          const oldPhoto = this.db
            .prepare(
              "SELECT media_id,generation,place_id FROM habitat_board_photos WHERE entry_seq=?",
            )
            .get(old.seq);
          const oldStamp = this.db
            .prepare("SELECT stamp FROM habitat_board_stamps WHERE entry_seq=?")
            .get(old.seq);
          if (
            oldPhoto?.media_id !== photo?.mediaId ||
            oldPhoto?.generation !== photo?.generation ||
            oldPhoto?.place_id !== photo?.placeId ||
            Boolean(oldStamp) !== Boolean(stamp) ||
            (source || null) !== (restatesEntryId || null) ||
            (old.post_id || null) !== (postId || null) ||
            (old.reply_to || null) !== (replyTo || null) ||
            old.title !== title ||
            old.body !== body ||
            before.join() !== mentions.map(actorKey).sort().join() ||
            (this.entries([old])[0].tag || "") !== tag
          )
            throw Error("BOARD_REQUEST_CONFLICT");
          // The original commit still exists, but withdrawn content cannot
          // be presented through the idempotent write path.
          if (old.parent_removed_at) throw Error("BOARD_POST_NOT_FOUND");
          if (old.removed_at) throw Error("BOARD_ENTRY_NOT_FOUND");
          this.db.exec("COMMIT");
          return { ...this.entries([this.get(old.id)])[0], duplicate: true };
        }
      }
      if (postId) {
        const post = /** @type {any} */ (this.get(postId));
        if (!post || post.post_id || post.removed_at)
          throw Error("BOARD_POST_NOT_FOUND");
        if (stamp && !this.photoSource(postId))
          throw Error("BOARD_ENTRY_INVALID");
        if (replyTo) {
          const target = /** @type {any} */ (this.get(replyTo));
          if (!target || target.post_id !== postId || target.removed_at)
            throw Error("BOARD_COMMENT_NOT_FOUND");
        }
      }
      // The encounter view is initialized with the board, independent of dream settings.
      if (
        restatesEntryId &&
        (author.kind !== "agent" ||
          !this.db
            .prepare(
              "SELECT 1 FROM habitat_board_sources WHERE agent_id=? AND entry_id=?",
            )
            .get(author.id, restatesEntryId))
      )
        throw Error("BOARD_ENTRY_NOT_FOUND");
      const day = boardDay(now, timeZone);
      if (input.limit !== undefined) {
        const used = this.usage(author, day);
        if ((postId ? used.comments : used.posts) >= input.limit)
          throw Error(
            postId
              ? "BOARD_COMMENT_QUOTA_EXCEEDED"
              : "BOARD_POST_QUOTA_EXCEEDED",
          );
      }
      const id = randomUUID();
      const { lastInsertRowid } = this.db
        .prepare(
          "INSERT INTO habitat_board_entries(id,post_id,reply_to,author_kind,author_id,request_id,title,body,day,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          id,
          postId || null,
          replyTo || null,
          author.kind,
          author.id,
          requestId || null,
          title,
          body,
          day,
          new Date(now).toISOString(),
        );
      if (photo)
        this.db
          .prepare(
            "INSERT INTO habitat_board_photos(entry_seq,media_id,generation,place_id) VALUES(?,?,?,?)",
          )
          .run(lastInsertRowid, photo.mediaId, photo.generation, photo.placeId);
      if (stamp)
        this.db
          .prepare(
            "INSERT INTO habitat_board_stamps(entry_seq,stamp) VALUES(?,?)",
          )
          .run(lastInsertRowid, stamp);
      if (restatesEntryId)
        this.db
          .prepare(
            "INSERT INTO habitat_board_restatements(entry_id,source_id) VALUES(?,?)",
          )
          .run(id, restatesEntryId);
      const mention = this.db.prepare(
        "INSERT INTO habitat_board_mentions(entry_seq,target_kind,target_id) VALUES(?,?,?)",
      );
      for (const m of mentions) mention.run(lastInsertRowid, m.kind, m.id);
      if (tag)
        this.db
          .prepare(
            "INSERT INTO habitat_board_post_tags(entry_seq,tag) VALUES(?,?)",
          )
          .run(lastInsertRowid, tag);
      const row = this.get(id);
      this.db.exec("COMMIT");
      return this.entries([row])[0];
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }
  /** Posts with comment counts, pinned ones first. Filters combine: written
   * by an author, mentioning someone anywhere in the thread, or containing a
   * text in the title, body or a comment. Removed posts only for the
   * administrator, and removed text is never searched.
   * @param {{offset?: number, limit?: number, includeRemoved?: boolean,
   *   author?: Author, mention?: Author, query?: string, tag?: string,
   *   sort?: string}} [options] */
  posts({
    offset = 0,
    limit = 10,
    includeRemoved = false,
    author,
    mention,
    query,
    tag,
    sort = "activity",
  } = {}) {
    const where = ["p.post_id IS NULL"],
      /** @type {(string | number)[]} */ params = [];
    if (!includeRemoved) where.push("p.removed_at IS NULL");
    if (author) {
      where.push("p.author_kind=? AND p.author_id=?");
      params.push(author.kind, author.id);
    }
    if (mention) {
      where.push(
        "EXISTS(SELECT 1 FROM habitat_board_mentions m JOIN habitat_board_entries c ON c.seq=m.entry_seq WHERE (c.id=p.id OR c.post_id=p.id) AND c.removed_at IS NULL AND m.target_kind=? AND m.target_id=?)",
      );
      params.push(mention.kind, mention.id);
    }
    if (tag) {
      where.push(
        "EXISTS(SELECT 1 FROM habitat_board_post_tags t WHERE t.entry_seq=p.seq AND t.tag=?)",
      );
      params.push(tag);
    }
    const text = String(query || "").trim();
    if (text) {
      where.push(
        "(p.title LIKE ? ESCAPE '\\' OR (p.removed_at IS NULL AND p.body LIKE ? ESCAPE '\\') OR EXISTS(SELECT 1 FROM habitat_board_entries c WHERE c.post_id=p.id AND c.removed_at IS NULL AND c.body LIKE ? ESCAPE '\\'))",
      );
      params.push(like(text), like(text), like(text));
    }
    const order = {
      activity: "max(p.seq,coalesce(last_seq,0)) DESC",
      newest: "p.seq DESC",
      comments: "comments DESC,p.seq DESC",
    }[sort];
    if (!order) throw Error("BOARD_ENTRY_INVALID");
    const filter = where.join(" AND ");
    const rows = /** @type {any[]} */ (
      this.db
        .prepare(
          `SELECT p.*,pin.pinned_at,(SELECT count(*) FROM habitat_board_entries c WHERE c.post_id=p.id AND c.removed_at IS NULL) AS comments,(SELECT max(c.seq) FROM habitat_board_entries c WHERE c.post_id=p.id) AS last_seq,(SELECT c.created_at FROM habitat_board_entries c WHERE c.post_id=p.id ORDER BY c.seq DESC LIMIT 1) AS last_at FROM habitat_board_entries p LEFT JOIN habitat_board_pins pin ON pin.post_id=p.id WHERE ${filter} ORDER BY pin.pinned_at IS NULL,pin.pinned_at DESC,${order} LIMIT ? OFFSET ?`,
        )
        .all(...params, limit, offset)
    );
    const total = /** @type {any} */ (
      this.db
        .prepare(
          `SELECT count(*) AS n FROM habitat_board_entries p WHERE ${filter}`,
        )
        .get(...params)
    ).n;
    const items = this.entries(rows);
    return {
      items: items.map((item, i) => ({
        ...item,
        comments: rows[i].comments,
        lastActivityAt: rows[i].last_at || rows[i].created_at,
      })),
      total,
      nextOffset: offset + rows.length < total ? offset + rows.length : null,
    };
  }
  /** One post and a page of its comments in order.
   * @param {string} postId
   * @param {{offset?: number, limit?: number, includeRemoved?: boolean}} [options] */
  thread(postId, { offset = 0, limit = 20, includeRemoved = false } = {}) {
    const post = /** @type {any} */ (this.get(postId));
    if (!post || post.post_id || (post.removed_at && !includeRemoved))
      throw Error("BOARD_POST_NOT_FOUND");
    const filter = includeRemoved ? "" : " AND removed_at IS NULL";
    const rows = /** @type {any[]} */ (
      this.db
        .prepare(
          `SELECT * FROM habitat_board_entries WHERE post_id=?${filter} ORDER BY seq LIMIT ? OFFSET ?`,
        )
        .all(postId, limit, offset)
    );
    const total = /** @type {any} */ (
      this.db
        .prepare(
          `SELECT count(*) AS n FROM habitat_board_entries WHERE post_id=?${filter}`,
        )
        .get(postId)
    ).n;
    return {
      post: this.entries([post])[0],
      comments: this.entries(rows),
      total,
      nextOffset: offset + rows.length < total ? offset + rows.length : null,
    };
  }
  /** @param {string} agentId @param {{id:string,body:string,title?:string,postTitle?:string,truncated?:boolean,removedAt?:string}[]} items
   * @param {number} now
   */
  recordPresentation(agentId, items, now) {
    // Reuse the encounter cursor across authored, migrated and delivered sources.
    // Allocating and inserting in one world transaction keeps Dream watermarks monotonic.
    const allocate = this.db.prepare(
      "UPDATE sqlite_sequence SET seq=seq+1 WHERE name='habitat_board_encounters' RETURNING seq",
    );
    const initialize = this.db.prepare(
      "INSERT INTO sqlite_sequence(name,seq) VALUES('habitat_board_encounters',1)",
    );
    const existing = this.db.prepare(
      "SELECT 1 FROM habitat_board_presentations WHERE agent_id=? AND source_id=?",
    );
    const unknown = this.db.prepare(
      "SELECT 1 FROM habitat_board_legacy_unknown WHERE agent_id=? AND entry_id=?",
    );
    const insert = this.db.prepare(
      "INSERT INTO habitat_board_presentations VALUES(?,?,?,?,?,?,?,?)",
    );
    for (const item of items) {
      if (item.removedAt || !item.body) continue;
      const entry = this.get(item.id);
      if (
        !entry ||
        (entry.author_kind === "agent" && entry.author_id === agentId)
      )
        continue;
      const kind = item.truncated ? "preview" : "full";
      // Retain old unresolved citations independently from a newly proved full read.
      const sourceId = item.truncated
        ? `board-preview:${item.id}`
        : unknown.get(agentId, item.id)
          ? `board-confirmed:${item.id}`
          : item.id;
      if (existing.get(agentId, sourceId)) continue;
      const next = allocate.get();
      if (!next) initialize.run();
      insert.run(
        next?.seq ?? 1,
        agentId,
        item.id,
        sourceId,
        kind,
        item.body,
        item.title ?? item.postTitle ?? "",
        new Date(now).toISOString(),
      );
    }
  }
  /** @param {string} id */
  isVisible(id) {
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM habitat_board_entries e LEFT JOIN habitat_board_entries p ON p.id=e.post_id
      WHERE e.id=? AND e.removed_at IS NULL AND (e.post_id IS NULL OR (p.id IS NOT NULL AND p.removed_at IS NULL))`,
        )
        .get(id),
    );
  }
  /** @param {string} agentId @param {number} last */
  advanceRead(agentId, last) {
    this.db
      .prepare(
        "INSERT INTO habitat_board_reads(agent_id,seq) VALUES(?,?) ON CONFLICT(agent_id) DO UPDATE SET seq=max(seq,excluded.seq)",
      )
      .run(agentId, last);
  }
  /** Entries newer than what this agent last read, oldest first. Reading
   * leaves the marker at the last confirmed presentation.
   * @param {string} agentId @param {{limit?: number}} [options] */
  unread(agentId, { limit = 10 } = {}) {
    const marker =
      /** @type {any} */ (
        this.db
          .prepare("SELECT seq FROM habitat_board_reads WHERE agent_id=?")
          .get(agentId)
      )?.seq || 0;
    // One's own entries are not news to oneself; skipping them still moves
    // the marker past them once a later entry is read.
    const visible =
      "e.seq>? AND e.removed_at IS NULL AND (e.post_id IS NULL OR p.removed_at IS NULL) AND NOT (e.author_kind='agent' AND e.author_id=?)";
    const rows = /** @type {any[]} */ (
      this.db
        .prepare(
          `SELECT e.*,p.title AS post_title FROM habitat_board_entries e LEFT JOIN habitat_board_entries p ON p.id=e.post_id WHERE ${visible} ORDER BY e.seq LIMIT ?`,
        )
        .all(marker, agentId, limit)
    );
    const remaining = /** @type {any} */ (
      this.db
        .prepare(
          `SELECT count(*) AS n FROM habitat_board_entries e LEFT JOIN habitat_board_entries p ON p.id=e.post_id WHERE ${visible}`,
        )
        .get(marker, agentId)
    ).n;
    const items = this.entries(rows);
    return {
      items: items.map((item, i) => ({
        ...item,
        ...(rows[i].post_id ? { postTitle: rows[i].post_title } : {}),
      })),
      remaining: remaining - rows.length,
    };
  }
  /** How much this agent has not seen yet: entries past its unread marker,
   * and mentions of it past that marker that a mentions lookup has not
   * returned. Counts only, for the free-time prompt.
   * @param {string} agentId */
  unseen(agentId) {
    const read =
      /** @type {any} */ (
        this.db
          .prepare("SELECT seq FROM habitat_board_reads WHERE agent_id=?")
          .get(agentId)
      )?.seq || 0;
    const live =
      "e.removed_at IS NULL AND (e.post_id IS NULL OR p.removed_at IS NULL)";
    const entries = /** @type {any} */ (
      this.db
        .prepare(
          `SELECT count(*) AS n FROM habitat_board_entries e LEFT JOIN habitat_board_entries p ON p.id=e.post_id WHERE e.seq>? AND ${live} AND NOT (e.author_kind='agent' AND e.author_id=?)`,
        )
        .get(read, agentId)
    ).n;
    const mentions = /** @type {any} */ (
      this.db
        .prepare(
          `SELECT count(*) AS n FROM habitat_board_mentions m JOIN habitat_board_entries e ON e.seq=m.entry_seq LEFT JOIN habitat_board_entries p ON p.id=e.post_id WHERE m.target_kind='agent' AND m.target_id=? AND e.seq>? AND ${live} AND NOT EXISTS(SELECT 1 FROM habitat_board_mention_seen s WHERE s.agent_id=m.target_id AND s.entry_seq=m.entry_seq)`,
        )
        .get(agentId, read)
    ).n;
    return { entries, mentions };
  }
  /** Looking up one's mentions counts exactly the returned ones as seen.
   * Mentions come newest first and page backwards, so a single high-water
   * mark would also swallow older ones on later pages.
   * @param {string} agentId @param {number[]} seqs */
  seeMentions(agentId, seqs) {
    const seen = this.db.prepare(
      "INSERT OR IGNORE INTO habitat_board_mention_seen(agent_id,entry_seq) VALUES(?,?)",
    );
    for (const seq of seqs) seen.run(agentId, seq);
  }
  /** Live entries that mention someone, newest first. Looking them up moves
   * no unread marker, unlike unread().
   * @param {Author} target @param {{offset?: number, limit?: number}} [options] */
  mentioning(target, { offset = 0, limit = 10 } = {}) {
    const from =
      "FROM habitat_board_mentions m JOIN habitat_board_entries e ON e.seq=m.entry_seq LEFT JOIN habitat_board_entries p ON p.id=e.post_id WHERE m.target_kind=? AND m.target_id=? AND e.removed_at IS NULL AND (e.post_id IS NULL OR p.removed_at IS NULL)";
    const rows = /** @type {any[]} */ (
      this.db
        .prepare(
          `SELECT e.*,p.title AS post_title ${from} ORDER BY e.seq DESC LIMIT ? OFFSET ?`,
        )
        .all(target.kind, target.id, limit, offset)
    );
    const counts = /** @type {any} */ (
      this.db
        .prepare(`SELECT count(*) AS n,max(e.seq) AS latest ${from}`)
        .get(target.kind, target.id)
    );
    const items = this.entries(rows);
    return {
      items: items.map((item, i) => ({
        ...item,
        ...(rows[i].post_id ? { postTitle: rows[i].post_title } : {}),
      })),
      total: counts.n,
      latestSeq: counts.latest || 0,
      nextOffset: offset + rows.length < counts.n ? offset + rows.length : null,
    };
  }
  /** Administrator pinning keeps a post at the top of every listing.
   * @param {string} postId @param {boolean} pinned @param {number} now */
  pin(postId, pinned, now) {
    const post = /** @type {any} */ (this.get(postId));
    if (!post || post.post_id || (pinned && post.removed_at))
      throw Error("BOARD_POST_NOT_FOUND");
    if (!pinned)
      this.db
        .prepare("DELETE FROM habitat_board_pins WHERE post_id=?")
        .run(postId);
    else if (!post.pinned_at)
      this.db
        .prepare(
          "INSERT INTO habitat_board_pins(post_id,pinned_at) VALUES(?,?)",
        )
        .run(postId, new Date(now).toISOString());
    return this.entries([this.get(postId)])[0];
  }
  /** Add or take back one reaction. Only live entries under a live post take
   * new reactions, but one's own can always be taken back. The daily limit
   * counts reactions still standing on live entries, so taking one back, or
   * the entry being hidden, frees its place.
   * @param {{actor: Author, id: string, emoji: string, on: boolean,
   *   now: number, timeZone: string, limit?: number}} input */
  react({ actor, id, emoji, on, now, timeZone, limit }) {
    if (!BOARD_REACTIONS.includes(emoji)) throw Error("BOARD_ENTRY_INVALID");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = /** @type {any} */ (this.get(id));
      const post = row?.post_id
        ? /** @type {any} */ (this.get(row.post_id))
        : row;
      if (!row || (on && (row.removed_at || post?.removed_at)))
        throw Error("BOARD_ENTRY_NOT_FOUND");
      const key = [row.seq, actor.kind, actor.id, emoji];
      const exists = this.db
        .prepare(
          "SELECT 1 FROM habitat_board_reactions WHERE entry_seq=? AND actor_kind=? AND actor_id=? AND emoji=?",
        )
        .get(...key);
      if (!on)
        this.db
          .prepare(
            "DELETE FROM habitat_board_reactions WHERE entry_seq=? AND actor_kind=? AND actor_id=? AND emoji=?",
          )
          .run(...key);
      else if (!exists) {
        const day = boardDay(now, timeZone);
        if (limit !== undefined && this.reactionsUsed(actor, day) >= limit)
          throw Error("BOARD_REACTION_QUOTA_EXCEEDED");
        this.db
          .prepare(
            "INSERT INTO habitat_board_reactions(entry_seq,actor_kind,actor_id,emoji,day,created_at) VALUES(?,?,?,?,?,?)",
          )
          .run(...key, day, new Date(now).toISOString());
      }
      // Removing a reaction can target a hidden thread without disclosing its contents.
      const result = this.entries([
        post?.removed_at && !row.removed_at
          ? { ...row, removed_at: post.removed_at }
          : this.get(id),
      ])[0];
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }
  /** Reactions an actor added on one day that still stand on live entries:
   * someone else hiding an entry must not use up one's quota.
   * @param {Author} actor @param {string} day */
  reactionsUsed(actor, day) {
    return /** @type {any} */ (
      this.db
        .prepare(
          "SELECT count(*) AS n FROM habitat_board_reactions r JOIN habitat_board_entries e ON e.seq=r.entry_seq LEFT JOIN habitat_board_entries p ON p.id=e.post_id WHERE r.actor_kind=? AND r.actor_id=? AND r.day=? AND e.removed_at IS NULL AND (e.post_id IS NULL OR p.removed_at IS NULL)",
        )
        .get(actor.kind, actor.id, day)
    ).n;
  }
  /** Hide an entry while keeping its row, so ids and quotas hold; a hidden
   * post is no longer pinned. The first removal decides who is credited.
   * @param {any} row @param {Author} by @param {number} now */
  hide(row, by, now) {
    if (row.removed_at) return;
    const at = new Date(now).toISOString();
    this.db
      .prepare("UPDATE habitat_board_entries SET removed_at=? WHERE id=?")
      .run(at, row.id);
    this.db
      .prepare(
        `INSERT OR IGNORE INTO habitat_board_withdrawals(entry_id,entry_seq,hidden_at)
       SELECT id,seq,? FROM habitat_board_entries WHERE id=? OR post_id=? ORDER BY seq`,
      )
      .run(at, row.id, row.id);
    this.db
      .prepare(
        "INSERT OR IGNORE INTO habitat_board_removals(entry_seq,by_kind,by_id) VALUES(?,?,?)",
      )
      .run(row.seq, by.kind, by.id);
    this.db
      .prepare("DELETE FROM habitat_board_pins WHERE post_id=?")
      .run(row.id);
  }
  /** Administrator moderation of any entry.
   * @param {string} id @param {number} now */
  remove(id, now) {
    const result = withImmediateTransaction(this.db, () => {
      const row = /** @type {any} */ (this.get(id));
      if (!row) throw Error("BOARD_ENTRY_NOT_FOUND");
      this.hide(row, ADMIN_AUTHOR, now);
      return this.entries([this.get(id)])[0];
    });
    this.afterWithdrawal();
    return result;
  }
  /** An author taking back their own post or comment. It still counts for
   * that day's quota, like a removal.
   * @param {Author} author @param {string} id @param {number} now */
  retract(author, id, now) {
    const result = withImmediateTransaction(this.db, () => {
      const row = /** @type {any} */ (this.get(id));
      if (!row || row.removed_at) throw Error("BOARD_ENTRY_NOT_FOUND");
      if (row.author_kind !== author.kind || row.author_id !== author.id)
        throw Error("BOARD_RETRACT_DENIED");
      this.hide(row, author, now);
      return this.entries([this.get(id)])[0];
    });
    this.afterWithdrawal();
    return result;
  }
}
